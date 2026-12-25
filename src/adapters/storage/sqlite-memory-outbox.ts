import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type {
  MemoryArtifactCategory, MemoryEventBatchItem, MemoryOutboxArtifactRef, MemoryOutboxEntityKind,
  MemoryOutboxItem, MemoryOutboxRepo, MemoryOutboxStatus, MemorySyncStats, PlaybookTransitionEvent, PlaybookTransitionType,
} from '../../contracts/memory-service-ports.js';
import type { MissionNodeRecord, MissionRecord } from '../../contracts/mission-types.js';
import type { ChatMessage, LessonRecord, TaskRecord } from '../../contracts/types.js';

const EPHEMERAL_RE = /(?:^|[\s._/-])(?:qr|qrcode|login|captcha|screenshot)(?:[\s._/-]|$)/i;
const ARTIFACT_LINK_RE = /\/api\/artifacts\?[^)\s"']*path=([^&\s)"'#]+)/gi;
const DEFAULT_CURSOR_KEY = 'changes_seq';
const CLAIM_LEASE_MS = 5 * 60_000;
const EXT_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.pdf': 'application/pdf', '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json',
  '.csv': 'text/csv', '.log': 'text/plain',
};

export function classifyArtifactCategory(relPath: string, hint: 'user_attachment' | 'deliverable' = 'deliverable'): MemoryArtifactCategory {
  const norm = relPath.replace(/\\/g, '/');
  return EPHEMERAL_RE.test(norm) || EPHEMERAL_RE.test(path.basename(norm)) ? 'ephemeral_ui' : hint;
}

function safeResolveWorkspaceFile(workspaceDir: string, rawRelPath: string): { abs: string; rel: string } | null {
  try {
    const cleaned = decodeURIComponent(rawRelPath).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('\0') || path.isAbsolute(cleaned)) return null;
    const rootAbs = path.resolve(workspaceDir);
    if (!fs.existsSync(rootAbs) || fs.lstatSync(rootAbs).isSymbolicLink()) return null;
    const candidate = path.resolve(rootAbs, cleaned);
    if (!candidate.startsWith(rootAbs + path.sep)) return null;
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return null;
    const rootReal = fs.realpathSync(rootAbs);
    const fileReal = fs.realpathSync(candidate);
    const relReal = path.relative(rootReal, fileReal);
    if (path.isAbsolute(relReal) || relReal === '..' || relReal.startsWith('..' + path.sep)) return null;
    return { abs: fileReal, rel: relReal.split(path.sep).join('/') };
  } catch {
    return null;
  }
}

export function extractArtifactRefs(
  workspaceDir: string | undefined,
  opts: { artifactPath?: string; text?: string; defaultCategory?: 'user_attachment' | 'deliverable' }
): MemoryOutboxArtifactRef[] {
  if (!workspaceDir) return [];
  const candidates = new Set<string>();
  if (opts.artifactPath?.trim()) candidates.add(opts.artifactPath.trim());
  if (opts.text) {
    ARTIFACT_LINK_RE.lastIndex = 0;
    for (let m: RegExpExecArray | null; (m = ARTIFACT_LINK_RE.exec(opts.text)) !== null;) {
      if (m[1]) candidates.add(m[1]);
    }
  }
  const refs: MemoryOutboxArtifactRef[] = [];
  const seenDigests = new Set<string>();
  for (const raw of candidates) {
    const category = classifyArtifactCategory(raw, opts.defaultCategory ?? 'deliverable');
    if (category === 'ephemeral_ui') continue;
    const resolved = safeResolveWorkspaceFile(workspaceDir, raw);
    if (!resolved || classifyArtifactCategory(resolved.rel, category) === 'ephemeral_ui') continue;
    try {
      const st = fs.statSync(resolved.abs);
      const mediaType = EXT_MIME[path.extname(resolved.abs).toLowerCase()] ?? 'application/octet-stream';
      const maxBytes = mediaType.startsWith('video/') ? 100 * 1024 * 1024 : 10 * 1024 * 1024;
      if (st.size > maxBytes) continue;
      const data = fs.readFileSync(resolved.abs);
      const digest = createHash('sha256').update(data).digest('hex');
      if (seenDigests.has(digest)) continue;
      seenDigests.add(digest);
      refs.push({ relPath: resolved.rel, digest, bytes: data.byteLength, mediaType, filename: path.basename(resolved.rel), category });
    } catch {}
  }
  return refs;
}

function resolveWorkIdInTx(db: DatabaseSync, scopeId?: string): string | undefined {
  if (!scopeId || scopeId === 'main') return 'main';
  if (scopeId === 'global') return 'global';
  const slug = parseWorkstreamScopeSlug(scopeId);
  if (!slug) return undefined;
  const row = db.prepare('SELECT work_id FROM workstreams WHERE lower(slug) = lower(?) LIMIT 1').get(slug) as { work_id?: unknown } | undefined;
  return typeof row?.work_id === 'string' && row.work_id ? row.work_id : `ws:${slug}`;
}

function insertOutboxInTx(
  db: DatabaseSync,
  entityKind: MemoryOutboxEntityKind,
  entityId: string,
  payload: MemoryEventBatchItem,
  attachments: MemoryOutboxArtifactRef[] = [],
  createdAt = new Date().toISOString()
): void {
  db.prepare(
    `INSERT OR IGNORE INTO memory_outbox (source_event_id, entity_kind, entity_id, payload_json, attachments_json, status, attempts, last_error, next_retry_at, created_at, acked_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, NULL)`
  ).run(payload.sourceEventId, entityKind, entityId, JSON.stringify(payload), JSON.stringify(attachments), createdAt);
}

export function enqueueMessageOutboxInTx(db: DatabaseSync, message: ChatMessage, workspaceDir?: string): void {
  const scopeId = message.scopeId?.trim() || 'main';
  const workId = resolveWorkIdInTx(db, scopeId);
  const attachments = extractArtifactRefs(workspaceDir, {
    artifactPath: message.artifactPath,
    text: message.content,
    defaultCategory: message.role === 'user' ? 'user_attachment' : 'deliverable',
  });
  insertOutboxInTx(db, 'message', message.id, {
    sourceEventId: `message:${message.id}`, kind: `chat.${message.role}`, actor: message.role,
    body: message.content, occurredAt: message.createdAt,
    context: {
      conversationId: message.sessionId, originScope: scopeId, originMessageId: message.id,
      ...(message.turnId ? { turnId: message.turnId } : {}), ...(workId ? { workId } : {}),
    },
    ...(message.artifactPath ? { metadata: { artifactPath: message.artifactPath } } : {}),
  }, attachments, message.createdAt);
}

export function enqueueTaskOutboxInTx(
  db: DatabaseSync,
  task: TaskRecord,
  eventKind: 'created' | 'receipt' | 'status',
  opts?: { workspaceDir?: string; rawOutput?: string; occurredAt?: string }
): void {
  const occurredAt = opts?.occurredAt ?? task.updatedAt ?? new Date().toISOString();
  const suffix = eventKind === 'status' ? `status:${task.status}` : eventKind;
  const workId = resolveWorkIdInTx(db, task.scopeId);
  const body = eventKind === 'receipt' && task.receipt ? task.receipt.summary
    : eventKind === 'created' ? `[${task.kind}] ${task.title}`
      : `[${task.kind}] ${task.title} -> ${task.status}${task.humanCheckReason ? ` (${task.humanCheckReason})` : ''}`;
  const attachments = eventKind === 'receipt'
    ? extractArtifactRefs(opts?.workspaceDir, { artifactPath: task.receipt?.artifactPath, text: opts?.rawOutput ?? task.receipt?.summary, defaultCategory: 'deliverable' }) : [];
  insertOutboxInTx(db, 'task', task.id, {
    sourceEventId: `task:${task.id}:${suffix}`, kind: `task.${eventKind}`, actor: 'system', body, occurredAt,
    context: {
      originScope: task.scopeId ?? 'main', taskId: task.id,
      ...(task.originMessageId ? { originMessageId: task.originMessageId } : {}),
      ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
      ...(workId ? { workId } : {}),
    },
    metadata: eventKind === 'created'
      ? { taskKind: task.kind }
      : eventKind === 'receipt'
        ? { taskKind: task.kind, status: task.status, ...(task.receipt?.artifactPath ? { artifactPath: task.receipt.artifactPath } : {}) }
        : { taskKind: task.kind, status: task.status, ...(task.humanCheckReason ? { humanCheckReason: task.humanCheckReason } : {}) },
  }, attachments, occurredAt);
}

export function enqueueMissionOutboxInTx(
  db: DatabaseSync,
  mission: Pick<MissionRecord, 'id' | 'title' | 'goal' | 'originScopeId' | 'status' | 'summary' | 'failureReason' | 'updatedAt'>
): void {
  const occurredAt = mission.updatedAt || new Date().toISOString();
  const workId = resolveWorkIdInTx(db, mission.originScopeId);
  insertOutboxInTx(db, 'mission', mission.id, {
    sourceEventId: `mission:${mission.id}:${mission.status}`, kind: 'mission.status', actor: 'system',
    body: mission.summary ?? mission.failureReason ?? `${mission.title} -> ${mission.status}`, occurredAt,
    context: { originScope: mission.originScopeId, missionId: mission.id, ...(workId ? { workId } : {}) },
    metadata: { status: mission.status, title: mission.title },
  }, [], occurredAt);
}

export function enqueueMissionNodeOutboxInTx(
  db: DatabaseSync,
  node: Pick<MissionNodeRecord, 'id' | 'missionId' | 'nodeKey' | 'title' | 'status' | 'taskId' | 'attempt' | 'outputSummary' | 'outputArtifacts' | 'errorMessage' | 'updatedAt'>,
  workspaceDir?: string
): void {
  const occurredAt = node.updatedAt || new Date().toISOString();
  const attachments = node.outputArtifacts.flatMap((p) => extractArtifactRefs(workspaceDir, { artifactPath: p, defaultCategory: 'deliverable' }));
  insertOutboxInTx(db, 'mission_node', node.id, {
    sourceEventId: `mission_node:${node.id}:a${node.attempt}:${node.status}`, kind: 'mission.node_status', actor: 'system',
    body: node.outputSummary ?? node.errorMessage ?? `${node.nodeKey} (${node.title}) -> ${node.status}`, occurredAt,
    context: { missionId: node.missionId, nodeId: node.id, attempt: node.attempt, ...(node.taskId ? { taskId: node.taskId } : {}) },
    metadata: { nodeKey: node.nodeKey, status: node.status },
  }, attachments, occurredAt);
}

export function enqueuePlaybookOutboxInTx(
  db: DatabaseSync,
  lesson: LessonRecord,
  transition: PlaybookTransitionType,
  extra?: { outcome?: 'win' | 'fail' | 'neutral'; note?: string; occurredAt?: string }
): void {
  const version = Math.max(1, lesson.version ?? 1);
  const occurredAt = extra?.occurredAt ?? lesson.updatedAt ?? new Date().toISOString();
  const workId = resolveWorkIdInTx(db, lesson.scope);
  const evt: PlaybookTransitionEvent = {
    lessonId: lesson.id, version, transition, scope: lesson.scope, kind: lesson.kind, status: lesson.status,
    niche: lesson.niche, summary: lesson.summary, detail: lesson.detail, pinned: lesson.pinned,
    trials: lesson.trials, wins: lesson.wins, fails: lesson.fails, occurredAt,
    ...(lesson.sourceTaskId ? { sourceTaskId: lesson.sourceTaskId } : {}),
    ...(lesson.supersededBy ? { supersededBy: lesson.supersededBy } : {}),
    ...(lesson.avoidWhen ? { avoidWhen: lesson.avoidWhen } : {}),
    ...(extra?.outcome ? { outcome: extra.outcome } : {}),
    ...(extra?.note ? { note: extra.note } : {}),
  };
  insertOutboxInTx(db, 'playbook', lesson.id, {
    sourceEventId: `playbook:${lesson.id}:v${version}`, kind: `playbook_${transition}`, actor: 'system',
    body: `${lesson.summary}\n${lesson.detail}`, occurredAt,
    context: { originScope: lesson.scope, ...(lesson.sourceTaskId ? { taskId: lesson.sourceTaskId } : {}), ...(workId ? { workId } : {}) },
    metadata: evt as unknown as Record<string, unknown>,
  }, [], occurredAt);
}

function mapOutboxRow(r: Record<string, unknown>): MemoryOutboxItem {
  return {
    id: Number(r.id), sourceEventId: String(r.source_event_id), entityKind: String(r.entity_kind) as MemoryOutboxEntityKind,
    entityId: String(r.entity_id), payload: JSON.parse(String(r.payload_json)) as MemoryEventBatchItem,
    attachments: JSON.parse(String(r.attachments_json ?? '[]')) as MemoryOutboxArtifactRef[],
    status: String(r.status) as MemoryOutboxStatus, attempts: Number(r.attempts ?? 0),
    lastError: typeof r.last_error === 'string' ? r.last_error : undefined,
    nextRetryAt: typeof r.next_retry_at === 'string' ? r.next_retry_at : undefined,
    createdAt: String(r.created_at), ackedAt: typeof r.acked_at === 'string' ? r.acked_at : undefined,
  };
}

export class SqliteMemoryOutbox implements MemoryOutboxRepo {
  constructor(private readonly db: DatabaseSync, readonly workspaceDir?: string) {}

  claimPending(limit = 50, nowIso = new Date().toISOString()): MemoryOutboxItem[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const leaseUntil = new Date(Date.parse(nowIso) + CLAIM_LEASE_MS).toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const rows = this.db.prepare(
        `SELECT * FROM memory_outbox WHERE (status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?))
            OR (status = 'sending' AND next_retry_at IS NOT NULL AND next_retry_at <= ?) ORDER BY id ASC LIMIT ?`
      ).all(nowIso, nowIso, safeLimit) as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        const upd = this.db.prepare("UPDATE memory_outbox SET status = 'sending', next_retry_at = ? WHERE id = ?");
        for (const r of rows) upd.run(leaseUntil, Number(r.id));
      }
      this.db.exec('COMMIT;');
      return rows.map((r) => ({ ...mapOutboxRow(r), status: 'sending', nextRetryAt: leaseUntil }));
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  markAcked(ids: readonly number[], ackedAt = new Date().toISOString()): void {
    const stmt = this.db.prepare("UPDATE memory_outbox SET status = 'acked', acked_at = ?, last_error = NULL, next_retry_at = NULL WHERE id = ?");
    for (const id of ids) stmt.run(ackedAt, id);
  }

  markConflict(id: number, error: string): void {
    this.db.prepare("UPDATE memory_outbox SET status = 'conflict', last_error = ?, next_retry_at = NULL WHERE id = ?").run(error.slice(0, 500), id);
  }

  markRetry(id: number, error: string, nextRetryAt: string, permanent = false): void {
    this.db.prepare('UPDATE memory_outbox SET status = ?, attempts = attempts + 1, last_error = ?, next_retry_at = ? WHERE id = ?')
      .run(permanent ? 'failed' : 'pending', error.slice(0, 500), permanent ? null : nextRetryAt, id);
  }

  getStats(): MemorySyncStats {
    const stats: MemorySyncStats = { pending: 0, sending: 0, acked: 0, conflict: 0, failed: 0, lastCursorSeq: this.getCursor() };
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS c FROM memory_outbox GROUP BY status').all() as Array<{ status: string; c: number }>) {
      if (r.status === 'pending' || r.status === 'sending' || r.status === 'acked' || r.status === 'conflict' || r.status === 'failed') {
        stats[r.status] = Number(r.c);
      }
    }
    return stats;
  }

  getCursor(key = DEFAULT_CURSOR_KEY): number {
    const row = this.db.prepare('SELECT value FROM memory_sync_state WHERE key = ?').get(key) as { value?: unknown } | undefined;
    const parsed = Number(row?.value ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  }

  setCursor(seq: number, key = DEFAULT_CURSOR_KEY): void {
    this.db.prepare('INSERT INTO memory_sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(Math.max(0, Math.trunc(seq))));
  }

  hasUnackedForEntity(entityKind: MemoryOutboxEntityKind, entityId: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM memory_outbox WHERE entity_kind = ? AND entity_id = ? AND status IN ('pending', 'sending', 'conflict', 'failed') LIMIT 1"
    ).get(entityKind, entityId));
  }
}

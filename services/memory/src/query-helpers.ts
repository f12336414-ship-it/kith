import type { SidecarCallOptions, SidecarCallStatus, SidecarTelemetryTracker } from './sidecar.js';
import type { MemoryCoreStore } from './store.js';
import { sha256Hex, stableStringify } from './tokenizer.js';
import {
  type AuthContext, type ConstraintRecord, type EngineState, type EntityKind, type EventRecord,
  MemoryError, type MemoryRecord, type RecallItem, type SidecarCandidate, type TimelineRequest,
} from './types.js';

export const SIDECAR_MIN_SEMANTIC = 0.48;

export function passesSidecarGate(cand: SidecarCandidate): boolean {
  if (cand.reranker != null) return true;
  const hasSignal = cand.semantic !== undefined || cand.keyword !== undefined;
  if (!hasSignal) return true;
  if (cand.keyword != null && cand.keyword > 0) return true;
  if (cand.semantic != null && cand.semantic >= SIDECAR_MIN_SEMANTIC) return true;
  return false;
}

export function sidecarRankScore(cand: SidecarCandidate): number {
  if (cand.reranker != null) return cand.reranker;
  const hasSignal = cand.semantic !== undefined || cand.keyword !== undefined;
  if (!hasSignal) return cand.score;
  const sem = cand.semantic ?? 0;
  const kwBoost = cand.keyword != null && cand.keyword > 0 ? 1 + Math.min(cand.keyword, 10) : 0;
  return sem + kwBoost;
}

export function normalizeRecallBody(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function dedupRecallItems(items: readonly RecallItem[]): RecallItem[] {
  const out: RecallItem[] = [];
  const idxByBody = new Map<string, number>();
  for (const item of items) {
    const key = normalizeRecallBody(item.text);
    const prevIdx = idxByBody.get(key);
    if (prevIdx === undefined) {
      idxByBody.set(key, out.length);
      out.push(item);
      continue;
    }
    const prev = out[prevIdx];
    if (prev.source === item.source && item.occurredAt > prev.occurredAt) {
      out[prevIdx] = item;
    }
  }
  return out;
}

export const PLAYBOOK_EVENT_PREFIX = 'playbook_';
export const isPlaybookKind = (kind: string): boolean => (
  kind.startsWith('playbook_') || kind.startsWith('playbook.')
);
export const lifecycleStatusForKind = (kind: string): string | undefined => {
  if (kind.startsWith('playbook_') || kind.startsWith('playbook.')) return kind.slice(9);
  return undefined;
};

export interface TimelineCursor {
  snapshotSeq: number;
  occurredAt: string;
  eventId: string;
  filterHash: string;
}

export interface ReflectRequest {
  query: string;
  workHint?: string;
  asOf?: string;
  knownAt?: string;
  limit?: number;
  maxChars?: number;
  includePlaybookHistory?: boolean;
  sidecarBudgetMs?: number;
}

export interface ReflectResponse {
  summary: string;
  basis: 'model_inferred';
  saved: false;
  citations: RecallItem[];
  recentUnextractedEvents: RecallItem[];
  suppressedStaleMemoryIds: string[];
  engineStatus: EngineState['engineStatus'];
  degraded: boolean;
  sidecarStatus?: SidecarCallStatus;
  sidecarLatencyMs?: number;
}

export function canReadWork(auth: AuthContext, scope: string | undefined | null): boolean {
  if (auth.restrictedNoPrivate) return false;
  if (auth.role === 'supervisor-reader' || auth.role === 'admin' || auth.role === 'mutator') return true;
  if (!scope || scope === 'main') return false;
  return scope === 'global' || Boolean(auth.workId && scope === auth.workId);
}

export function canReadEvent(auth: AuthContext, eventId: string, workId: string | undefined | null): boolean {
  return !auth.restrictedNoPrivate && (Boolean(auth.grantedEventIds?.includes(eventId)) || canReadWork(auth, workId));
}

export function canReadArtifact(auth: AuthContext, artifactId: string, ownerId: string, store: MemoryCoreStore): boolean {
  if (auth.restrictedNoPrivate) return false;
  if (auth.role === 'supervisor-reader' || auth.role === 'admin' || auth.role === 'mutator') return true;
  if (auth.grantedArtifactIds?.includes(artifactId)) return true;
  const linked = store.db.prepare(
    `SELECT e.event_id, c.work_id FROM relations r
     JOIN events e ON r.from_kind = 'event' AND e.event_id = r.from_id AND e.deleted_at IS NULL
     LEFT JOIN event_context c ON c.event_id = e.event_id
     WHERE r.owner_id = ? AND r.to_kind = 'artifact' AND r.to_id = ?`
  ).all(ownerId, artifactId) as Array<{ event_id: string; work_id: string | null }>;
  return linked.some((l) => canReadEvent(auth, l.event_id, l.work_id));
}

export function memoryToItem(m: MemoryRecord, source: RecallItem['source']): RecallItem {
  return {
    targetKind: 'memory', id: m.memoryId, revision: m.revision, kind: m.kind,
    text: `${m.subject}: ${m.value}`, basis: m.basis, historicalOnly: false,
    sourceEventIds: m.sourceEventIds, artifactIds: m.artifactIds, occurredAt: m.validFrom, source,
  };
}

export function constraintToItem(c: ConstraintRecord): RecallItem {
  return {
    targetKind: 'memory', id: c.constraintId, revision: c.version, kind: 'constraint',
    text: `[生效动作限制 v${c.version}] ${c.summary}`, basis: 'user_explicit', historicalOnly: false,
    sourceEventIds: [], artifactIds: [], occurredAt: c.occurredAt, source: 'primary',
  };
}

export function eventToItem(e: EventRecord, source: RecallItem['source']): RecallItem {
  const playbook = isPlaybookKind(e.kind);
  const metaStatus = typeof e.metadata?.lifecycleStatus === 'string'
    ? e.metadata.lifecycleStatus : lifecycleStatusForKind(e.kind);
  return {
    targetKind: 'event', id: e.eventId, kind: e.kind,
    text: e.body ?? '', basis: 'event_record', historicalOnly: playbook,
    ...(playbook && metaStatus ? { lifecycleStatus: metaStatus } : {}),
    sourceEventIds: [e.eventId], artifactIds: [], occurredAt: e.occurredAt, source,
  };
}

export function applyBudget(items: RecallItem[], limit: number, maxChars: number): RecallItem[] {
  const out: RecallItem[] = [];
  let used = 0;
  for (const item of items) {
    if (out.length >= limit) break;
    const cost = item.text.length + item.id.length + 24;
    if (out.length > 0 && used + cost > maxChars) continue;
    out.push(item);
    used += cost;
  }
  return out;
}

export function computeTimelineFilterHash(
  auth: AuthContext, req: TimelineRequest, order: 'ASC' | 'DESC', allowPlaybooks: boolean
): string {
  return sha256Hex(stableStringify({
    ownerId: auth.ownerId, role: auth.role, workId: auth.workId ?? null,
    workHint: req.workHint ?? null, conversationId: req.conversationId ?? null,
    fromIso: req.fromIso ?? null, toIso: req.toIso ?? null,
    order, includePlaybookHistory: allowPlaybooks,
  }));
}

export function encodeTimelineCursor(cursor: TimelineCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeTimelineCursor(raw: string, expectedFilterHash: string): TimelineCursor {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); }
  catch { throw new MemoryError('INVALID_CURSOR', 'Malformed timeline cursor', 400); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryError('INVALID_CURSOR', 'Invalid timeline cursor payload', 400);
  }
  const c = parsed as Record<string, unknown>;
  if (
    typeof c.snapshotSeq !== 'number' || !Number.isInteger(c.snapshotSeq) || c.snapshotSeq < 0 ||
    typeof c.occurredAt !== 'string' || !c.occurredAt ||
    typeof c.eventId !== 'string' || !c.eventId ||
    typeof c.filterHash !== 'string' || !c.filterHash
  ) {
    throw new MemoryError('INVALID_CURSOR', 'Timeline cursor missing required fields', 400);
  }
  if (c.filterHash !== expectedFilterHash) {
    throw new MemoryError('INVALID_CURSOR', 'Timeline cursor does not match query filters', 400);
  }
  return { snapshotSeq: c.snapshotSeq, occurredAt: c.occurredAt, eventId: c.eventId, filterHash: c.filterHash };
}

export function synthesizeLocalReflection(
  items: readonly RecallItem[], directives: readonly RecallItem[], maxChars: number
): string {
  const lines: string[] = [];
  if (directives.length > 0) {
    lines.push('Pending directives:');
    for (const d of directives.slice(0, 4)) lines.push(`- [${d.id}] ${d.text.slice(0, 200)}`);
  }
  if (items.length > 0) {
    lines.push('Evidence synthesis:');
    for (const it of items) {
      lines.push(`- [${it.revision ? `${it.id}@r${it.revision}` : it.id}] ${it.text.slice(0, 280)}`);
    }
  } else if (directives.length === 0) {
    return 'No authorized canonical evidence matched the query.';
  }
  return lines.join('\n').slice(0, maxChars);
}

export function effectiveMemorySeq(store: MemoryCoreStore, ownerId: string, m: MemoryRecord): number {
  if (m.sourceEventIds.length === 0) return m.seq;
  const placeholders = m.sourceEventIds.map(() => '?').join(', ');
  const row = store.db.prepare(
    `SELECT MAX(seq) AS max_seq FROM events WHERE owner_id = ? AND event_id IN (${placeholders})`
  ).get(ownerId, ...m.sourceEventIds) as { max_seq: number | null } | undefined;
  return row && row.max_seq !== null ? Number(row.max_seq) : m.seq;
}

export function traceProvenanceFromStore(store: MemoryCoreStore, ownerId: string, startKind: EntityKind, startId: string, maxDepth = 6) {
  const visited = new Set<string>([`${startKind}:${startId}`]);
  const edges: Array<{ fromKind: string; fromId: string; type: string; toKind: string; toId: string }> = [];
  let frontier: Array<{ kind: EntityKind; id: string }> = [{ kind: startKind, id: startId }];
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
    const next: Array<{ kind: EntityKind; id: string }> = [];
    for (const node of frontier) {
      const rows = store.db.prepare(`SELECT from_kind, from_id, type, to_kind, to_id FROM relations WHERE owner_id = ? AND from_kind = ? AND from_id = ?`)
        .all(ownerId, node.kind, node.id) as Array<{ from_kind: EntityKind; from_id: string; type: string; to_kind: EntityKind; to_id: string }>;
      for (const r of rows) {
        edges.push({ fromKind: r.from_kind, fromId: r.from_id, type: r.type, toKind: r.to_kind, toId: r.to_id });
        const key = `${r.to_kind}:${r.to_id}`;
        if (!visited.has(key)) { visited.add(key); next.push({ kind: r.to_kind, id: r.to_id }); }
      }
    }
    frontier = next;
  }
  return { root: `${startKind}:${startId}`, nodes: [...visited], edges };
}

export const DEFAULT_RECALL_SIDECAR_BUDGET_MS = 500;
export const DEFAULT_REFLECT_SIDECAR_BUDGET_MS = 1500;
export const MAX_SIDECAR_BUDGET_MS = 10_000;

export function clampSidecarBudgetMs(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.min(MAX_SIDECAR_BUDGET_MS, Math.trunc(raw)));
}

export interface BoundedSidecarResult<T> {
  ok: boolean;
  value?: T;
  status: SidecarCallStatus;
  latencyMs: number;
}

export async function runSidecarWithBudget<T>(
  fn: (opts: SidecarCallOptions) => Promise<T>,
  budgetMs: number,
  telemetry?: SidecarTelemetryTracker
): Promise<BoundedSidecarResult<T>> {
  const started = Date.now();
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let raw: Promise<T>;
  try {
    raw = Promise.resolve(fn({ signal: ctrl.signal, timeoutMs: budgetMs }));
  } catch (err) {
    raw = Promise.reject(err);
  }
  raw.catch(() => {});
  const task = raw.then(
    (value) => ({ kind: 'ok' as const, value }),
    (err: unknown) => ({ kind: 'error' as const, err })
  );
  const timeoutPromise = new Promise<{ kind: 'timeout' }>((resolve) => {
    timer = setTimeout(() => { ctrl.abort(); resolve({ kind: 'timeout' }); }, budgetMs);
    timer.unref?.();
  });
  const outcome = await Promise.race([task, timeoutPromise]);
  if (timer) clearTimeout(timer);
  const latencyMs = Date.now() - started;
  if (outcome.kind === 'ok') {
    telemetry?.recordSuccess(latencyMs);
    return { ok: true, value: outcome.value, status: 'ok', latencyMs };
  }
  if (outcome.kind === 'timeout') {
    telemetry?.recordFailure('timeout', latencyMs, `Sidecar exceeded ${budgetMs}ms budget`);
    return { ok: false, status: 'timeout', latencyMs };
  }
  const err = outcome.err;
  const isTimeout = err instanceof Error && (err.name === 'AbortError' || /timeout|abort/i.test(err.message));
  const status: SidecarCallStatus = isTimeout ? 'timeout' : 'error';
  telemetry?.recordFailure(status, latencyMs, err);
  return { ok: false, status, latencyMs };
}

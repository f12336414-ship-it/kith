import type { DatabaseSync } from 'node:sqlite';
import { extractAttachmentRefs, type ImporterGaps } from './kith-importer-files.js';
import type { EventInput } from './types.js';

export interface PendingEventItem {
  event: EventInput;
  artifactRefs: string[];
}

const COLD_EXPECTED_TASK_COLS = ['origin_kind', 'parent_task_id', 'human_check_reason', 'stop_generation', 'capability_json'];

const tableNames = (db: DatabaseSync) => new Set(
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => String(r.name))
);
const tableColumns = (db: DatabaseSync, table: string) => new Set(
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => String(r.name))
);
const safeJsonParse = (raw: unknown): unknown => {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
};
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function resolveScopeWorkId(scopeId: string, workIdBySlug: Map<string, string>, allowBareSlug = false): string | undefined {
  if (scopeId === 'main') return 'main';
  if (scopeId === 'global') return 'global';
  if (scopeId.toLowerCase().startsWith('ws:') && scopeId.length > 3) {
    const slug = scopeId.slice(3);
    return workIdBySlug.get(slug.toLowerCase()) ?? `ws:${slug}`;
  }
  if (allowBareSlug && scopeId) {
    return workIdBySlug.get(scopeId.toLowerCase()) ?? `ws:${scopeId}`;
  }
  return undefined;
}

function loadOutboxPayloads(db: DatabaseSync, tables: Set<string>): Map<string, EventInput> {
  const map = new Map<string, EventInput>();
  if (!tables.has('memory_outbox')) return map;
  for (const r of db.prepare('SELECT source_event_id, payload_json FROM memory_outbox').all() as Array<Record<string, unknown>>) {
    const key = optStr(r.source_event_id);
    const parsed = safeJsonParse(r.payload_json);
    if (key && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>).body === 'string') {
      map.set(key, parsed as EventInput);
    }
  }
  return map;
}

export function collectFromKithDb(
  db: DatabaseSync,
  dbLabel: string,
  isCold: boolean,
  sourceId: string,
  gaps: ImporterGaps,
  out: PendingEventItem[],
  works: Array<{ workId: string; alias: string; title: string }>,
  workIdBySlug: Map<string, string> = new Map()
): void {
  const tables = tableNames(db);
  const outboxPayloadByKey = loadOutboxPayloads(db, tables);
  const needTable = (name: string): boolean => {
    if (tables.has(name)) return true;
    if (!isCold) gaps.missingTables.push({ db: dbLabel, table: name });
    return false;
  };

  if (needTable('workstreams')) {
    const wsCols = tableColumns(db, 'workstreams');
    for (const r of db.prepare('SELECT * FROM workstreams ORDER BY slug ASC').all() as Array<Record<string, unknown>>) {
      const slug = str(r.slug);
      if (!slug) continue;
      const title = str(r.title, slug);
      const rawWorkId = wsCols.has('work_id') && typeof r.work_id === 'string' ? r.work_id.trim() : '';
      const workId = rawWorkId || (slug.startsWith('ws:') ? slug : `ws:${slug}`);
      workIdBySlug.set(slug.toLowerCase(), workId);
      works.push({ workId, alias: slug, title });
      out.push({
        event: {
          sourceEventId: `workstream:${slug}`, kind: 'workstream_definition', actor: 'kith-workstreams',
          body: `${title} (${str(r.status, 'active')}): ${str(r.cadence)}`,
          occurredAt: str(r.updated_at, '1970-01-01T00:00:00.000Z'),
          context: { workId },
          metadata: { slug, status: str(r.status, 'active'), autonomy: str(r.autonomy, 'full') },
        },
        artifactRefs: [],
      });
    }
  }

  if (needTable('messages')) {
    const msgCols = tableColumns(db, 'messages');
    for (const r of db.prepare('SELECT * FROM messages ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      const role = str(r.role, 'user');
      const content = str(r.content);
      const scopeId = str(r.scope_id).trim() || 'main';
      const workId = resolveScopeWorkId(scopeId, workIdBySlug);
      const turnId = msgCols.has('turn_id') ? optStr(r.turn_id) : undefined;
      const artifactPath = optStr(r.artifact_path);
      const artRefs = extractAttachmentRefs(content);
      if (artifactPath) artRefs.push(artifactPath);
      out.push({
        event: {
          sourceEventId: `message:${id}`, kind: `chat.${role}`, actor: role, body: content,
          occurredAt: str(r.created_at, '1970-01-01T00:00:00.000Z'),
          context: {
            conversationId: str(r.session_id, 'default'), originScope: scopeId, originMessageId: id,
            ...(turnId ? { turnId } : {}), ...(workId ? { workId } : {}),
          },
          ...(artifactPath ? { metadata: { artifactPath } } : {}),
        },
        artifactRefs: [...new Set(artRefs)],
      });
    }
  }

  if (needTable('tasks')) {
    const cols = tableColumns(db, 'tasks');
    if (isCold) {
      for (const c of COLD_EXPECTED_TASK_COLS) {
        if (!cols.has(c)) gaps.missingColumns.push({ db: dbLabel, table: 'tasks', column: c });
      }
    }
    for (const r of db.prepare('SELECT * FROM tasks ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      const title = str(r.title, id);
      const taskKind = str(r.kind, 'task');
      const scopeId = str(r.scope_id).trim() || 'main';
      const workId = resolveScopeWorkId(scopeId, workIdBySlug);
      const payload = str(r.payload_json);
      const originMessageId = cols.has('origin_message_id') ? optStr(r.origin_message_id) : undefined;
      const parentTaskId = cols.has('parent_task_id') ? optStr(r.parent_task_id) : undefined;
      const baseCtx = {
        originScope: scopeId, taskId: id,
        ...(originMessageId ? { originMessageId } : {}),
        ...(parentTaskId ? { parentTaskId } : {}),
        ...(workId ? { workId } : {}),
      };
      out.push({
        event: {
          sourceEventId: `task:${id}:created`, kind: 'task.created', actor: 'system',
          body: `[${taskKind}] ${title}`,
          occurredAt: str(r.created_at, '1970-01-01T00:00:00.000Z'),
          context: baseCtx,
          metadata: { taskKind },
        },
        artifactRefs: extractAttachmentRefs(payload),
      });
      const receipt = str(r.receipt_json);
      if (receipt) {
        const parsed = safeJsonParse(receipt);
        const recObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>) : null;
        const summary = optStr(recObj?.summary) ?? receipt.slice(0, 4000);
        const recArtifact = optStr(recObj?.artifactPath);
        const recStatus = optStr(recObj?.status) ?? str(r.status);
        const recAt = optStr(recObj?.finishedAt) ?? str(r.updated_at, str(r.created_at, '1970-01-01T00:00:00.000Z'));
        const recRefs = extractAttachmentRefs(receipt);
        if (recArtifact) recRefs.push(recArtifact);
        out.push({
          event: {
            sourceEventId: `task:${id}:receipt`, kind: 'task.receipt', actor: 'system',
            body: summary, occurredAt: recAt, context: baseCtx,
            relations: [{ type: 'derived_from', toKind: 'event', targetSourceId: sourceId, targetSourceEventId: `task:${id}:created` }],
            metadata: { taskKind, status: recStatus, ...(recArtifact ? { artifactPath: recArtifact } : {}) },
          },
          artifactRefs: [...new Set(recRefs)],
        });
      }
    }
  }

  if (needTable('missions')) {
    for (const r of db.prepare('SELECT * FROM missions ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      const scopeId = str(r.origin_scope_id).trim() || 'main';
      const workId = resolveScopeWorkId(scopeId, workIdBySlug);
      const status = str(r.status);
      const title = str(r.title, id);
      const body = optStr(r.summary) ?? optStr(r.failure_reason) ?? `${title} -> ${status}`;
      out.push({
        event: {
          sourceEventId: `mission:${id}:${status}`, kind: 'mission.status', actor: 'system',
          body, occurredAt: str(r.updated_at, str(r.created_at, '1970-01-01T00:00:00.000Z')),
          context: { originScope: scopeId, missionId: id, ...(workId ? { workId } : {}) },
          metadata: { status, title },
        },
        artifactRefs: extractAttachmentRefs(str(r.summary)),
      });
    }
  }

  if (needTable('mission_nodes')) {
    for (const r of db.prepare('SELECT * FROM mission_nodes ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      const nodeKey = str(r.node_key, id);
      const title = str(r.title, id);
      const attempt = typeof r.attempt === 'number' ? r.attempt : 0;
      const status = str(r.status);
      const outArtsRaw = safeJsonParse(r.output_artifacts_json);
      const artRefs = Array.isArray(outArtsRaw) ? outArtsRaw.filter((v): v is string => typeof v === 'string') : [];
      const summary = str(r.output_summary);
      const taskId = optStr(r.task_id);
      const body = optStr(r.output_summary) ?? optStr(r.error_message) ?? `${nodeKey} (${title}) -> ${status}`;
      out.push({
        event: {
          sourceEventId: `mission_node:${id}:a${attempt}:${status}`, kind: 'mission.node_status', actor: 'system',
          body, occurredAt: str(r.updated_at, str(r.created_at, '1970-01-01T00:00:00.000Z')),
          context: { missionId: str(r.mission_id), nodeId: id, attempt, ...(taskId ? { taskId } : {}) },
          metadata: { nodeKey, status },
        },
        artifactRefs: [...new Set([...artRefs, ...extractAttachmentRefs(summary)])],
      });
    }
  }

  if (needTable('lessons')) {
    const cols = tableColumns(db, 'lessons');
    for (const r of db.prepare('SELECT * FROM lessons ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      const version = cols.has('version') && typeof r.version === 'number' ? r.version : 1;
      const sourceEventId = `playbook:${id}:v${version}`;
      const fromOutbox = outboxPayloadByKey.get(sourceEventId);
      if (fromOutbox) {
        out.push({ event: fromOutbox, artifactRefs: extractAttachmentRefs(str(r.detail)) });
        continue;
      }
      const supersededBy = optStr(r.superseded_by);
      const rawStatus = cols.has('status') ? optStr(r.status) : undefined;
      const status = supersededBy ? 'retired' : (rawStatus ?? 'verified');
      const trials = Number(r.trials ?? 0);
      const transition = status === 'retired' ? 'retired' : (version === 1 && trials === 0 ? 'created' : status);
      const scope = str(r.scope, 'global');
      const workId = resolveScopeWorkId(scope, workIdBySlug, true);
      const sourceTaskId = optStr(r.source_task_id);
      const avoidWhen = optStr(r.avoid_when);
      const occurredAt = str(r.updated_at, str(r.created_at, '1970-01-01T00:00:00.000Z'));
      const summary = str(r.summary);
      const detail = str(r.detail);
      out.push({
        event: {
          sourceEventId, kind: `playbook_${transition}`, actor: 'system',
          body: `${summary}\n${detail}`, occurredAt,
          context: {
            originScope: scope,
            ...(sourceTaskId ? { taskId: sourceTaskId } : {}),
            ...(workId ? { workId } : {}),
          },
          metadata: {
            lessonId: id, version, transition, scope, kind: str(r.kind, 'playbook'), status,
            niche: str(r.niche, 'default'), summary, detail, pinned: Boolean(r.pinned),
            trials, wins: Number(r.wins ?? 0), fails: Number(r.fails ?? 0), occurredAt,
            lifecycleStatus: status,
            ...(sourceTaskId ? { sourceTaskId } : {}),
            ...(supersededBy ? { supersededBy } : {}),
            ...(avoidWhen ? { avoidWhen } : {}),
          },
        },
        artifactRefs: extractAttachmentRefs(detail),
      });
    }
  }

  if (tables.has('external_actions')) {
    for (const r of db.prepare('SELECT * FROM external_actions ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      const scopeId = str(r.scope_id).trim() || 'main';
      const workId = resolveScopeWorkId(scopeId, workIdBySlug);
      const taskId = optStr(r.task_id);
      const platform = str(r.platform);
      const account = str(r.account);
      const actionType = str(r.action_type);
      const status = str(r.status);
      const title = optStr(r.title);
      const extId = optStr(r.external_id);
      const extUrl = optStr(r.external_url);
      const note = optStr(r.note);
      const bodyParts = [`[${platform}/${account}] ${actionType} (${status})`];
      if (title) bodyParts.push(title);
      if (extId) bodyParts.push(`id=${extId}`);
      if (extUrl) bodyParts.push(extUrl);
      if (note) bodyParts.push(note);
      out.push({
        event: {
          sourceEventId: `external_action:${id}`,
          kind: 'external_action',
          actor: 'kith-action-guard',
          body: bodyParts.join(' | '),
          occurredAt: str(r.updated_at, str(r.created_at, '1970-01-01T00:00:00.000Z')),
          context: { originScope: scopeId, ...(taskId ? { taskId } : {}), ...(workId ? { workId } : {}) },
          ...(taskId ? { relations: [{ type: 'derived_from', toKind: 'event', targetSourceId: sourceId, targetSourceEventId: `task:${taskId}:created` }] } : {}),
          metadata: {
            actionId: id, platform, account, actionType, status,
            ...(extId ? { externalId: extId } : {}),
            ...(extUrl ? { externalUrl: extUrl } : {}),
            ...(optStr(r.target_key) ? { targetKey: optStr(r.target_key) } : {}),
            ...(title ? { title } : {}),
            ...(optStr(r.evidence_source) ? { evidenceSource: optStr(r.evidence_source) } : {}),
          },
        },
        artifactRefs: note ? extractAttachmentRefs(note) : [],
      });
    }
  }
}

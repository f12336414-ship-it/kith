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
const normalizeScope = (raw: unknown): string => (
  typeof raw === 'string' && raw.trim() && raw.trim() !== 'main' ? raw.trim() : 'global'
);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

export function collectFromKithDb(
  db: DatabaseSync,
  dbLabel: string,
  isCold: boolean,
  sourceId: string,
  gaps: ImporterGaps,
  out: PendingEventItem[],
  works: Array<{ workId: string; alias: string; title: string }>
): void {
  const tables = tableNames(db);
  const needTable = (name: string): boolean => {
    if (tables.has(name)) return true;
    if (!isCold) gaps.missingTables.push({ db: dbLabel, table: name });
    return false;
  };

  if (needTable('workstreams')) {
    for (const r of db.prepare('SELECT * FROM workstreams ORDER BY slug ASC').all() as Array<Record<string, unknown>>) {
      const slug = str(r.slug);
      if (!slug) continue;
      const title = str(r.title, slug);
      const workId = slug.startsWith('ws:') ? slug : `ws:${slug}`;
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
    for (const r of db.prepare('SELECT * FROM messages ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      const role = str(r.role, 'user');
      const content = str(r.content);
      const artRefs = extractAttachmentRefs(content);
      if (typeof r.artifact_path === 'string' && r.artifact_path) artRefs.push(r.artifact_path);
      out.push({
        event: {
          sourceEventId: `message:${id}`,
          kind: role === 'user' ? 'user_message' : (role === 'assistant' ? 'assistant_message' : 'system_message'),
          actor: role, body: content, occurredAt: str(r.created_at, '1970-01-01T00:00:00.000Z'),
          context: { conversationId: str(r.session_id, 'default'), workId: normalizeScope(r.scope_id) },
          metadata: { originDb: dbLabel },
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
      const workId = normalizeScope(r.scope_id);
      const payload = str(r.payload_json);
      const parentTaskId = cols.has('parent_task_id') && typeof r.parent_task_id === 'string' ? r.parent_task_id : undefined;
      const originKind = cols.has('origin_kind') && typeof r.origin_kind === 'string' ? r.origin_kind : undefined;
      const humanCheckReason = cols.has('human_check_reason') && typeof r.human_check_reason === 'string' ? r.human_check_reason : undefined;
      const stopGeneration = cols.has('stop_generation') && typeof r.stop_generation === 'number' ? r.stop_generation : undefined;
      out.push({
        event: {
          sourceEventId: `task:${id}:created`, kind: 'task_created', actor: str(r.kind, 'task'),
          body: `${title}${payload ? `\n${payload.slice(0, 2000)}` : ''}`,
          occurredAt: str(r.created_at, '1970-01-01T00:00:00.000Z'),
          context: { workId, taskId: id, ...(parentTaskId ? { parentTaskId } : {}) },
          metadata: {
            originDb: dbLabel, status: str(r.status),
            ...(originKind ? { originKind } : {}),
            ...(humanCheckReason ? { humanCheckReason } : {}),
            ...(stopGeneration !== undefined ? { stopGeneration } : {}),
          },
        },
        artifactRefs: extractAttachmentRefs(payload),
      });
      const receipt = str(r.receipt_json);
      if (receipt) {
        out.push({
          event: {
            sourceEventId: `task:${id}:receipt`, kind: 'task_receipt', actor: str(r.kind, 'task'),
            body: `${title}: ${receipt.slice(0, 4000)}`,
            occurredAt: str(r.updated_at, str(r.created_at, '1970-01-01T00:00:00.000Z')),
            context: { workId, taskId: id, ...(parentTaskId ? { parentTaskId } : {}) },
            relations: [{ type: 'derived_from', toKind: 'event', targetSourceId: sourceId, targetSourceEventId: `task:${id}:created` }],
            metadata: { originDb: dbLabel, status: str(r.status) },
          },
          artifactRefs: extractAttachmentRefs(receipt),
        });
      }
    }
  }

  if (needTable('missions')) {
    for (const r of db.prepare('SELECT * FROM missions ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      out.push({
        event: {
          sourceEventId: `mission:${id}`, kind: 'mission_summary', actor: 'kith-mission',
          body: `${str(r.title, id)}\n${str(r.goal)}${r.summary ? `\n${str(r.summary)}` : ''}`,
          occurredAt: str(r.created_at, '1970-01-01T00:00:00.000Z'),
          context: { workId: normalizeScope(r.origin_scope_id), missionId: id },
          metadata: { originDb: dbLabel, status: str(r.status) },
        },
        artifactRefs: extractAttachmentRefs(str(r.summary)),
      });
    }
  }

  if (needTable('mission_nodes')) {
    for (const r of db.prepare('SELECT * FROM mission_nodes ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
      const id = str(r.id);
      if (!id) continue;
      const outArtsRaw = safeJsonParse(r.output_artifacts_json);
      const artRefs = Array.isArray(outArtsRaw) ? outArtsRaw.filter((v): v is string => typeof v === 'string') : [];
      const summary = str(r.output_summary);
      out.push({
        event: {
          sourceEventId: `mission_node:${id}`, kind: 'mission_node', actor: str(r.worker_type, 'worker'),
          body: `${str(r.title, id)}\n${str(r.objective)}${summary ? `\n${summary}` : ''}`,
          occurredAt: str(r.created_at, '1970-01-01T00:00:00.000Z'),
          context: {
            missionId: str(r.mission_id), nodeId: id,
            ...(typeof r.task_id === 'string' && r.task_id ? { taskId: r.task_id } : {}),
            ...(typeof r.target_slug === 'string' && r.target_slug ? { workId: `ws:${r.target_slug}` } : {}),
            attempt: typeof r.attempt === 'number' ? r.attempt : undefined,
          },
          metadata: { originDb: dbLabel, status: str(r.status) },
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
      const superseded = typeof r.superseded_by === 'string' && r.superseded_by.length > 0;
      const status = superseded ? 'retired' : (cols.has('status') && typeof r.status === 'string' ? r.status : 'verified');
      const scope = str(r.scope, 'global');
      out.push({
        event: {
          sourceEventId: `playbook:${id}:v${version}`,
          kind: `playbook_${status}`, actor: 'kith-playbooks',
          body: `${str(r.summary)}\n${str(r.detail)}`.trim(),
          occurredAt: str(r.updated_at, str(r.created_at, '1970-01-01T00:00:00.000Z')),
          context: {
            workId: scope === 'global' ? 'global' : (scope.startsWith('ws:') ? scope : `ws:${scope}`),
            ...(typeof r.source_task_id === 'string' && r.source_task_id ? { taskId: r.source_task_id } : {}),
          },
          metadata: { originDb: dbLabel, version, lifecycleStatus: status, hitCount: Number(r.hit_count ?? 1) },
        },
        artifactRefs: extractAttachmentRefs(str(r.detail)),
      });
    }
  }
}

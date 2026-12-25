import type { DatabaseSync } from 'node:sqlite';
import { extractAttachmentRefs } from './kith-importer-files.js';
import type { EventInput } from './types.js';

export interface PendingEventItem {
  event: EventInput;
  artifactRefs: string[];
}

export const COLD_EXPECTED_TASK_COLS = [
  'origin_kind', 'parent_task_id', 'human_check_reason', 'stop_generation', 'capability_json',
];

export const importerTableNames = (db: DatabaseSync) => new Set(
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => String(r.name))
);

export const importerTableColumns = (db: DatabaseSync, table: string) => new Set(
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => String(r.name))
);

export const safeJsonParse = (raw: unknown): unknown => {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
};

export const asStr = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

export const asOptStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export function resolveScopeWorkId(scopeId: string, workIdBySlug: Map<string, string>, allowBareSlug = false): string | undefined {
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

export function loadOutboxPayloads(db: DatabaseSync, tables: Set<string>): Map<string, EventInput> {
  const map = new Map<string, EventInput>();
  if (!tables.has('memory_outbox')) return map;
  for (const r of db.prepare('SELECT source_event_id, payload_json FROM memory_outbox').all() as Array<Record<string, unknown>>) {
    const key = asOptStr(r.source_event_id);
    const parsed = safeJsonParse(r.payload_json);
    if (key && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as Record<string, unknown>).body === 'string') {
      map.set(key, parsed as EventInput);
    }
  }
  return map;
}

export function collectExternalActionsFromDb(
  db: DatabaseSync,
  sourceId: string,
  workIdBySlug: Map<string, string>,
  out: PendingEventItem[]
): void {
  for (const r of db.prepare('SELECT * FROM external_actions ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>) {
    const id = asStr(r.id);
    if (!id) continue;
    const scopeId = asStr(r.scope_id).trim() || 'main';
    const workId = resolveScopeWorkId(scopeId, workIdBySlug);
    const taskId = asOptStr(r.task_id);
    const platform = asStr(r.platform);
    const account = asStr(r.account);
    const actionType = asStr(r.action_type);
    const status = asStr(r.status);
    const title = asOptStr(r.title);
    const extId = asOptStr(r.external_id);
    const extUrl = asOptStr(r.external_url);
    const note = asOptStr(r.note);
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
        occurredAt: asStr(r.updated_at, asStr(r.created_at, '1970-01-01T00:00:00.000Z')),
        context: { originScope: scopeId, ...(taskId ? { taskId } : {}), ...(workId ? { workId } : {}) },
        ...(taskId ? { relations: [{ type: 'derived_from', toKind: 'event', targetSourceId: sourceId, targetSourceEventId: `task:${taskId}:created` }] } : {}),
        metadata: {
          actionId: id, platform, account, actionType, status,
          ...(extId ? { externalId: extId } : {}),
          ...(extUrl ? { externalUrl: extUrl } : {}),
          ...(asOptStr(r.target_key) ? { targetKey: asOptStr(r.target_key) } : {}),
          ...(title ? { title } : {}),
          ...(asOptStr(r.evidence_source) ? { evidenceSource: asOptStr(r.evidence_source) } : {}),
        },
      },
      artifactRefs: note ? extractAttachmentRefs(note) : [],
    });
  }
}

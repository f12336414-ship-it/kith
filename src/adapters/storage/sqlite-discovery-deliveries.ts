import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CommitCreationTaskInput,
  DiscoveryCreationDecision,
  DiscoveryDeliveryRecord,
  DiscoveryDestinationKind,
  ReserveDeliveryInput,
  UpdateDeliveryPatch,
} from '../../contracts/discovery-types.js';
import { createTaskInTx } from './sqlite-task-store.js';

type Row = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export function mapDeliveryRow(r: Row): DiscoveryDeliveryRecord {
  return {
    id: String(r.id), discoveryId: String(r.discovery_id), revision: Number(r.revision ?? 1),
    destinationKind: String(r.destination_kind) as DiscoveryDestinationKind,
    destinationTarget: String(r.destination_target), angleKey: str(r.angle_key),
    status: String(r.status) as DiscoveryDeliveryRecord['status'],
    messageId: str(r.message_id), taskId: str(r.task_id), externalId: str(r.external_id),
    previewPath: str(r.preview_path), previewSha256: str(r.preview_sha256),
    previewKind: str(r.preview_kind) as DiscoveryDeliveryRecord['previewKind'],
    attempt: Number(r.attempt ?? 1),
    clientKey: str(r.client_key),
    decisionStatus: str(r.decision_status) as DiscoveryCreationDecision | undefined,
    decisionReason: str(r.decision_reason),
    error: str(r.error), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
  };
}

export function reserveDiscoveryDelivery(
  db: DatabaseSync,
  input: ReserveDeliveryInput,
): { record: DiscoveryDeliveryRecord; deduplicated: boolean } {
  const angleKey = input.angleKey?.trim() || 'default';
  db.exec('BEGIN IMMEDIATE;');
  try {
    if (input.clientKey) {
      const byClient = db.prepare(`SELECT * FROM discovery_deliveries WHERE client_key = ? LIMIT 1`).get(input.clientKey) as Row | undefined;
      if (byClient) {
        db.exec('COMMIT;');
        return { record: mapDeliveryRow(byClient), deduplicated: true };
      }
    }
    const hit = input.destinationKind === 'workstream_creation'
      ? (db.prepare(
          `SELECT * FROM discovery_deliveries
           WHERE discovery_id = ? AND destination_target = ? AND COALESCE(angle_key, 'default') = ?
             AND destination_kind = 'workstream_creation' LIMIT 1`,
        ).get(input.discoveryId, input.destinationTarget, angleKey) as Row | undefined)
      : (db.prepare(
          `SELECT * FROM discovery_deliveries
           WHERE discovery_id = ? AND revision = ? AND destination_kind = ? AND destination_target = ? LIMIT 1`,
        ).get(input.discoveryId, input.revision, input.destinationKind, input.destinationTarget) as Row | undefined);
    if (hit) {
      if (input.destinationKind === 'workstream_creation' && hit.status === 'failed' && !hit.decision_status) {
        const now = new Date().toISOString();
        db.prepare(
          `UPDATE discovery_deliveries
           SET status = 'pending', revision = ?, task_id = ?, attempt = COALESCE(attempt, 1) + 1,
               error = NULL, preview_path = NULL, preview_sha256 = NULL, preview_kind = NULL,
               client_key = COALESCE(?, client_key), updated_at = ?
           WHERE id = ?`,
        ).run(input.revision, input.taskId ?? null, input.clientKey ?? null, now, String(hit.id));
        const reset = db.prepare(`SELECT * FROM discovery_deliveries WHERE id = ?`).get(String(hit.id)) as Row;
        db.exec('COMMIT;');
        return { record: mapDeliveryRow(reset), deduplicated: false };
      }
      db.exec('COMMIT;');
      return { record: mapDeliveryRow(hit), deduplicated: true };
    }
    const id = `ddel_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO discovery_deliveries (
         id, discovery_id, revision, destination_kind, destination_target, angle_key,
         status, message_id, task_id, client_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
    ).run(
      id, input.discoveryId, input.revision, input.destinationKind, input.destinationTarget,
      input.destinationKind === 'workstream_creation' ? angleKey : (input.angleKey ?? null),
      input.messageId ?? null, input.taskId ?? null, input.clientKey ?? null, now, now,
    );
    const created = db.prepare(`SELECT * FROM discovery_deliveries WHERE id = ?`).get(id) as Row;
    db.exec('COMMIT;');
    return { record: mapDeliveryRow(created), deduplicated: false };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}

export function getDiscoveryDelivery(db: DatabaseSync, id: string): DiscoveryDeliveryRecord | null {
  const row = db.prepare(`SELECT * FROM discovery_deliveries WHERE id = ?`).get(id) as Row | undefined;
  return row ? mapDeliveryRow(row) : null;
}

export function findDiscoveryDeliveryByTaskId(db: DatabaseSync, taskId: string): DiscoveryDeliveryRecord | null {
  const row = db.prepare(`SELECT * FROM discovery_deliveries WHERE task_id = ? LIMIT 1`).get(taskId) as Row | undefined;
  return row ? mapDeliveryRow(row) : null;
}

export function findDeliveryByClientKey(db: DatabaseSync, clientKey: string): DiscoveryDeliveryRecord | null {
  const row = db.prepare(`SELECT * FROM discovery_deliveries WHERE client_key = ? LIMIT 1`).get(clientKey) as Row | undefined;
  return row ? mapDeliveryRow(row) : null;
}

export function findDeliveryByMessageId(db: DatabaseSync, messageId: string): DiscoveryDeliveryRecord | null {
  const row = db.prepare(`SELECT * FROM discovery_deliveries WHERE message_id = ? LIMIT 1`).get(messageId) as Row | undefined;
  return row ? mapDeliveryRow(row) : null;
}

export function commitCreationTaskInTx(
  db: DatabaseSync,
  input: CommitCreationTaskInput,
): { delivery: DiscoveryDeliveryRecord; deduplicated: boolean } {
  const now = new Date().toISOString();
  const angleKey = input.angleKey?.trim() || 'default';
  db.exec('BEGIN IMMEDIATE;');
  try {
    if (input.parentReview) {
      const pr = input.parentReview;
      const { sql, args } = buildUpdateSet({
        status: 'read', decisionStatus: 'revision_requested', decisionReason: pr.decisionReason, clientKey: pr.clientKey,
      }, now);
      const upd = db.prepare(`UPDATE discovery_deliveries SET ${sql} WHERE id = ? AND decision_status = ?`)
        .run(...args, pr.deliveryId, pr.expectedDecision);
      if (Number(upd.changes) === 0) {
        throw Object.assign(new Error('该预览已由其他操作提交修改，请刷新'), { code: 'CONFLICT' });
      }
      db.prepare(
        `INSERT INTO discovery_feedback (id, discovery_id, scope, kind, value, note, source_key, created_at)
         VALUES (?, ?, 'user', 'make_video', 1, ?, NULL, ?)`,
      ).run(`dfb_${randomUUID().slice(0, 12)}`, input.discoveryId, pr.feedbackNote, now);
    }
    if (input.clientKey) {
      const byClient = db.prepare(`SELECT * FROM discovery_deliveries WHERE client_key = ? LIMIT 1`).get(input.clientKey) as Row | undefined;
      if (byClient) { db.exec('COMMIT;'); return { delivery: mapDeliveryRow(byClient), deduplicated: true }; }
    }
    const hit = db.prepare(
      `SELECT * FROM discovery_deliveries
       WHERE discovery_id = ? AND destination_target = ? AND COALESCE(angle_key, 'default') = ?
         AND destination_kind = 'workstream_creation' LIMIT 1`,
    ).get(input.discoveryId, input.destinationTarget, angleKey) as Row | undefined;
    if (hit && !(hit.status === 'failed' && !hit.decision_status)) {
      db.exec('COMMIT;');
      return { delivery: mapDeliveryRow(hit), deduplicated: true };
    }
    let deliveryId: string;
    if (hit) {
      deliveryId = String(hit.id);
      db.prepare(
        `UPDATE discovery_deliveries
         SET status = 'pending', revision = ?, attempt = COALESCE(attempt, 1) + 1,
             error = NULL, preview_path = NULL, preview_sha256 = NULL, preview_kind = NULL,
             client_key = COALESCE(?, client_key), updated_at = ?
         WHERE id = ?`,
      ).run(input.revision, input.clientKey ?? null, now, deliveryId);
    } else {
      deliveryId = `ddel_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO discovery_deliveries (
           id, discovery_id, revision, destination_kind, destination_target, angle_key,
           status, attempt, client_key, created_at, updated_at
         ) VALUES (?, ?, ?, 'workstream_creation', ?, ?, 'pending', 1, ?, ?, ?)`,
      ).run(deliveryId, input.discoveryId, input.revision, input.destinationTarget, angleKey, input.clientKey ?? null, now, now);
    }
    createTaskInTx(db, input.task);
    db.prepare(`UPDATE discovery_deliveries SET task_id = ?, updated_at = ? WHERE id = ?`).run(input.task.id, now, deliveryId);
    const saved = db.prepare(`SELECT * FROM discovery_deliveries WHERE id = ?`).get(deliveryId) as Row;
    db.exec('COMMIT;');
    return { delivery: mapDeliveryRow(saved), deduplicated: false };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}

function buildUpdateSet(patch: UpdateDeliveryPatch, now: string): { sql: string; args: Array<string | null> } {
  const sets = ['status = ?', 'updated_at = ?'];
  const args: Array<string | null> = [patch.status, now];
  const map: Array<[keyof UpdateDeliveryPatch, string]> = [
    ['messageId', 'message_id'], ['taskId', 'task_id'], ['externalId', 'external_id'],
    ['previewPath', 'preview_path'], ['previewSha256', 'preview_sha256'], ['previewKind', 'preview_kind'],
    ['clientKey', 'client_key'], ['decisionStatus', 'decision_status'], ['decisionReason', 'decision_reason'],
    ['error', 'error'],
  ];
  for (const [prop, col] of map) {
    if (patch[prop] === undefined) continue;
    sets.push(`${col} = ?`);
    args.push((patch[prop] as string | null) ?? null);
  }
  return { sql: sets.join(', '), args };
}

export function updateDiscoveryDelivery(
  db: DatabaseSync,
  id: string,
  patch: UpdateDeliveryPatch,
): DiscoveryDeliveryRecord | null {
  const { sql, args } = buildUpdateSet(patch, new Date().toISOString());
  const res = db.prepare(`UPDATE discovery_deliveries SET ${sql} WHERE id = ?`).run(...args, id);
  if (Number(res.changes) === 0) return null;
  return getDiscoveryDelivery(db, id);
}

export function transitionDeliveryDecision(
  db: DatabaseSync,
  id: string,
  expectedDecision: DiscoveryCreationDecision | null,
  patch: UpdateDeliveryPatch,
): DiscoveryDeliveryRecord | null {
  const { sql, args } = buildUpdateSet(patch, new Date().toISOString());
  const res = expectedDecision === null
    ? db.prepare(`UPDATE discovery_deliveries SET ${sql} WHERE id = ? AND decision_status IS NULL`).run(...args, id)
    : db.prepare(`UPDATE discovery_deliveries SET ${sql} WHERE id = ? AND decision_status = ?`).run(...args, id, expectedDecision);
  if (Number(res.changes) === 0) return null;
  return getDiscoveryDelivery(db, id);
}

export function deleteDiscoveryDelivery(db: DatabaseSync, id: string): void {
  db.prepare(`DELETE FROM discovery_deliveries WHERE id = ?`).run(id);
}

export function listDiscoveryDeliveries(
  db: DatabaseSync,
  opts: { discoveryId?: string; destinationKind?: DiscoveryDestinationKind; sinceIso?: string; limit?: number } = {},
): DiscoveryDeliveryRecord[] {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (opts.discoveryId) { clauses.push('discovery_id = ?'); params.push(opts.discoveryId); }
  if (opts.destinationKind) { clauses.push('destination_kind = ?'); params.push(opts.destinationKind); }
  if (opts.sinceIso) { clauses.push('created_at >= ?'); params.push(opts.sinceIso); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);
  return db.prepare(`SELECT * FROM discovery_deliveries ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params).map((r) => mapDeliveryRow(r as Row));
}

export function countDiscoverySharesSince(db: DatabaseSync, sinceIso: string): number {
  const row = db.prepare(
    `SELECT COUNT(DISTINCT discovery_id || ':' || revision) AS cnt
     FROM discovery_deliveries
     WHERE destination_kind = 'main_chat' AND status IN ('pending', 'accepted', 'read') AND created_at >= ?`,
  ).get(sinceIso) as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function findDiscoveryIdByMessageId(db: DatabaseSync, messageId: string): string | null {
  const row = db.prepare(`SELECT discovery_id FROM discovery_deliveries WHERE message_id = ? LIMIT 1`).get(messageId) as { discovery_id?: string } | undefined;
  return row?.discovery_id ?? null;
}

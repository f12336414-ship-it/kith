import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_LOCAL_EGRESS_POLICY, type EngineEgressPolicy } from './egress-policy.js';
import type { EngineCapabilities } from './sidecar.js';

export type EngineConsumerRole = 'primary' | 'shadow' | 'rollback_ready' | 'retired';
export type EngineConsumerStatus = 'ok' | 'catching_up' | 'needs_rebuild' | 'quarantined' | 'offline';

export interface EngineConsumerRecord {
  ownerId: string;
  consumerId: string;
  datasetId: string;
  epoch: number;
  engineName: string;
  engineVersion: string;
  role: EngineConsumerRole;
  status: EngineConsumerStatus;
  cursorSeq: number;
  capabilities: EngineCapabilities;
  egressPolicy: EngineEgressPolicy;
  updatedAt: string;
}

export interface RegisterEngineConsumerInput {
  ownerId: string;
  consumerId: string;
  datasetId: string;
  epoch: number;
  engineName: string;
  engineVersion?: string;
  role: EngineConsumerRole;
  status?: EngineConsumerStatus;
  cursorSeq?: number;
  capabilities?: EngineCapabilities;
  egressPolicy?: EngineEgressPolicy;
}

export function ensureEngineConsumerSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS engine_consumers (
      owner_id TEXT NOT NULL,
      consumer_id TEXT NOT NULL,
      dataset_id TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      engine_name TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('primary', 'shadow', 'rollback_ready', 'retired')),
      status TEXT NOT NULL CHECK (status IN ('ok', 'catching_up', 'needs_rebuild', 'quarantined', 'offline')),
      cursor_seq INTEGER NOT NULL DEFAULT 0,
      capabilities_json TEXT NOT NULL,
      egress_policy_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner_id, consumer_id)
    );
  `);
}

function mapConsumerRow(r: Record<string, unknown>): EngineConsumerRecord {
  return {
    ownerId: String(r.owner_id),
    consumerId: String(r.consumer_id),
    datasetId: String(r.dataset_id),
    epoch: Number(r.epoch),
    engineName: String(r.engine_name),
    engineVersion: String(r.engine_version),
    role: String(r.role) as EngineConsumerRole,
    status: String(r.status) as EngineConsumerStatus,
    cursorSeq: Number(r.cursor_seq),
    capabilities: JSON.parse(String(r.capabilities_json)) as EngineCapabilities,
    egressPolicy: JSON.parse(String(r.egress_policy_json)) as EngineEgressPolicy,
    updatedAt: String(r.updated_at),
  };
}

export function registerEngineConsumer(db: DatabaseSync, input: RegisterEngineConsumerInput): EngineConsumerRecord {
  ensureEngineConsumerSchema(db);
  const now = new Date().toISOString();
  const engineVersion = input.engineVersion ?? '1.0.0';
  const status = input.status ?? 'catching_up';
  const cursorSeq = Math.max(0, Math.trunc(input.cursorSeq ?? 0));
  const capsJson = JSON.stringify(input.capabilities ?? {});
  const egressJson = JSON.stringify(input.egressPolicy ?? DEFAULT_LOCAL_EGRESS_POLICY);
  db.prepare(
    `INSERT INTO engine_consumers (
       owner_id, consumer_id, dataset_id, epoch, engine_name, engine_version,
       role, status, cursor_seq, capabilities_json, egress_policy_json, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_id, consumer_id) DO UPDATE SET
       dataset_id = excluded.dataset_id,
       epoch = excluded.epoch,
       engine_name = excluded.engine_name,
       engine_version = excluded.engine_version,
       role = excluded.role,
       status = excluded.status,
       cursor_seq = excluded.cursor_seq,
       capabilities_json = excluded.capabilities_json,
       egress_policy_json = excluded.egress_policy_json,
       updated_at = excluded.updated_at`
  ).run(
    input.ownerId, input.consumerId, input.datasetId, input.epoch,
    input.engineName, engineVersion, input.role, status, cursorSeq,
    capsJson, egressJson, now
  );
  return getEngineConsumer(db, input.ownerId, input.consumerId)!;
}

export function getEngineConsumer(db: DatabaseSync, ownerId: string, consumerId: string): EngineConsumerRecord | null {
  ensureEngineConsumerSchema(db);
  const row = db.prepare(
    `SELECT * FROM engine_consumers WHERE owner_id = ? AND consumer_id = ?`
  ).get(ownerId, consumerId) as Record<string, unknown> | undefined;
  return row ? mapConsumerRow(row) : null;
}

export function listEngineConsumers(db: DatabaseSync, ownerId: string): EngineConsumerRecord[] {
  ensureEngineConsumerSchema(db);
  const rows = db.prepare(
    `SELECT * FROM engine_consumers WHERE owner_id = ? ORDER BY updated_at DESC, consumer_id ASC`
  ).all(ownerId) as Array<Record<string, unknown>>;
  return rows.map(mapConsumerRow);
}

export function updateConsumerCursor(
  db: DatabaseSync,
  ownerId: string,
  consumerId: string,
  cursorSeq: number,
  datasetId?: string,
  epoch?: number,
  status?: EngineConsumerStatus
): EngineConsumerRecord | null {
  ensureEngineConsumerSchema(db);
  const existing = getEngineConsumer(db, ownerId, consumerId);
  if (!existing) return null;
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE engine_consumers
     SET cursor_seq = ?, dataset_id = ?, epoch = ?, status = ?, updated_at = ?
     WHERE owner_id = ? AND consumer_id = ?`
  ).run(
    Math.max(0, Math.trunc(cursorSeq)),
    datasetId ?? existing.datasetId,
    epoch ?? existing.epoch,
    status ?? existing.status,
    now,
    ownerId,
    consumerId
  );
  return getEngineConsumer(db, ownerId, consumerId);
}

export function setConsumerStatus(
  db: DatabaseSync,
  ownerId: string,
  consumerId: string,
  status: EngineConsumerStatus
): EngineConsumerRecord | null {
  ensureEngineConsumerSchema(db);
  const now = new Date().toISOString();
  const res = db.prepare(
    `UPDATE engine_consumers SET status = ?, updated_at = ? WHERE owner_id = ? AND consumer_id = ?`
  ).run(status, now, ownerId, consumerId);
  if (!res.changes) return null;
  return getEngineConsumer(db, ownerId, consumerId);
}

export function setConsumerRole(
  db: DatabaseSync,
  ownerId: string,
  consumerId: string,
  role: EngineConsumerRole
): EngineConsumerRecord | null {
  ensureEngineConsumerSchema(db);
  const now = new Date().toISOString();
  const res = db.prepare(
    `UPDATE engine_consumers SET role = ?, updated_at = ? WHERE owner_id = ? AND consumer_id = ?`
  ).run(role, now, ownerId, consumerId);
  if (!res.changes) return null;
  return getEngineConsumer(db, ownerId, consumerId);
}

export function markStaleEpochConsumers(
  db: DatabaseSync,
  ownerId: string,
  datasetId: string,
  epoch: number
): number {
  ensureEngineConsumerSchema(db);
  const now = new Date().toISOString();
  const res = db.prepare(
    `UPDATE engine_consumers
     SET status = 'needs_rebuild', updated_at = ?
     WHERE owner_id = ? AND role != 'retired' AND status != 'needs_rebuild'
       AND (dataset_id != ? OR epoch != ?)`
  ).run(now, ownerId, datasetId, epoch);
  return Number(res.changes ?? 0);
}

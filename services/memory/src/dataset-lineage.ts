import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface DatasetInfo {
  datasetId: string;
  epoch: number;
}

const KEY_DATASET_ID = 'dataset_id';
const KEY_EPOCH = 'epoch';
const KEY_EPOCH_REASON = 'dataset_epoch_reason';
const KEY_EPOCH_UPDATED_AT = 'dataset_epoch_updated_at';

function readMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? String(row.value) : null;
}

function parseEpoch(raw: string | null): number {
  const n = raw !== null ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= 1 ? n : 1;
}

export function initDatasetMeta(db: DatabaseSync): DatasetInfo {
  const insert = db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)');
  insert.run(KEY_DATASET_ID, randomUUID());
  insert.run(KEY_EPOCH, '1');
  const datasetId = readMeta(db, KEY_DATASET_ID)!;
  const epoch = parseEpoch(readMeta(db, KEY_EPOCH));
  return { datasetId, epoch };
}

export function getDatasetInfo(db: DatabaseSync): DatasetInfo {
  const rawId = readMeta(db, KEY_DATASET_ID);
  const rawEpoch = readMeta(db, KEY_EPOCH);
  if (!rawId || rawEpoch === null) {
    return initDatasetMeta(db);
  }
  return { datasetId: rawId, epoch: parseEpoch(rawEpoch) };
}

export function bumpDatasetEpoch(db: DatabaseSync, reason: string, overrideDatasetId?: string): DatasetInfo {
  const current = getDatasetInfo(db);
  const nextEpoch = current.epoch + 1;
  const nextDatasetId = overrideDatasetId && overrideDatasetId.trim().length > 0
    ? overrideDatasetId.trim()
    : current.datasetId;
  const upsert = db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)');
  upsert.run(KEY_DATASET_ID, nextDatasetId);
  upsert.run(KEY_EPOCH, String(nextEpoch));
  upsert.run(KEY_EPOCH_REASON, reason);
  upsert.run(KEY_EPOCH_UPDATED_AT, new Date().toISOString());
  return { datasetId: nextDatasetId, epoch: nextEpoch };
}

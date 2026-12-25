import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryCoreStore } from './store.js';
import { sha256Hex } from './tokenizer.js';
import { type ArchiveFileEntry, MemoryError, type TombstoneCheckpoint } from './types.js';

export function writeJsonl(filePath: string, rows: readonly unknown[]): void {
  fs.writeFileSync(filePath, rows.length ? rows.map((r) => JSON.stringify(r)).join('\n') + '\n' : '', 'utf8');
}

export function readJsonl<T = Record<string, unknown>>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as T);
}

export function readStrictTombstoneLog(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new MemoryError('TOMBSTONE_LOG_NOT_FOUND', `Tombstone log file not found: ${filePath}`, 400);
  }
  let rows: Array<Record<string, unknown>>;
  try { rows = readJsonl<Record<string, unknown>>(filePath); }
  catch (err) { throw new MemoryError('TOMBSTONE_LOG_INVALID', `Invalid tombstone JSONL: ${err instanceof Error ? err.message : String(err)}`, 400); }
  for (const row of rows) {
    if (typeof row.owner_id !== 'string' || typeof row.key_hash !== 'string' || !row.owner_id || !row.key_hash) {
      throw new MemoryError('TOMBSTONE_LOG_INVALID', 'Tombstone entry missing owner_id or key_hash', 400);
    }
  }
  return rows;
}

export function archiveFileEntry(rootDir: string, fullPath: string): ArchiveFileEntry {
  const buf = fs.readFileSync(fullPath);
  return { path: path.relative(rootDir, fullPath).split(path.sep).join('/'), bytes: buf.byteLength, sha256: sha256Hex(buf) };
}

const ARCHIVE_JSONL_FILES = [
  'identities.jsonl', 'events.jsonl', 'memories.jsonl', 'constraints.jsonl',
  'relations.jsonl', 'changes.jsonl', 'tombstones.jsonl', 'artifacts.jsonl', 'gaps.jsonl',
];

export function listRelativeFiles(rootDir: string, subDir: string): string[] {
  const start = path.join(rootDir, subDir);
  if (!fs.existsSync(start)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(path.relative(rootDir, full).split(path.sep).join('/'));
    }
  };
  walk(start);
  return out;
}

export function publishStagedArchive(stageDir: string, resolvedOut: string): void {
  if (fs.existsSync(resolvedOut)) {
    const entries = fs.readdirSync(resolvedOut);
    if (entries.length > 0 && !entries.includes('manifest.json')) {
      throw new MemoryError('EXPORT_DIR_NOT_EMPTY', 'Target export directory is non-empty and not an existing memory archive', 409);
    }
    // Remove only archive-owned entries so unrelated files in a reused directory are untouched.
    fs.rmSync(path.join(resolvedOut, 'blobs'), { recursive: true, force: true });
    fs.rmSync(path.join(resolvedOut, 'schema'), { recursive: true, force: true });
    fs.rmSync(path.join(resolvedOut, 'snapshot.db'), { force: true });
    fs.rmSync(path.join(resolvedOut, 'manifest.json'), { force: true });
    for (const name of ARCHIVE_JSONL_FILES) fs.rmSync(path.join(resolvedOut, name), { force: true });
  } else {
    fs.mkdirSync(resolvedOut, { recursive: true });
  }

  for (const name of fs.readdirSync(stageDir)) {
    const src = path.join(stageDir, name);
    const dst = path.join(resolvedOut, name);
    try {
      fs.renameSync(src, dst);
    } catch {
      fs.cpSync(src, dst, { recursive: true });
    }
  }
}

export function computeTombstoneChainHash(
  rows: ReadonlyArray<{ owner_id: unknown; key_hash: unknown }>
): string {
  const keys = rows
    .map((r) => `${String(r.owner_id)}|${String(r.key_hash)}`)
    .sort();
  return sha256Hex(keys.join('\n'));
}

export function buildTombstoneCheckpoint(store: MemoryCoreStore): TombstoneCheckpoint {
  const rows = store.db.prepare(
    'SELECT owner_id, key_hash FROM tombstones ORDER BY owner_id ASC, key_hash ASC'
  ).all() as Array<{ owner_id: string; key_hash: string }>;
  const owners = [...new Set(rows.map((r) => r.owner_id))].sort();
  const maxSeqRow = store.db.prepare('SELECT COALESCE(MAX(last_seq), 0) AS s FROM owner_seq').get() as { s: number };
  return {
    formatVersion: '1.0.0',
    createdAt: new Date().toISOString(),
    ownerIds: owners,
    count: rows.length,
    maxSeq: Number(maxSeqRow.s),
    chainHash: computeTombstoneChainHash(rows),
  };
}

export function exportTombstoneCheckpoint(store: MemoryCoreStore, checkpointPath: string): TombstoneCheckpoint {
  const checkpoint = buildTombstoneCheckpoint(store);
  const resolved = path.resolve(checkpointPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(checkpoint, null, 2) + '\n', 'utf8'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(tmp, resolved);
  return checkpoint;
}

export function readStrictTombstoneCheckpoint(filePath: string): TombstoneCheckpoint {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new MemoryError('TOMBSTONE_CHECKPOINT_NOT_FOUND', `Tombstone checkpoint not found: ${filePath}`, 400);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch (err) { throw new MemoryError('TOMBSTONE_CHECKPOINT_INVALID', `Invalid checkpoint JSON: ${err instanceof Error ? err.message : String(err)}`, 400); }
  const c = parsed as Record<string, unknown>;
  if (!c || typeof c.count !== 'number' || typeof c.chainHash !== 'string' || !c.chainHash) {
    throw new MemoryError('TOMBSTONE_CHECKPOINT_INVALID', 'Tombstone checkpoint missing count or chainHash', 400);
  }
  return parsed as TombstoneCheckpoint;
}

export function verifyTombstoneFreshness(
  rows: ReadonlyArray<Record<string, unknown>>,
  checkpoint: TombstoneCheckpoint
): void {
  const unique = new Map<string, { owner_id: string; key_hash: string }>();
  for (const r of rows) {
    const k = `${String(r.owner_id)}|${String(r.key_hash)}`;
    if (!unique.has(k)) unique.set(k, { owner_id: String(r.owner_id), key_hash: String(r.key_hash) });
  }
  if (unique.size < checkpoint.count) {
    throw new MemoryError(
      'TOMBSTONE_LOG_STALE',
      `Tombstone log is stale (${unique.size} entries < expected checkpoint ${checkpoint.count})`,
      409
    );
  }
  if (unique.size === checkpoint.count) {
    const actualHash = computeTombstoneChainHash([...unique.values()]);
    if (actualHash !== checkpoint.chainHash) {
      throw new MemoryError('TOMBSTONE_LOG_STALE', 'Tombstone log hash does not match freshness checkpoint', 409);
    }
  }
}

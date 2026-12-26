import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  extractExtensionsWithUnknowns,
  IDENTITY_KNOWN_FIELDS,
  isPlainObject,
  validateRowExtensions,
} from './archive-codec.js';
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

export function assertNoForgetLeaks(
  events: ReadonlyArray<Record<string, unknown>>,
  memories: ReadonlyArray<Record<string, unknown>>,
  artifacts: ReadonlyArray<Record<string, unknown>>,
  tombstones: ReadonlyArray<Record<string, unknown>>
): void {
  const tombSet = new Set(tombstones.map((t) => `${t.owner_id}|${t.key_hash}`));
  for (const ev of events) {
    if (ev.deleted_at && (ev.body !== null || ev.metadata_json !== null || ev.extensions_json !== null || ev.critical_extensions_json !== null)) {
      throw new MemoryError('FORGET_LEAK_DETECTED', `Deleted event ${ev.event_id} retains body, metadata_json, or extensions`, 500);
    }
  }
  for (const m of memories) {
    const tombKey = `${m.owner_id}|${sha256Hex(`${m.owner_id}|memory|${m.memory_id}`)}`;
    const revKey = `${m.owner_id}|${sha256Hex(`${m.owner_id}|memory|${m.memory_id}|r${Number(m.revision)}`)}`;
    const isForgotten = m.status === 'withdrawn' && (m.value === '[deleted]' || tombSet.has(tombKey) || tombSet.has(revKey));
    if (isForgotten && (m.value !== '[deleted]' || m.metadata_json !== null || m.extensions_json !== null || m.critical_extensions_json !== null)) {
      throw new MemoryError('FORGET_LEAK_DETECTED', `Forgotten memory ${m.memory_id}@r${m.revision} retains value, metadata_json, or extensions`, 500);
    }
  }
  for (const art of artifacts) {
    if (art.deleted_at && (art.extensions_json !== null || art.critical_extensions_json !== null)) {
      throw new MemoryError('FORGET_LEAK_DETECTED', `Deleted artifact ${art.artifact_id} retains extensions`, 500);
    }
  }
}

export function collectEventArtifactIds(snap: DatabaseSync): Map<string, string[]> {
  const rows = snap.prepare(
    `SELECT from_id, to_id FROM relations WHERE from_kind = 'event' AND to_kind = 'artifact' ORDER BY id ASC`
  ).all() as Array<{ from_id: string; to_id: string }>;
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const list = map.get(r.from_id) ?? [];
    if (!list.includes(r.to_id)) list.push(r.to_id);
    map.set(r.from_id, list);
  }
  return map;
}

export function validateArchiveJsonlExtensions(archiveDir: string): void {
  for (const name of ARCHIVE_JSONL_FILES) {
    const full = path.join(archiveDir, name);
    if (!fs.existsSync(full)) continue;
    const rows = readJsonl<Record<string, unknown>>(full);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const ctx = `${name}:${i + 1}`;
      validateRowExtensions(row, ctx);
      if (isPlainObject(row.data)) {
        validateRowExtensions(row.data, `${ctx}.data`);
      }
    }
  }
}

export function importIdentityRow(store: MemoryCoreStore, row: Record<string, unknown>, idx: number): void {
  const table = typeof row.table === 'string' ? row.table : '';
  const data = isPlainObject(row.data) ? row.data : {};
  const ensureOwner = (ownerId: string, createdAt: string): void => {
    store.db.prepare('INSERT OR IGNORE INTO owners (owner_id, created_at) VALUES (?, ?)').run(ownerId, createdAt);
    store.db.prepare('INSERT OR IGNORE INTO owner_seq (owner_id, last_seq) VALUES (?, 0)').run(ownerId);
    store.db.prepare('INSERT OR IGNORE INTO engine_state (owner_id, indexed_through, extracted_through, engine_status, updated_at) VALUES (?, 0, 0, ?, ?)').run(ownerId, 'ok', createdAt);
  };
  if (table === 'owners') {
    ensureOwner(String(data.owner_id), String(data.created_at));
  } else if (table === 'sources') {
    store.db.prepare('INSERT OR IGNORE INTO sources (source_id, owner_id, label, created_at) VALUES (?, ?, ?, ?)')
      .run(String(data.source_id), String(data.owner_id), (data.label ?? null) as string | null, String(data.created_at));
  } else if (table === 'works') {
    store.db.prepare('INSERT OR IGNORE INTO works (work_id, owner_id, alias, title, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(String(data.work_id), String(data.owner_id), String(data.alias), (data.title ?? null) as string | null, String(data.created_at));
  } else if (table === 'identities' || (!table && typeof row.identity_id === 'string')) {
    const merged: Record<string, unknown> = { ...data, ...row };
    const identityId = String(merged.identity_id);
    const ownerId = String(merged.owner_id);
    const createdAt = String(merged.created_at ?? new Date().toISOString());
    const updatedAt = String(merged.updated_at ?? createdAt);
    const canonicalName = String(merged.canonical_name ?? merged.label ?? identityId);
    const aliasesJson = typeof merged.aliases_json === 'string'
      ? merged.aliases_json
      : JSON.stringify(Array.isArray(merged.aliases) ? merged.aliases : []);
    const externalRefsJson = typeof merged.external_refs_json === 'string'
      ? merged.external_refs_json
      : JSON.stringify(Array.isArray(merged.external_refs) ? merged.external_refs : []);
    const { extensionsJson, criticalExtensionsJson } = extractExtensionsWithUnknowns(
      row, IDENTITY_KNOWN_FIELDS, `identities.jsonl:${idx + 1}`, isPlainObject(row.data) ? [row.data] : []
    );
    ensureOwner(ownerId, createdAt);
    store.db.prepare(
      `INSERT OR REPLACE INTO identities (identity_id, owner_id, kind, canonical_name, status, merged_into_id, aliases_json, external_refs_json, extensions_json, critical_extensions_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      identityId, ownerId, String(merged.kind), canonicalName, String(merged.status ?? 'active'),
      (merged.merged_into_id ?? null) as string | null, aliasesJson, externalRefsJson,
      extensionsJson, criticalExtensionsJson, createdAt, updatedAt
    );
  }
}

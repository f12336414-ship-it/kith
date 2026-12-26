import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import {
  archiveFileEntry as fileEntry, exportTombstoneCheckpoint, listRelativeFiles, publishStagedArchive,
  readJsonl, readStrictTombstoneCheckpoint, readStrictTombstoneLog, verifyTombstoneFreshness, writeJsonl,
} from './archive-helpers.js';
import { isDirectiveEvent } from './directives.js';
import { SCHEMA_VERSION } from './schema.js';
import { MemoryCoreStore } from './store.js';
import { sha256Hex } from './tokenizer.js';
import { type ArchiveFileEntry, type ArchiveManifest, MemoryError, type VerifyArchiveResult } from './types.js';
export { exportTombstoneCheckpoint };

export async function exportArchive(store: MemoryCoreStore, outDir: string): Promise<ArchiveManifest> {
  const resolvedOut = path.resolve(outDir);
  if (fs.existsSync(resolvedOut)) {
    const existing = fs.readdirSync(resolvedOut);
    if (existing.length > 0 && !existing.includes('manifest.json')) {
      throw new MemoryError('EXPORT_DIR_NOT_EMPTY', 'Target export directory is non-empty and not an existing memory archive', 409);
    }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-mem-snap-'));
  const frozenPath = path.join(tmpDir, 'frozen.db');
  const stageDir = path.join(tmpDir, 'stage');
  fs.mkdirSync(path.join(stageDir, 'schema'), { recursive: true });
  fs.mkdirSync(path.join(stageDir, 'blobs'), { recursive: true });
  const cleanSnapPath = path.join(stageDir, 'snapshot.db');

  try {
    await backup(store.db, frozenPath);
    const snap = new DatabaseSync(frozenPath);
    try {
      const snapshotSeq = Number((snap.prepare('SELECT COALESCE(MAX(last_seq), 0) AS s FROM owner_seq').get() as { s: number }).s);
      const owners = snap.prepare('SELECT * FROM owners ORDER BY owner_id').all();
      const sources = snap.prepare('SELECT * FROM sources ORDER BY source_id').all();
      const works = snap.prepare('SELECT * FROM works ORDER BY work_id').all();
      const events = snap.prepare('SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id ORDER BY e.seq ASC').all() as Array<Record<string, unknown>>;
      const memories = snap.prepare('SELECT * FROM memories ORDER BY memory_id, revision').all() as Array<Record<string, unknown>>;
      const constraints = snap.prepare('SELECT * FROM constraints ORDER BY seq ASC, constraint_id ASC').all();
      const relations = snap.prepare('SELECT owner_id, from_kind, from_id, type, to_kind, to_id, created_at FROM relations ORDER BY id ASC').all();
      const changes = snap.prepare('SELECT * FROM changes ORDER BY owner_id, seq ASC').all();
      const tombstones = snap.prepare('SELECT * FROM tombstones ORDER BY owner_id, key_hash ASC').all() as Array<Record<string, unknown>>;
      const tombSet = new Set(tombstones.map((t) => `${t.owner_id}|${t.key_hash}`));
      for (const ev of events) {
        if (ev.deleted_at && (ev.body !== null || ev.metadata_json !== null)) {
          throw new MemoryError('FORGET_LEAK_DETECTED', `Deleted event ${ev.event_id} retains body or metadata_json`, 500);
        }
      }
      for (const m of memories) {
        const tombKey = `${m.owner_id}|${sha256Hex(`${m.owner_id}|memory|${m.memory_id}`)}`;
        const revKey = `${m.owner_id}|${sha256Hex(`${m.owner_id}|memory|${m.memory_id}|r${Number(m.revision)}`)}`;
        const isForgotten = m.status === 'withdrawn' && (m.value === '[deleted]' || tombSet.has(tombKey) || tombSet.has(revKey));
        if (isForgotten && (m.value !== '[deleted]' || m.metadata_json !== null)) {
          throw new MemoryError('FORGET_LEAK_DETECTED', `Forgotten memory ${m.memory_id}@r${m.revision} retains value or metadata_json`, 500);
        }
      }
      const artifacts = snap.prepare('SELECT * FROM artifacts ORDER BY artifact_id ASC').all() as Array<Record<string, unknown>>;
      const gaps = snap.prepare(`SELECT * FROM pending_relations WHERE status != 'resolved' ORDER BY id ASC`).all();
      const identities = [
        ...owners.map((r) => ({ table: 'owners', data: r })),
        ...sources.map((r) => ({ table: 'sources', data: r })),
        ...works.map((r) => ({ table: 'works', data: r })),
      ];
      writeJsonl(path.join(stageDir, 'identities.jsonl'), identities);
      writeJsonl(path.join(stageDir, 'events.jsonl'), events);
      writeJsonl(path.join(stageDir, 'memories.jsonl'), memories);
      writeJsonl(path.join(stageDir, 'constraints.jsonl'), constraints);
      writeJsonl(path.join(stageDir, 'relations.jsonl'), relations);
      writeJsonl(path.join(stageDir, 'changes.jsonl'), changes);
      writeJsonl(path.join(stageDir, 'tombstones.jsonl'), tombstones);
      writeJsonl(path.join(stageDir, 'artifacts.jsonl'), artifacts);
      writeJsonl(path.join(stageDir, 'gaps.jsonl'), gaps);
      fs.writeFileSync(path.join(stageDir, 'schema', 'schema-v1.json'), JSON.stringify({ schemaVersion: SCHEMA_VERSION, canonicalSource: 'jsonl', timeZone: 'UTC', snapshotSeq }, null, 2) + '\n', 'utf8');

      const files: ArchiveFileEntry[] = [];
      for (const art of artifacts) {
        if (art.deleted_at) continue;
        const digest = String(art.digest);
        const src = store.blobs.pathFor(digest);
        if (!fs.existsSync(src)) continue;
        const rel = path.join('blobs', digest.slice(0, 2), digest);
        const dst = path.join(stageDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        files.push(fileEntry(stageDir, dst));
      }

      snap.exec('DROP TABLE IF EXISTS events_fts; DROP TABLE IF EXISTS memories_fts; DROP TABLE IF EXISTS jobs; DROP TABLE IF EXISTS cognition_proposals; DROP TABLE IF EXISTS memory_digests;');
      snap.exec(`VACUUM INTO '${cleanSnapPath.replace(/'/g, "''")}';`);
      const mirror = fileEntry(stageDir, cleanSnapPath);

      const canonicalFiles = [
        'schema/schema-v1.json', 'identities.jsonl', 'events.jsonl', 'memories.jsonl',
        'constraints.jsonl', 'relations.jsonl', 'changes.jsonl', 'tombstones.jsonl', 'artifacts.jsonl', 'gaps.jsonl',
      ];
      for (const rel of canonicalFiles) files.push(fileEntry(stageDir, path.join(stageDir, rel)));

  const manifest: ArchiveManifest = {
        formatVersion: '1.0.0', canonicalSource: 'jsonl', snapshotSeq, createdAt: new Date().toISOString(),
        counts: { owners: owners.length, sources: sources.length, works: works.length, events: events.length, memories: memories.length, constraints: constraints.length, relations: relations.length, changes: changes.length, tombstones: tombstones.length, artifacts: artifacts.length, gaps: gaps.length },
        files: files.sort((a, b) => a.path.localeCompare(b.path)), mirror,
      };
      fs.writeFileSync(path.join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      const check = verifyArchive(stageDir);
      if (!check.ok) throw new MemoryError('ARCHIVE_INVALID', `Staged archive invalid: ${check.errors.join('; ')}`, 500);
      publishStagedArchive(stageDir, resolvedOut);
      return manifest;
    } finally { snap.close(); }
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

export function exportTombstoneLog(store: MemoryCoreStore, outPath: string): number {
  const rows = store.db.prepare('SELECT owner_id, key_hash, target_kind, target_id, operation_id, recorded_at FROM tombstones ORDER BY recorded_at ASC').all();
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  writeJsonl(outPath, rows);
  return rows.length;
}

export function verifyArchive(archiveDir: string): VerifyArchiveResult {
  const resolved = path.resolve(archiveDir);
  const manifestPath = path.join(resolved, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, snapshotSeq: 0, mirrorPresent: false, warnings: [], errors: ['Missing manifest.json'], counts: {} };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ArchiveManifest;
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const entry of manifest.files) {
    const full = path.join(resolved, entry.path);
    if (!fs.existsSync(full)) { errors.push(`Missing file: ${entry.path}`); continue; }
    const buf = fs.readFileSync(full);
    if (buf.byteLength !== entry.bytes) errors.push(`Size mismatch: ${entry.path} (expected ${entry.bytes}, got ${buf.byteLength})`);
    else if (sha256Hex(buf) !== entry.sha256) errors.push(`Checksum mismatch: ${entry.path}`);
  }
  const fileSet = new Set(manifest.files.map((f) => f.path));
  for (const rel of listRelativeFiles(resolved, 'blobs')) {
    if (!fileSet.has(rel)) errors.push(`Unlisted extra blob file in archive: ${rel}`);
  }
  if (errors.length > 0) return { ok: false, snapshotSeq: manifest.snapshotSeq, mirrorPresent: false, warnings, errors, counts: manifest.counts };

  const artifacts = readJsonl<Record<string, unknown>>(path.join(resolved, 'artifacts.jsonl'));
  for (const art of artifacts) {
    if (art.deleted_at) continue;
    const digest = String(art.digest);
    const rel = `blobs/${digest.slice(0, 2)}/${digest}`;
    if (!fileSet.has(rel) || !fs.existsSync(path.join(resolved, rel))) errors.push(`Missing referenced blob: ${digest}`);
  }

  let mirrorPresent = false;
  const snapPath = path.join(resolved, 'snapshot.db');
  if (fs.existsSync(snapPath)) {
    mirrorPresent = true;
    if (manifest.mirror) {
      const buf = fs.readFileSync(snapPath);
      if (buf.byteLength !== manifest.mirror.bytes) errors.push(`Size mismatch: snapshot.db (expected ${manifest.mirror.bytes}, got ${buf.byteLength})`);
      else if (sha256Hex(buf) !== manifest.mirror.sha256) errors.push('Checksum mismatch: snapshot.db');
    }
    if (errors.length === 0) {
      const events = readJsonl<Record<string, unknown>>(path.join(resolved, 'events.jsonl'));
      const memories = readJsonl<Record<string, unknown>>(path.join(resolved, 'memories.jsonl'));
      const snap = new DatabaseSync(snapPath, { readOnly: true });
      try {
        const tables = new Set((snap.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>).map((t) => t.name));
        for (const forbidden of ['events_fts', 'memories_fts', 'jobs']) {
          if (tables.has(forbidden)) errors.push(`Rebuildable table leaked into snapshot.db: ${forbidden}`);
        }
        const evCnt = Number((snap.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c);
        const memCnt = Number((snap.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }).c);
        if (evCnt !== events.length) errors.push(`Event count mismatch between jsonl (${events.length}) and snapshot.db (${evCnt})`);
        if (memCnt !== memories.length) errors.push(`Memory count mismatch between jsonl (${memories.length}) and snapshot.db (${memCnt})`);
      } finally { snap.close(); }
    }
  } else {
    warnings.push('Optional snapshot.db mirror missing; verified canonical JSONL + blobs');
  }
  return { ok: errors.length === 0, snapshotSeq: manifest.snapshotSeq, mirrorPresent, warnings, errors, counts: manifest.counts };
}

export interface ImportArchiveOptions {
  requireTombstoneLog?: boolean; tombstoneLogPath?: string;
  tombstoneCheckpointPath?: string; breakGlass?: { by: string; reason: string };
}

export function importArchive(archiveDir: string, targetDataDir: string, opts: ImportArchiveOptions = {}): { ok: boolean; importedEvents: number; suppressedTombstones: number; mirrorPresent: boolean } {
  const verified = verifyArchive(archiveDir);
  if (!verified.ok) throw new MemoryError('ARCHIVE_INVALID', `Archive verification failed: ${verified.errors.join('; ')}`, 400);

  const requireTombstones = opts.requireTombstoneLog ?? true;
  const externalTombstones = opts.tombstoneLogPath !== undefined ? readStrictTombstoneLog(opts.tombstoneLogPath) : null;
  if (requireTombstones && externalTombstones === null && !opts.breakGlass) {
    throw new MemoryError('TOMBSTONE_LOG_REQUIRED', 'Restore blocked: latest tombstone log (--tombstones) or explicit break-glass confirmation required', 409);
  }

  const resolved = path.resolve(archiveDir);
  const tombstones = [...readJsonl<Record<string, unknown>>(path.join(resolved, 'tombstones.jsonl')), ...(externalTombstones ?? [])];
  if (opts.tombstoneCheckpointPath && !opts.breakGlass) {
    verifyTombstoneFreshness(tombstones, readStrictTombstoneCheckpoint(opts.tombstoneCheckpointPath));
  }

  const store = new MemoryCoreStore(targetDataDir);
  try {
    const tombSet = new Set(tombstones.map((t) => `${t.owner_id}|${t.key_hash}`));
    const deletedEventIds = new Set<string>();
    let suppressedTombstones = 0;
    let importedEvents = 0;

    store.tx(() => {
      if (opts.breakGlass) {
        store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
          .run('*', 'break_glass_restore', JSON.stringify(opts.breakGlass), new Date().toISOString());
      }
      for (const row of readJsonl<{ table: string; data: Record<string, unknown> }>(path.join(resolved, 'identities.jsonl'))) {
        const d = row.data;
        if (row.table === 'owners') {
          store.db.prepare('INSERT OR IGNORE INTO owners VALUES (?, ?)').run(String(d.owner_id), String(d.created_at));
          store.db.prepare('INSERT OR IGNORE INTO owner_seq VALUES (?, 0)').run(String(d.owner_id));
          store.db.prepare('INSERT OR IGNORE INTO engine_state VALUES (?, 0, 0, ?, ?)').run(String(d.owner_id), 'ok', String(d.created_at));
        } else if (row.table === 'sources') {
          store.db.prepare('INSERT OR IGNORE INTO sources VALUES (?, ?, ?, ?)').run(String(d.source_id), String(d.owner_id), d.label as string | null, String(d.created_at));
        } else if (row.table === 'works') {
          store.db.prepare('INSERT OR IGNORE INTO works VALUES (?, ?, ?, ?, ?)').run(String(d.work_id), String(d.owner_id), String(d.alias), d.title as string | null, String(d.created_at));
        }
      }
      for (const t of tombstones) {
        store.db.prepare('INSERT OR REPLACE INTO tombstones VALUES (?, ?, ?, ?, ?, ?)').run(String(t.owner_id), String(t.key_hash), String(t.target_kind), String(t.target_id), (t.operation_id ?? null) as string | null, String(t.recorded_at ?? new Date().toISOString()));
      }
      for (const art of readJsonl<Record<string, unknown>>(path.join(resolved, 'artifacts.jsonl'))) {
        const digest = String(art.digest);
        const deleted = Boolean(art.deleted_at) || tombSet.has(`${art.owner_id}|${sha256Hex(`${art.owner_id}|artifact|${digest}`)}`);
        store.db.prepare('INSERT OR REPLACE INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(art.artifact_id), String(art.owner_id), digest, Number(art.bytes), String(art.media_type), String(art.filename), String(art.category), deleted ? 'deleted' : String(art.status), String(art.recorded_at), deleted ? String(art.deleted_at ?? new Date().toISOString()) : null);
        if (!deleted) {
          const srcBlob = path.join(resolved, 'blobs', digest.slice(0, 2), digest);
          if (fs.existsSync(srcBlob)) store.blobs.putBuffer(digest, fs.readFileSync(srcBlob));
        } else suppressedTombstones += 1;
      }
      for (const ev of readJsonl<Record<string, unknown>>(path.join(resolved, 'events.jsonl'))) {
        const deleted = Boolean(ev.deleted_at) || tombSet.has(`${ev.owner_id}|${sha256Hex(`${ev.owner_id}|${ev.source_id}|${ev.source_event_id}`)}`);
        if (deleted) { suppressedTombstones += 1; deletedEventIds.add(String(ev.event_id)); }
        const body = deleted ? null : (ev.body as string | null);
        const isDir = !deleted && body ? (typeof ev.is_directive === 'number' ? ev.is_directive : (isDirectiveEvent(String(ev.kind), body) ? 1 : 0)) : 0;
        store.db.prepare('INSERT OR REPLACE INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(ev.event_id), String(ev.owner_id), String(ev.source_id), String(ev.source_event_id), String(ev.kind), String(ev.actor), body, String(ev.content_hash), String(ev.occurred_at), ev.occurred_tz as string | null, String(ev.recorded_at), Number(ev.seq), deleted ? String(ev.deleted_at ?? new Date().toISOString()) : null, deleted ? null : (ev.metadata_json as string | null), isDir);
        store.db.prepare('INSERT OR REPLACE INTO event_context VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(ev.event_id), String(ev.owner_id), ev.conversation_id as string | null, ev.turn_id as string | null, ev.origin_scope as string | null, ev.origin_message_id as string | null, ev.work_id as string | null, ev.task_id as string | null, ev.parent_task_id as string | null, ev.mission_id as string | null, ev.node_id as string | null, ev.attempt as number | null);
        if (!deleted) importedEvents += 1;
      }
      for (const m of readJsonl<Record<string, unknown>>(path.join(resolved, 'memories.jsonl'))) {
        const blocked = tombSet.has(`${m.owner_id}|${sha256Hex(`${m.owner_id}|memory|${m.memory_id}`)}`) || tombSet.has(`${m.owner_id}|${sha256Hex(`${m.owner_id}|memory|${m.memory_id}|r${Number(m.revision)}`)}`);
        if (blocked) suppressedTombstones += 1;
        store.db.prepare('INSERT OR REPLACE INTO memories (memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at, seq, source_event_ids_json, artifact_ids_json, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(m.memory_id), Number(m.revision), String(m.owner_id), String(m.kind), String(m.subject_key), String(m.subject), blocked ? '[deleted]' : String(m.value), String(m.applies_to), String(m.basis), blocked ? 'withdrawn' : String(m.status), String(m.generator_version), String(m.valid_from), m.valid_to as string | null, String(m.recorded_at), Number(m.seq), String(m.source_event_ids_json), String(m.artifact_ids_json), blocked ? null : ((m.metadata_json ?? null) as string | null));
      }
      for (const cst of readJsonl<Record<string, unknown>>(path.join(resolved, 'constraints.jsonl'))) {
        const blocked = deletedEventIds.has(String(cst.source_event_id));
        const polarity = cst.polarity === 'allow' ? 'allow' : 'forbid';
        store.db.prepare('INSERT OR REPLACE INTO constraints (constraint_id, owner_id, source_event_id, origin_work_id, applies_to, action_key, action_category, polarity, enforcement, excluded_scopes_json, summary, status, version, seq, occurred_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(
            String(cst.constraint_id), String(cst.owner_id), String(cst.source_event_id),
            cst.origin_work_id as string | null, String(cst.applies_to), String(cst.action_key),
            String(cst.action_category ?? 'general'), polarity,
            String(cst.enforcement ?? (polarity === 'allow' ? 'allow' : 'forbid')),
            String(cst.excluded_scopes_json ?? '[]'),
            blocked ? '[deleted]' : String(cst.summary), blocked ? 'withdrawn' : String(cst.status),
            Number(cst.version), Number(cst.seq), String(cst.occurred_at), String(cst.recorded_at)
          );
      }
      for (const r of readJsonl<Record<string, unknown>>(path.join(resolved, 'relations.jsonl'))) {
        store.db.prepare('INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(String(r.owner_id), String(r.from_kind), String(r.from_id), String(r.type), String(r.to_kind), String(r.to_id), String(r.created_at));
      }
      for (const g of readJsonl<Record<string, unknown>>(path.join(resolved, 'gaps.jsonl'))) {
        if (String(g.status) !== 'pending') continue;
        if (String(g.from_kind) === 'event' && deletedEventIds.has(String(g.from_id))) continue;
        store.db.prepare('INSERT INTO pending_relations (owner_id, from_kind, from_id, type, target_source_id, target_source_event_id, created_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(g.owner_id), String(g.from_kind), String(g.from_id), String(g.type), String(g.target_source_id), String(g.target_source_event_id), String(g.created_at), String(g.expires_at), 'pending');
      }
      for (const c of readJsonl<Record<string, unknown>>(path.join(resolved, 'changes.jsonl'))) {
        store.db.prepare('INSERT OR REPLACE INTO changes VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(c.owner_id), Number(c.seq), String(c.target_kind), String(c.target_id), c.revision as number | null, String(c.operation), c.tombstone_key_hash as string | null, String(c.recorded_at));
        store.db.prepare('UPDATE owner_seq SET last_seq = MAX(last_seq, ?) WHERE owner_id = ?').run(Number(c.seq), String(c.owner_id));
      }
    });
    store.rebuildFts();
    return { ok: true, importedEvents, suppressedTombstones, mirrorPresent: verified.mirrorPresent };
  } finally { store.close(); }
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import {
  ARTIFACT_KNOWN_FIELDS, assertSchemaFileVersion, CANONICAL_FORMAT_VERSION,
  type CanonicalArchiveManifest, type CanonicalImportResult, type CanonicalVerifyResult,
  encodeCanonicalRow, encodeIdentityExportRow, EVENT_KNOWN_FIELDS, extractExtensionsWithUnknowns,
  MEMORY_KNOWN_FIELDS, normalizeArchiveSensitivity, parseArchiveMajorVersion, validateRowExtensions,
} from './archive-codec.js';
import {
  archiveFileEntry as fileEntry, assertNoForgetLeaks, collectEventArtifactIds,
  exportTombstoneCheckpoint, importIdentityRow, listRelativeFiles, publishStagedArchive,
  readJsonl, readStrictTombstoneCheckpoint, readStrictTombstoneLog,
  validateArchiveJsonlExtensions, verifyTombstoneFreshness, writeJsonl,
} from './archive-helpers.js';
import { bumpDatasetEpoch, getDatasetInfo } from './dataset-lineage.js';
import { isDirectiveEvent } from './directives.js';
import { SCHEMA_VERSION } from './schema.js';
import { MemoryCoreStore } from './store.js';
import { sha256Hex } from './tokenizer.js';
import { type ArchiveFileEntry, MemoryError } from './types.js';

export { exportTombstoneCheckpoint };

export async function exportArchive(store: MemoryCoreStore, outDir: string): Promise<CanonicalArchiveManifest> {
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
      const dsInfo = getDatasetInfo(snap);
      const snapshotSeq = Number((snap.prepare('SELECT COALESCE(MAX(last_seq), 0) AS s FROM owner_seq').get() as { s: number }).s);
      const owners = snap.prepare('SELECT * FROM owners ORDER BY owner_id').all() as Array<Record<string, unknown>>;
      const sources = snap.prepare('SELECT * FROM sources ORDER BY source_id').all() as Array<Record<string, unknown>>;
      const works = snap.prepare('SELECT * FROM works ORDER BY work_id').all() as Array<Record<string, unknown>>;
      const identityRows = snap.prepare('SELECT * FROM identities ORDER BY owner_id, identity_id').all() as Array<Record<string, unknown>>;
      const events = snap.prepare('SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id ORDER BY e.seq ASC').all() as Array<Record<string, unknown>>;
      const memories = snap.prepare('SELECT * FROM memories ORDER BY memory_id, revision').all() as Array<Record<string, unknown>>;
      const constraints = snap.prepare('SELECT * FROM constraints ORDER BY seq ASC, constraint_id ASC').all() as Array<Record<string, unknown>>;
      const relations = snap.prepare('SELECT owner_id, from_kind, from_id, type, to_kind, to_id, created_at FROM relations ORDER BY id ASC').all() as Array<Record<string, unknown>>;
      const changes = snap.prepare('SELECT * FROM changes ORDER BY owner_id, seq ASC').all() as Array<Record<string, unknown>>;
      const tombstones = snap.prepare('SELECT * FROM tombstones ORDER BY owner_id, key_hash ASC').all() as Array<Record<string, unknown>>;
      const artifacts = snap.prepare('SELECT * FROM artifacts ORDER BY artifact_id ASC').all() as Array<Record<string, unknown>>;
      const gaps = snap.prepare(`SELECT * FROM pending_relations WHERE status != 'resolved' ORDER BY id ASC`).all() as Array<Record<string, unknown>>;

      assertNoForgetLeaks(events, memories, artifacts, tombstones);
      const eventArtifactIds = collectEventArtifactIds(snap);
      const identities = [
        ...owners.map((r) => ({ table: 'owners', data: r })),
        ...sources.map((r) => ({ table: 'sources', data: r })),
        ...works.map((r) => ({ table: 'works', data: r })),
        ...identityRows.map((r) => encodeIdentityExportRow(r, dsInfo)),
      ];
      writeJsonl(path.join(stageDir, 'identities.jsonl'), identities);
      writeJsonl(path.join(stageDir, 'events.jsonl'), events.map((ev) => encodeCanonicalRow({ ...ev, artifact_ids_json: JSON.stringify(eventArtifactIds.get(String(ev.event_id)) ?? []) }, dsInfo)));
      writeJsonl(path.join(stageDir, 'memories.jsonl'), memories.map((m) => encodeCanonicalRow(m, dsInfo)));
      writeJsonl(path.join(stageDir, 'constraints.jsonl'), constraints);
      writeJsonl(path.join(stageDir, 'relations.jsonl'), relations);
      writeJsonl(path.join(stageDir, 'changes.jsonl'), changes.map((c) => encodeCanonicalRow(c, dsInfo)));
      writeJsonl(path.join(stageDir, 'tombstones.jsonl'), tombstones);
      writeJsonl(path.join(stageDir, 'artifacts.jsonl'), artifacts.map((a) => encodeCanonicalRow(a, dsInfo)));
      writeJsonl(path.join(stageDir, 'gaps.jsonl'), gaps);
      fs.writeFileSync(
        path.join(stageDir, 'schema', 'schema-v1.json'),
        JSON.stringify({ schemaVersion: SCHEMA_VERSION, specVersion: CANONICAL_FORMAT_VERSION, canonicalSource: 'jsonl', dataset_id: dsInfo.datasetId, epoch: dsInfo.epoch, timeZone: 'UTC', snapshotSeq }, null, 2) + '\n',
        'utf8'
      );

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

      const manifest: CanonicalArchiveManifest = {
        formatVersion: CANONICAL_FORMAT_VERSION, canonicalSource: 'jsonl',
        dataset_id: dsInfo.datasetId, epoch: dsInfo.epoch, snapshotSeq, createdAt: new Date().toISOString(),
        counts: { owners: owners.length, sources: sources.length, works: works.length, identities: identityRows.length, events: events.length, memories: memories.length, constraints: constraints.length, relations: relations.length, changes: changes.length, tombstones: tombstones.length, artifacts: artifacts.length, gaps: gaps.length },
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

export function verifyArchive(archiveDir: string): CanonicalVerifyResult {
  const resolved = path.resolve(archiveDir);
  const manifestPath = path.join(resolved, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, snapshotSeq: 0, mirrorPresent: false, warnings: [], errors: ['Missing manifest.json'], counts: {} };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as CanonicalArchiveManifest;
  parseArchiveMajorVersion(manifest.formatVersion, 'manifest.formatVersion');
  assertSchemaFileVersion(path.join(resolved, 'schema', 'schema-v1.json'));
  validateRowExtensions(manifest as unknown as Record<string, unknown>, 'manifest.json');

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
  const base = { formatVersion: manifest.formatVersion, dataset_id: manifest.dataset_id, epoch: manifest.epoch, snapshotSeq: manifest.snapshotSeq, counts: manifest.counts };
  if (errors.length > 0) return { ok: false, ...base, mirrorPresent: false, warnings, errors };

  validateArchiveJsonlExtensions(resolved);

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
  return { ok: errors.length === 0, ...base, mirrorPresent, warnings, errors };
}

export interface ImportArchiveOptions {
  requireTombstoneLog?: boolean; tombstoneLogPath?: string;
  tombstoneCheckpointPath?: string; breakGlass?: { by: string; reason: string };
}

export function importArchive(archiveDir: string, targetDataDir: string, opts: ImportArchiveOptions = {}): CanonicalImportResult {
  const verified = verifyArchive(archiveDir);
  if (!verified.ok) throw new MemoryError('ARCHIVE_INVALID', `Archive verification failed: ${verified.errors.join('; ')}`, 400);

  const requireTombstones = opts.requireTombstoneLog ?? true;
  const externalTombstones = opts.tombstoneLogPath !== undefined ? readStrictTombstoneLog(opts.tombstoneLogPath) : null;
  if (requireTombstones && externalTombstones === null && !opts.breakGlass) {
    throw new MemoryError('TOMBSTONE_LOG_REQUIRED', 'Restore blocked: latest tombstone log (--tombstones) or explicit break-glass confirmation required', 409);
  }

  const resolved = path.resolve(archiveDir);
  const manifest = JSON.parse(fs.readFileSync(path.join(resolved, 'manifest.json'), 'utf8')) as CanonicalArchiveManifest;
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
    const importedEpoch = typeof manifest.epoch === 'number' && Number.isSafeInteger(manifest.epoch) && manifest.epoch >= 1 ? manifest.epoch : 1;

    const lineage = store.tx(() => {
      const nowIso = new Date().toISOString();
      if (opts.breakGlass) {
        store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
          .run('*', 'break_glass_restore', JSON.stringify(opts.breakGlass), nowIso);
      }
      const idRows = readJsonl<Record<string, unknown>>(path.join(resolved, 'identities.jsonl'));
      idRows.forEach((row, idx) => importIdentityRow(store, row, idx));
      for (const t of tombstones) {
        store.db.prepare('INSERT OR REPLACE INTO tombstones (owner_id, key_hash, target_kind, target_id, operation_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(String(t.owner_id), String(t.key_hash), String(t.target_kind), String(t.target_id), (t.operation_id ?? null) as string | null, String(t.recorded_at ?? nowIso));
      }
      for (const [idx, art] of readJsonl<Record<string, unknown>>(path.join(resolved, 'artifacts.jsonl')).entries()) {
        const digest = String(art.digest);
        const deleted = Boolean(art.deleted_at) || tombSet.has(`${art.owner_id}|${sha256Hex(`${art.owner_id}|artifact|${digest}`)}`);
        const ext = extractExtensionsWithUnknowns(art, ARTIFACT_KNOWN_FIELDS, `artifacts.jsonl:${idx + 1}`);
        store.db.prepare('INSERT OR REPLACE INTO artifacts (artifact_id, owner_id, digest, bytes, media_type, filename, category, status, recorded_at, deleted_at, sensitivity, extensions_json, critical_extensions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(art.artifact_id), String(art.owner_id), digest, Number(art.bytes), String(art.media_type), String(art.filename), String(art.category), deleted ? 'deleted' : String(art.status), String(art.recorded_at), deleted ? String(art.deleted_at ?? nowIso) : null, normalizeArchiveSensitivity(art.sensitivity), deleted ? null : ext.extensionsJson, deleted ? null : ext.criticalExtensionsJson);
        if (!deleted) {
          const srcBlob = path.join(resolved, 'blobs', digest.slice(0, 2), digest);
          if (fs.existsSync(srcBlob)) store.blobs.putBuffer(digest, fs.readFileSync(srcBlob));
        } else suppressedTombstones += 1;
      }
      for (const [idx, ev] of readJsonl<Record<string, unknown>>(path.join(resolved, 'events.jsonl')).entries()) {
        const deleted = Boolean(ev.deleted_at) || tombSet.has(`${ev.owner_id}|${sha256Hex(`${ev.owner_id}|${ev.source_id}|${ev.source_event_id}`)}`);
        if (deleted) { suppressedTombstones += 1; deletedEventIds.add(String(ev.event_id)); }
        const ext = extractExtensionsWithUnknowns(ev, EVENT_KNOWN_FIELDS, `events.jsonl:${idx + 1}`);
        const body = deleted ? null : (ev.body as string | null);
        const isDir = !deleted && body ? (typeof ev.is_directive === 'number' ? ev.is_directive : (isDirectiveEvent(String(ev.kind), body) ? 1 : 0)) : 0;
        store.db.prepare('INSERT OR REPLACE INTO events (event_id, owner_id, source_id, source_event_id, kind, actor, body, content_hash, occurred_at, occurred_tz, recorded_at, seq, deleted_at, metadata_json, is_directive, sensitivity, extensions_json, critical_extensions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(ev.event_id), String(ev.owner_id), String(ev.source_id), String(ev.source_event_id), String(ev.kind), String(ev.actor), body, String(ev.content_hash), String(ev.occurred_at), (ev.occurred_tz ?? null) as string | null, String(ev.recorded_at), Number(ev.seq), deleted ? String(ev.deleted_at ?? nowIso) : null, deleted ? null : ((ev.metadata_json ?? null) as string | null), isDir, normalizeArchiveSensitivity(ev.sensitivity), deleted ? null : ext.extensionsJson, deleted ? null : ext.criticalExtensionsJson);
        store.db.prepare('INSERT OR REPLACE INTO event_context (event_id, owner_id, conversation_id, turn_id, origin_scope, origin_message_id, work_id, task_id, parent_task_id, mission_id, node_id, attempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(ev.event_id), String(ev.owner_id), (ev.conversation_id ?? null) as string | null, (ev.turn_id ?? null) as string | null, (ev.origin_scope ?? null) as string | null, (ev.origin_message_id ?? null) as string | null, (ev.work_id ?? null) as string | null, (ev.task_id ?? null) as string | null, (ev.parent_task_id ?? null) as string | null, (ev.mission_id ?? null) as string | null, (ev.node_id ?? null) as string | null, (ev.attempt ?? null) as number | null);
        if (!deleted) importedEvents += 1;
      }
      for (const [idx, m] of readJsonl<Record<string, unknown>>(path.join(resolved, 'memories.jsonl')).entries()) {
        const blocked = tombSet.has(`${m.owner_id}|${sha256Hex(`${m.owner_id}|memory|${m.memory_id}`)}`) || tombSet.has(`${m.owner_id}|${sha256Hex(`${m.owner_id}|memory|${m.memory_id}|r${Number(m.revision)}`)}`) || (m.status === 'withdrawn' && m.value === '[deleted]');
        if (blocked) suppressedTombstones += 1;
        const ext = extractExtensionsWithUnknowns(m, MEMORY_KNOWN_FIELDS, `memories.jsonl:${idx + 1}`);
        store.db.prepare('INSERT OR REPLACE INTO memories (memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at, recorded_to, seq, source_event_ids_json, artifact_ids_json, metadata_json, sensitivity, extensions_json, critical_extensions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(m.memory_id), Number(m.revision), String(m.owner_id), String(m.kind), String(m.subject_key), String(m.subject), blocked ? '[deleted]' : String(m.value), String(m.applies_to), String(m.basis), blocked ? 'withdrawn' : String(m.status), String(m.generator_version), String(m.valid_from), (m.valid_to ?? null) as string | null, String(m.recorded_at), (m.recorded_to ?? null) as string | null, Number(m.seq), String(m.source_event_ids_json), String(m.artifact_ids_json), blocked ? null : ((m.metadata_json ?? null) as string | null), normalizeArchiveSensitivity(m.sensitivity), blocked ? null : ext.extensionsJson, blocked ? null : ext.criticalExtensionsJson);
      }
      for (const cst of readJsonl<Record<string, unknown>>(path.join(resolved, 'constraints.jsonl'))) {
        const blocked = deletedEventIds.has(String(cst.source_event_id));
        const polarity = cst.polarity === 'allow' ? 'allow' : 'forbid';
        store.db.prepare('INSERT OR REPLACE INTO constraints (constraint_id, owner_id, source_event_id, origin_work_id, applies_to, action_key, action_category, polarity, enforcement, excluded_scopes_json, summary, status, version, seq, occurred_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(cst.constraint_id), String(cst.owner_id), String(cst.source_event_id), (cst.origin_work_id ?? null) as string | null, String(cst.applies_to), String(cst.action_key), String(cst.action_category ?? 'general'), polarity, String(cst.enforcement ?? (polarity === 'allow' ? 'allow' : 'forbid')), String(cst.excluded_scopes_json ?? '[]'), blocked ? '[deleted]' : String(cst.summary), blocked ? 'withdrawn' : String(cst.status), Number(cst.version), Number(cst.seq), String(cst.occurred_at), String(cst.recorded_at));
      }
      for (const r of readJsonl<Record<string, unknown>>(path.join(resolved, 'relations.jsonl'))) {
        store.db.prepare('INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(String(r.owner_id), String(r.from_kind), String(r.from_id), String(r.type), String(r.to_kind), String(r.to_id), String(r.created_at));
      }
      for (const g of readJsonl<Record<string, unknown>>(path.join(resolved, 'gaps.jsonl'))) {
        if (String(g.status) !== 'pending' || (String(g.from_kind) === 'event' && deletedEventIds.has(String(g.from_id)))) continue;
        store.db.prepare('INSERT INTO pending_relations (owner_id, from_kind, from_id, type, target_source_id, target_source_event_id, created_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(g.owner_id), String(g.from_kind), String(g.from_id), String(g.type), String(g.target_source_id), String(g.target_source_event_id), String(g.created_at), String(g.expires_at), 'pending');
      }
      for (const c of readJsonl<Record<string, unknown>>(path.join(resolved, 'changes.jsonl'))) {
        store.db.prepare('INSERT OR REPLACE INTO changes (owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(String(c.owner_id), Number(c.seq), String(c.target_kind), String(c.target_id), (c.revision ?? null) as number | null, String(c.operation), (c.tombstone_key_hash ?? null) as string | null, String(c.recorded_at));
        store.db.prepare('UPDATE owner_seq SET last_seq = MAX(last_seq, ?) WHERE owner_id = ?').run(Number(c.seq), String(c.owner_id));
      }
      const curInfo = getDatasetInfo(store.db);
      const baseEpoch = Math.max(curInfo.epoch, importedEpoch, 1);
      const targetDsId = typeof manifest.dataset_id === 'string' && manifest.dataset_id.trim() ? manifest.dataset_id.trim() : curInfo.datasetId;
      if (curInfo.epoch < baseEpoch) store.db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('epoch', String(baseEpoch));
      const nextInfo = bumpDatasetEpoch(store.db, 'restore_fork', targetDsId);
      store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
        .run('*', 'restore_fork', JSON.stringify({ dataset_id: nextInfo.datasetId, importedEpoch, previousEpoch: curInfo.epoch, epoch: nextInfo.epoch, archiveDir: resolved }), nowIso);
      return nextInfo;
    });
    store.rebuildFts();
    return { ok: true, importedEvents, suppressedTombstones, mirrorPresent: verified.mirrorPresent, dataset_id: lineage.datasetId, epoch: lineage.epoch };
  } finally { store.close(); }
}
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MemoryQueryEngine } from '../dist/query.js';
import { createMemoryHttpServer } from '../dist/server.js';
import { MemoryCoreStore } from '../dist/store.js';
import { sha256Hex } from '../dist/tokenizer.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function putBlob(store, content) {
  const buf = Buffer.from(content, 'utf8');
  const digest = sha256Hex(buf);
  return store.blobs.putBuffer(digest, buf);
}

test('Martin Fowler Blue->Green retroactive bitemporal queries and event temporal gates', async () => {
  const dir = tmpDir('kith-mem-bitemp-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_bt';
  const sup = { ownerId: owner, role: 'supervisor-reader' };

  try {
    const [eBlue] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'bt:blue', kind: 'user_message', actor: 'user',
      body: 'Wall color observation is blue paint', occurredAt: '2026-01-10T00:00:00.000Z',
    }]);
    const m1 = store.createMemory(owner, {
      memoryId: 'mem_wall_color', kind: 'fact', subjectKey: 'wall:color',
      subject: 'Wall color', value: 'blue paint', appliesTo: 'global',
      basis: 'user_explicit', generatorVersion: 'v1',
      validFrom: '2026-01-01T00:00:00.000Z', sourceEventIds: [eBlue.eventId],
    });
    assert.equal(m1.recordedTo, null);

    await sleep(15);
    const tBeforeCorrection = new Date().toISOString();
    await sleep(15);

    // 1. Before correction -> blue
    const q1 = query.recall({ query: 'Wall color', asOf: '2026-01-15T00:00:00.000Z', knownAt: tBeforeCorrection }, sup);
    assert.ok(q1.items.some((i) => i.targetKind === 'memory' && i.id === 'mem_wall_color' && i.revision === 1 && i.text.includes('blue')));

    const [eGreen] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'bt:green', kind: 'user_message', actor: 'user',
      body: 'Correction: Wall color was actually green paint all along', occurredAt: '2026-02-01T00:00:00.000Z',
    }]);
    const m2 = store.correctMemory(owner, {
      memoryId: 'mem_wall_color', expectedRevision: 1, value: 'green paint',
      basis: 'user_explicit', effectiveFrom: '2026-01-01T00:00:00.000Z', retroactive: true,
      sourceEventIds: [eGreen.eventId],
    });
    assert.equal(m2.revision, 2);
    assert.equal(m2.validFrom, '2026-01-01T00:00:00.000Z');
    assert.equal(m2.recordedTo, null);

    const rev1 = store.getMemoryById(owner, 'mem_wall_color', 1);
    assert.equal(rev1.status, 'superseded');
    assert.equal(rev1.validTo, null);
    assert.equal(rev1.recordedTo, m2.recordedAt);

    // 2. After correction, knowing what we knew before -> blue WITHOUT green event (even if sidecar suggests it)
    const q2 = query.recall(
      { query: 'Wall color', asOf: '2026-01-15T00:00:00.000Z', knownAt: tBeforeCorrection },
      sup,
      [
        { targetKind: 'memory', targetId: 'mem_wall_color', revision: 2, score: 0.99 },
        { targetKind: 'event', targetId: eGreen.eventId, score: 0.99 },
      ]
    );
    assert.ok(q2.items.some((i) => i.targetKind === 'memory' && i.revision === 1 && i.text.includes('blue')));
    assert.ok(q2.items.every((i) => !(i.targetKind === 'memory' && i.revision === 2)));
    assert.ok(q2.items.every((i) => !(i.targetKind === 'event' && i.id === eGreen.eventId)));
    assert.ok(q2.recentUnextractedEvents.every((i) => i.id !== eGreen.eventId));

    // 3. Current knowledge of the past -> green only
    const q3 = query.recall({ query: 'Wall color', asOf: '2026-01-15T00:00:00.000Z' }, sup);
    assert.ok(q3.items.some((i) => i.targetKind === 'memory' && i.revision === 2 && i.text.includes('green')));
    assert.ok(q3.items.every((i) => !(i.targetKind === 'memory' && i.revision === 1)));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Non-retroactive SQLite->Postgres evolution and knownAt-only revision deduplication', async () => {
  const dir = tmpDir('kith-mem-nonretro-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_nr';
  const sup = { ownerId: owner, role: 'supervisor-reader' };

  try {
    const [e1] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'db:1', kind: 'user_message', actor: 'user',
      body: 'Database backend uses SQLite', occurredAt: '2026-01-01T00:00:00.000Z',
    }]);
    store.createMemory(owner, {
      memoryId: 'mem_db', kind: 'fact', subjectKey: 'infra:db',
      subject: 'Database backend', value: 'SQLite', appliesTo: 'global',
      basis: 'user_explicit', generatorVersion: 'v1',
      validFrom: '2026-01-01T00:00:00.000Z', sourceEventIds: [e1.eventId],
    });
    await sleep(15);
    const tKnownRev1 = new Date().toISOString();
    await sleep(15);

    const [e2] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'db:2', kind: 'user_message', actor: 'user',
      body: 'Database backend migrated to Postgres', occurredAt: '2026-06-01T00:00:00.000Z',
    }]);
    const rev2 = store.correctMemory(owner, {
      memoryId: 'mem_db', expectedRevision: 1, value: 'Postgres',
      basis: 'user_explicit', effectiveFrom: '2026-06-01T00:00:00.000Z', retroactive: false,
      sourceEventIds: [e2.eventId],
    });
    const rev1 = store.getMemoryById(owner, 'mem_db', 1);
    assert.equal(rev1.status, 'superseded');
    assert.equal(rev1.validTo, '2026-06-01T00:00:00.000Z');
    assert.equal(rev1.recordedTo, null);

    // asOf before switch -> SQLite; after switch -> Postgres
    const beforeSwitch = query.recall({ query: 'Database backend', asOf: '2026-03-01T00:00:00.000Z' }, sup);
    assert.ok(beforeSwitch.items.some((i) => i.id === 'mem_db' && i.revision === 1 && i.text.includes('SQLite')));
    assert.ok(beforeSwitch.items.every((i) => i.revision !== 2));

    const afterSwitch = query.recall({ query: 'Database backend', asOf: '2026-07-01T00:00:00.000Z' }, sup);
    assert.ok(afterSwitch.items.some((i) => i.id === 'mem_db' && i.revision === 2 && i.text.includes('Postgres')));
    assert.ok(afterSwitch.items.every((i) => i.revision !== 1));

    // knownAt-only (no asOf) at tKnownRev1 returns superseded rev 1!
    const knownRev1 = query.recall({ query: 'Database backend', knownAt: tKnownRev1 }, sup);
    const rev1Hits = knownRev1.items.filter((i) => i.targetKind === 'memory' && i.id === 'mem_db');
    assert.equal(rev1Hits.length, 1);
    assert.equal(rev1Hits[0].revision, 1);

    // knownAt-only after rev2 deduplicates to highest revision (rev 2) only!
    await sleep(10);
    const knownNow = query.recall({ query: 'Database backend', knownAt: new Date().toISOString() }, sup);
    const nowHits = knownNow.items.filter((i) => i.targetKind === 'memory' && i.id === 'mem_db');
    assert.equal(nowHits.length, 1);
    assert.equal(nowHits[0].revision, rev2.revision);

    // withdrawMemory clears extensions/metadata and sets recorded_to
    store.db.prepare('UPDATE memories SET metadata_json = ?, extensions_json = ? WHERE owner_id = ? AND memory_id = ? AND revision = ?')
      .run('{"k":1}', '{"ext":true}', owner, 'mem_db', rev2.revision);
    const withdrawn = store.withdrawMemory(owner, 'mem_db', rev2.revision, 'obsolete');
    assert.equal(withdrawn.status, 'withdrawn');
    assert.ok(withdrawn.recordedTo);
    assert.equal(withdrawn.metadata, null);
    assert.equal(withdrawn.extensions, null);
    assert.equal(withdrawn.criticalExtensions, null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Identity registry: upsert, immutable merge redirect, cycle guard, split, and HTTP routes', async () => {
  const dir = tmpDir('kith-mem-ident-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_id';
  const tokens = new Map([
    ['tok_sync', { ownerId: owner, role: 'sync-writer', sourceId: 's1' }],
    ['tok_sup', { ownerId: owner, role: 'supervisor-reader' }],
    ['tok_disc', { ownerId: owner, role: 'work-scoped-reader', restrictedNoPrivate: true }],
    ['tok_admin', { ownerId: owner, role: 'admin' }],
  ]);
  const srv = createMemoryHttpServer({ store, query, tokens });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    const [ev] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'id:e1', kind: 'user_message', actor: 'id_alice_old',
      body: 'Alice old account sent note', occurredAt: '2026-01-01T00:00:00.000Z',
    }]);
    const a = store.upsertIdentity(owner, {
      identityId: 'id_alice_old', kind: 'person', canonicalName: 'Alice (Old)',
      aliases: ['alice-old', 'a.smith'], externalRefs: [{ system: 'github', id: 'alice1' }],
      extensions: { team: 'core' },
    });
    const b = store.upsertIdentity(owner, {
      identityId: 'id_alice', kind: 'person', canonicalName: 'Alice Smith',
      aliases: ['alice'],
    });
    assert.equal(a.status, 'active');
    assert.deepEqual(a.extensions, { team: 'core' });

    // Merge via HTTP (writer allowed, reader forbidden)
    const forbidMerge = await fetch(`${base}/v1/identities/merge`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_sup', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: a.identityId, targetId: b.identityId }),
    });
    assert.equal(forbidMerge.status, 403);

    const mergeRes = await fetch(`${base}/v1/identities/merge`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_sync', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: a.identityId, targetId: b.identityId }),
    });
    assert.equal(mergeRes.status, 200);
    const merged = await mergeRes.json();
    assert.equal(merged.source.status, 'merged');
    assert.equal(merged.source.mergedIntoId, 'id_alice');
    assert.equal(store.resolveCanonicalIdentityId(owner, 'id_alice_old'), 'id_alice');

    // Cycle rejected
    assert.throws(() => store.mergeIdentity(owner, 'id_alice', 'id_alice_old'), (err) => err.code === 'IDENTITY_CYCLE');
    assert.throws(() => store.mergeIdentity(owner, 'id_alice', 'id_alice'), (err) => err.code === 'IDENTITY_CYCLE');

    // Historical event actor is untouched & identity_merged change recorded
    const rawEv = store.getEventById(owner, ev.eventId);
    assert.equal(rawEv.actor, 'id_alice_old');
    const changes = store.listChanges(owner, 0, 50);
    assert.ok(changes.some((c) => c.targetKind === 'identity' && c.targetId === 'id_alice_old' && c.operation === 'identity_merged'));

    // Split creates new identity with split_from relation
    const split = store.splitIdentity(owner, 'id_alice', {
      identityId: 'id_alice_bot', kind: 'account', canonicalName: 'Alice Bot',
    });
    const rel = store.db.prepare(
      `SELECT type FROM relations WHERE owner_id = ? AND from_kind = 'identity' AND from_id = ? AND to_kind = 'identity' AND to_id = ?`
    ).get(owner, split.created.identityId, 'id_alice');
    assert.equal(rel?.type, 'split_from');

    // GET /v1/identities role checks + POST /v1/identities
    const postId = await fetch(`${base}/v1/identities`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_sync', 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityId: 'id_proj', kind: 'project', canonicalName: 'Kith' }),
    });
    assert.equal(postId.status, 200);
    assert.equal((await fetch(`${base}/v1/identities`, { headers: { Authorization: 'Bearer tok_sync' } })).status, 403);
    assert.equal((await fetch(`${base}/v1/identities`, { headers: { Authorization: 'Bearer tok_disc' } })).status, 403);
    const listRes = await fetch(`${base}/v1/identities?kind=project`, { headers: { Authorization: 'Bearer tok_sup' } });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.identities.length, 1);
    assert.equal(listBody.identities[0].identityId, 'id_proj');

    // GET /v1/health exposes datasetId and epoch
    const health = await (await fetch(`${base}/v1/health`, { headers: { Authorization: 'Bearer tok_sup' } })).json();
    assert.equal(typeof health.datasetId, 'string');
    assert.ok(health.datasetId.length > 0);
    assert.equal(health.epoch, 1);
  } finally {
    srv.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Attachment CDC, sensitivity defaults, extensions/criticalExtensions, oblivion, and dataset lineage', () => {
  const dir = tmpDir('kith-mem-cdc-');
  let store = new MemoryCoreStore(dir);
  const owner = 'owner_cdc';

  try {
    // Dataset lineage init + persistence + bump
    const info1 = store.getDatasetInfo();
    assert.ok(info1.datasetId.length > 0);
    assert.equal(info1.epoch, 1);
    store.close();
    store = new MemoryCoreStore(dir);
    assert.deepEqual(store.getDatasetInfo(), info1);
    const bumped = store.bumpDatasetEpoch('rebuild', 'ds_custom');
    assert.equal(bumped.datasetId, 'ds_custom');
    assert.equal(bumped.epoch, 2);

    // Sensitivity defaults & extensions round-trip
    const blob = putBlob(store, 'hello artifact');
    const art = store.registerArtifact(owner, {
      digest: blob.digest, bytes: blob.bytes, mediaType: 'text/plain',
      filename: 'note.txt', category: 'user_attachment',
      extensions: { origin: 'upload', tags: ['a', 'b'] },
    });
    assert.equal(art.sensitivity, 'private');
    assert.deepEqual(art.extensions, { origin: 'upload', tags: ['a', 'b'] });

    const [eWork, ePriv] = store.appendEvents(owner, 'kith', [
      {
        sourceEventId: 's:work', kind: 'user_message', actor: 'user',
        body: 'Work event with ext', occurredAt: '2026-01-01T00:00:00.000Z',
        context: { workId: 'work_alpha' }, metadata: { quote: 'secret' },
        extensions: { vendor: 'x', version: 2 },
      },
      {
        sourceEventId: 's:priv', kind: 'user_message', actor: 'user',
        body: 'Private event', occurredAt: '2026-01-01T00:01:00.000Z',
        context: { workId: 'main' },
      },
    ]);
    assert.equal(store.getEventById(owner, eWork.eventId).sensitivity, 'work');
    assert.deepEqual(store.getEventById(owner, eWork.eventId).extensions, { vendor: 'x', version: 2 });
    assert.equal(store.getEventById(owner, ePriv.eventId).sensitivity, 'private');

    // Attaching artifact to existing deduplicated event bumps seq, writes change & enqueues job
    const beforeSeq = store.currentSeq(owner);
    const [dedupAttach] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 's:work', kind: 'user_message', actor: 'user',
      body: 'Work event with ext', occurredAt: '2026-01-01T00:00:00.000Z',
      context: { workId: 'work_alpha' }, metadata: { quote: 'secret' },
      extensions: { vendor: 'x', version: 2 },
      artifactDigests: [blob.digest],
    }]);
    assert.equal(dedupAttach.status, 'deduplicated');
    assert.ok(dedupAttach.seq > beforeSeq);
    const attachChanges = store.listChanges(owner, beforeSeq, 10);
    assert.equal(attachChanges.length, 1);
    assert.equal(attachChanges[0].operation, 'event_artifacts_attached');
    assert.equal(attachChanges[0].targetId, eWork.eventId);
    const jobCount = store.db.prepare(
      `SELECT COUNT(*) AS cnt FROM jobs WHERE owner_id = ? AND target_id = ? AND action = 'index_event'`
    ).get(owner, eWork.eventId).cnt;
    assert.equal(Number(jobCount), 2);

    // Second identical dedup does NOT bump seq again
    const seqAfterAttach = store.currentSeq(owner);
    const [dedupNoop] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 's:work', kind: 'user_message', actor: 'user',
      body: 'Work event with ext', occurredAt: '2026-01-01T00:00:00.000Z',
      context: { workId: 'work_alpha' }, metadata: { quote: 'secret' },
      extensions: { vendor: 'x', version: 2 },
      artifactDigests: [blob.digest],
    }]);
    assert.equal(dedupNoop.status, 'deduplicated');
    assert.equal(store.currentSeq(owner), seqAfterAttach);

    // Memory sensitivity defaults & extensions round-trip
    const mWork = store.createMemory(owner, {
      memoryId: 'mem_work', kind: 'fact', subjectKey: 'k1', subject: 's1', value: 'v1',
      appliesTo: 'work_alpha', basis: 'user_explicit', generatorVersion: 'v1',
      validFrom: '2026-01-01T00:00:00.000Z', sourceEventIds: [eWork.eventId],
      metadata: { note: 'sensitive note' }, extensions: { custom: 'yes' },
    });
    assert.equal(mWork.sensitivity, 'work');
    assert.deepEqual(mWork.extensions, { custom: 'yes' });
    const mPriv = store.createMemory(owner, {
      memoryId: 'mem_priv', kind: 'fact', subjectKey: 'k2', subject: 's2', value: 'v2',
      appliesTo: 'global', basis: 'user_explicit', generatorVersion: 'v1',
      validFrom: '2026-01-01T00:00:00.000Z', sourceEventIds: [ePriv.eventId],
    });
    assert.equal(mPriv.sensitivity, 'private');

    // criticalExtensions fail-closed reject across all write paths
    assert.throws(() => store.appendEvents(owner, 'kith', [{
      sourceEventId: 's:crit', kind: 'user_message', actor: 'user', body: 'x',
      occurredAt: '2026-01-01T00:00:00.000Z', criticalExtensions: { futureFlag: true },
    }]), (err) => err.code === 'UNSUPPORTED_CRITICAL_EXTENSION' && err.statusCode === 400);
    assert.throws(() => store.createMemory(owner, {
      kind: 'fact', subjectKey: 'kc', subject: 'sc', value: 'vc', appliesTo: 'global',
      basis: 'user_explicit', generatorVersion: 'v1', validFrom: '2026-01-01T00:00:00.000Z',
      sourceEventIds: [ePriv.eventId], criticalExtensions: { req: 1 },
    }), (err) => err.code === 'UNSUPPORTED_CRITICAL_EXTENSION');
    assert.throws(() => store.correctMemory(owner, {
      memoryId: 'mem_priv', expectedRevision: 1, value: 'v2b', basis: 'user_explicit',
      effectiveFrom: '2026-01-02T00:00:00.000Z', sourceEventIds: [ePriv.eventId],
      criticalExtensions: { req: 1 },
    }), (err) => err.code === 'UNSUPPORTED_CRITICAL_EXTENSION');
    assert.throws(() => store.registerArtifact(owner, {
      digest: blob.digest, bytes: blob.bytes, mediaType: 'text/plain',
      filename: 'note.txt', category: 'user_attachment', criticalExtensions: { req: 1 },
    }), (err) => err.code === 'UNSUPPORTED_CRITICAL_EXTENSION');
    assert.throws(() => store.upsertIdentity(owner, {
      kind: 'person', canonicalName: 'Bob', criticalExtensions: { req: 1 },
    }), (err) => err.code === 'UNSUPPORTED_CRITICAL_EXTENSION');

    // forgetSource clears metadata_json, extensions_json, critical_extensions_json on events, memories, artifacts
    store.db.prepare(`UPDATE events SET critical_extensions_json = '{"legacy":1}' WHERE owner_id = ? AND event_id = ?`).run(owner, eWork.eventId);
    store.db.prepare(`UPDATE memories SET critical_extensions_json = '{"legacy":1}' WHERE owner_id = ? AND memory_id = ?`).run(owner, 'mem_work');
    store.db.prepare(`UPDATE artifacts SET critical_extensions_json = '{"legacy":1}' WHERE owner_id = ? AND artifact_id = ?`).run(owner, art.artifactId);

    store.forgetSource(owner, { targetKind: 'event', targetId: eWork.eventId, operationId: 'op_forget_ext' });
    const forgottenEv = store.db.prepare('SELECT metadata_json, extensions_json, critical_extensions_json FROM events WHERE event_id = ?').get(eWork.eventId);
    assert.deepEqual({ ...forgottenEv }, { metadata_json: null, extensions_json: null, critical_extensions_json: null });
    const forgottenMem = store.db.prepare('SELECT metadata_json, extensions_json, critical_extensions_json, recorded_to FROM memories WHERE memory_id = ?').get('mem_work');
    assert.equal(forgottenMem.metadata_json, null);
    assert.equal(forgottenMem.extensions_json, null);
    assert.equal(forgottenMem.critical_extensions_json, null);
    assert.ok(forgottenMem.recorded_to);
    const forgottenArt = store.db.prepare('SELECT extensions_json, critical_extensions_json FROM artifacts WHERE artifact_id = ?').get(art.artifactId);
    assert.deepEqual({ ...forgottenArt }, { extensions_json: null, critical_extensions_json: null });

    // Legacy migration backfill check
    const migDir = tmpDir('kith-mem-mig-');
    const migDb = new DatabaseSync(path.join(migDir, 'memory.db'));
    migDb.exec(`
      CREATE TABLE owners (owner_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE events (event_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, source_id TEXT NOT NULL, source_event_id TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, body TEXT, content_hash TEXT NOT NULL, occurred_at TEXT NOT NULL, occurred_tz TEXT, recorded_at TEXT NOT NULL, seq INTEGER NOT NULL, deleted_at TEXT, metadata_json TEXT);
      CREATE TABLE constraints (constraint_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, source_event_id TEXT NOT NULL, origin_work_id TEXT, applies_to TEXT NOT NULL, action_key TEXT NOT NULL, polarity TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1, seq INTEGER NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL);
      CREATE TABLE memories (memory_id TEXT NOT NULL, revision INTEGER NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, subject_key TEXT NOT NULL, subject TEXT NOT NULL, value TEXT NOT NULL, applies_to TEXT NOT NULL, basis TEXT NOT NULL, status TEXT NOT NULL, generator_version TEXT NOT NULL, valid_from TEXT NOT NULL, valid_to TEXT, recorded_at TEXT NOT NULL, seq INTEGER NOT NULL, source_event_ids_json TEXT NOT NULL, artifact_ids_json TEXT NOT NULL, PRIMARY KEY (memory_id, revision));
      CREATE TABLE artifacts (artifact_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL, media_type TEXT NOT NULL, filename TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL, recorded_at TEXT NOT NULL, deleted_at TEXT);
      INSERT INTO owners VALUES ('o1', '2026-01-01T00:00:00Z');
      INSERT INTO memories VALUES ('m1', 1, 'o1', 'fact', 'k', 's', 'blue', 'global', 'user_explicit', 'superseded', 'v1', '2026-01-01T00:00:00Z', NULL, '2026-01-01T00:00:00Z', 1, '[]', '[]');
      INSERT INTO memories VALUES ('m1', 2, 'o1', 'fact', 'k', 's', 'green', 'global', 'user_explicit', 'active', 'v1', '2026-01-01T00:00:00Z', NULL, '2026-02-01T00:00:00Z', 2, '[]', '[]');
    `);
    migDb.close();
    const migrated = new MemoryCoreStore(migDir);
    assert.equal(migrated.getMemoryById('o1', 'm1', 1).recordedTo, '2026-02-01T00:00:00Z');
    assert.equal(migrated.getMemoryById('o1', 'm1', 2).recordedTo, null);
    assert.equal(migrated.getMemoryById('o1', 'm1', 2).sensitivity, 'private');
    migrated.close();
    fs.rmSync(migDir, { recursive: true, force: true });
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { MemorySyncWorker } from '../dist/runtime/memory/memory-sync-worker.js';
import { MemoryCoreStore } from '../services/memory/dist/store.js';
import { MemoryQueryEngine } from '../services/memory/dist/query.js';
import { createMemoryHttpServer } from '../services/memory/dist/server.js';
import { importKithWorkspace } from '../services/memory/dist/kith-importer.js';

function makeTmpDir(prefix = 'kith-v20-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSecrets(map) {
  return { get: (k) => map[k] };
}

function makeTask(overrides = {}) {
  const now = new Date().toISOString();
  return {
    id: 'task_1',
    scopeId: 'main',
    kind: 'agent-job',
    title: 'Sample task',
    queueProfile: 'workspace',
    status: 'queued',
    idempotencyKey: 'idem_1',
    sideEffect: false,
    payloadJson: '{}',
    originMessageId: 'msg_origin_1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('v19 -> v20 migration preserves rows, backfills work_id, initializes lesson version=1', () => {
  const tmp = makeTmpDir('kith-mig-v20-');
  const dbPath = path.join(tmp, 'kith.db');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = ON;');
    assert.equal(runSqliteMigrations(raw, { projectSlug: (s) => s.toLowerCase() }, 19), 19);

    const now = '2026-01-01T00:00:00.000Z';
    raw.prepare('INSERT INTO messages (id, session_id, scope_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('m_old', 's1', 'main', 'user', 'hello v19', now);
    raw.prepare('INSERT INTO messages_fts (rowid, message_id, scope_id, content) VALUES (last_insert_rowid(), ?, ?, ?)')
      .run('m_old', 'main', 'hello v19');
    raw.prepare(`INSERT INTO tasks (id, scope_id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}', ?, ?)`).run('t_old', 'main', 'job', 'Old task', 'workspace', 'done', 'k_old', now, now);
    raw.prepare(`INSERT INTO workstreams (slug, title, status, autonomy, updated_at) VALUES (?, ?, 'active', 'full', ?)`).run('alpha', 'Alpha WS', now);
    raw.prepare(`INSERT INTO workstreams (slug, title, status, autonomy, updated_at) VALUES (?, ?, 'active', 'full', ?)`).run('beta', 'Beta WS', now);
    raw.prepare(`INSERT INTO lessons (id, scope, summary, detail, hit_count, created_at, updated_at)
      VALUES (?, 'main', 'Old rule', 'Keep simple', 3, ?, ?)`).run('l_old', now, now);

    assert.equal(runSqliteMigrations(raw, { projectSlug: (s) => s.toLowerCase() }, 20), 20);
    assert.equal(LATEST_SCHEMA_VERSION, 21);

    const wsRows = raw.prepare('SELECT slug, work_id FROM workstreams ORDER BY slug').all();
    assert.equal(wsRows.length, 2);
    assert.ok(wsRows[0].work_id && wsRows[1].work_id);
    assert.notEqual(wsRows[0].work_id, wsRows[1].work_id);

    const lesson = raw.prepare('SELECT id, version FROM lessons WHERE id = ?').get('l_old');
    assert.equal(lesson.version, 1);
    const msg = raw.prepare('SELECT id, content, turn_id FROM messages WHERE id = ?').get('m_old');
    assert.equal(msg.content, 'hello v19');
    assert.equal(msg.turn_id, null);
    const task = raw.prepare('SELECT id, origin_message_id FROM tasks WHERE id = ?').get('t_old');
    assert.equal(task.origin_message_id, null);

    // Upgrade v20 -> v21 drops legacy memory_fts and memory_docs while preserving lessons.
    assert.equal(runSqliteMigrations(raw, { projectSlug: (s) => s.toLowerCase() }), 21);
    const legacyTables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_docs', 'memory_fts')").all();
    assert.equal(legacyTables.length, 0);
    const lessonAfterV21 = raw.prepare('SELECT id, version FROM lessons WHERE id = ?').get('l_old');
    assert.equal(lessonAfterV21.version, 1);

    // Idempotent re-run
    assert.equal(runSqliteMigrations(raw, { projectSlug: (s) => s.toLowerCase() }), 21);
    raw.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('chat append keeps FTS last_insert_rowid intact, stores turnId, pins deliverables, skips ephemeral_ui', () => {
  const tmp = makeTmpDir('kith-chat-outbox-');
  const dbPath = path.join(tmp, 'kith.db');
  const store = createSqliteStorage(dbPath, tmp);
  try {
    store.workstreams.upsert({
      slug: 'video-ops',
      title: 'Video Ops',
      status: 'active',
      autonomy: 'full',
      monitorIntervalSec: 300,
      monitorNetwork: false,
      maxTurnsPerBurst: 8,
      platforms: [],
      cadence: '',
      skillIds: [],
      keywords: [],
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const ws = store.workstreams.getBySlug('video-ops');
    assert.ok(ws?.workId);

    const deliverableRel = store.artifacts.offloadArtifact('run1', 'report.md', 'final deliverable body');
    const ephemeralRel = store.artifacts.offloadArtifact('run1', 'login-qr.png', 'fake-png-bytes');
    const qrShotRel = store.artifacts.offloadArtifact('run1', 'captcha_screenshot.png', 'fake-shot');

    const msgContent = `See [report](/api/artifacts?path=${encodeURIComponent(deliverableRel)}) and [qr](/api/artifacts?path=${encodeURIComponent(ephemeralRel)}) and [shot](/api/artifacts?path=${encodeURIComponent(qrShotRel)}) unique_needle_token`;
    store.messages.append({
      id: 'msg_1',
      sessionId: 'sess_1',
      scopeId: 'ws:video-ops',
      role: 'assistant',
      content: msgContent,
      artifactPath: deliverableRel,
      turnId: 'turn_abc',
      createdAt: '2026-01-02T00:00:00.000Z',
    });

    const fetched = store.messages.getById('msg_1');
    assert.equal(fetched?.turnId, 'turn_abc');
    const ftsHits = store.messages.searchMessages({ query: 'unique_needle_token', scopeId: 'ws:video-ops' });
    assert.equal(ftsHits.length, 1);
    assert.equal(ftsHits[0].id, 'msg_1');
    assert.equal(ftsHits[0].turnId, 'turn_abc');

    const items = store.outbox.claimPending(10);
    assert.equal(items.length, 1);
    assert.equal(items[0].sourceEventId, 'message:msg_1');
    assert.equal(items[0].payload.context?.turnId, 'turn_abc');
    assert.equal(items[0].payload.context?.workId, ws.workId);
    assert.equal(items[0].attachments.length, 1);
    assert.equal(items[0].attachments[0].filename, 'report.md');
    assert.equal(items[0].attachments[0].category, 'deliverable');
    assert.equal(items[0].attachments[0].digest, createHash('sha256').update('final deliverable body').digest('hex'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('archiveOlderThan blocks unacked messages and tasks, then archives after markAcked', () => {
  const tmp = makeTmpDir('kith-archive-outbox-');
  const dbPath = path.join(tmp, 'kith.db');
  const store = createSqliteStorage(dbPath, tmp);
  try {
    const oldIso = '2025-01-01T00:00:00.000Z';
    const now = new Date('2026-06-01T00:00:00.000Z');
    store.messages.append({
      id: 'msg_old_1', sessionId: 's1', scopeId: 'main', role: 'user', content: 'old message', createdAt: oldIso,
    });
    store.tasks.create(makeTask({ id: 'task_old_1', status: 'done', createdAt: oldIso, updatedAt: oldIso }));
    // Force updated_at back into archive window after create()
    const raw = new DatabaseSync(dbPath);
    raw.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(oldIso, 'task_old_1');
    raw.close();

    // Still pending -> blocked
    const r1 = store.archive.archiveOlderThan(90, now);
    assert.equal(r1.archivedMessages, 0);
    assert.equal(r1.archivedTasks, 0);

    // Claimed ('sending') -> still blocked
    const claimed = store.outbox.claimPending(10);
    assert.equal(claimed.length, 2);
    const r2 = store.archive.archiveOlderThan(90, now);
    assert.equal(r2.archivedMessages, 0);
    assert.equal(r2.archivedTasks, 0);

    // 'conflict' and 'failed' -> still blocked (P2 #9)
    store.outbox.markConflict(claimed[0].id, 'sim conflict');
    store.outbox.markRetry(claimed[1].id, 'sim permanent', now.toISOString(), true);
    assert.equal(store.outbox.hasUnackedForEntity(claimed[0].entityKind, claimed[0].entityId), true);
    assert.equal(store.outbox.hasUnackedForEntity(claimed[1].entityKind, claimed[1].entityId), true);
    const r2b = store.archive.archiveOlderThan(90, now);
    assert.equal(r2b.archivedMessages, 0);
    assert.equal(r2b.archivedTasks, 0);

    // Acked -> archived cleanly
    store.outbox.markAcked(claimed.map((c) => c.id));
    const r3 = store.archive.archiveOlderThan(90, now);
    assert.equal(r3.archivedMessages, 1);
    assert.equal(r3.archivedTasks, 1);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lessons.version monotonic lifecycle and upsertLessonWithAutoRetire rollback safety', () => {
  const tmp = makeTmpDir('kith-lesson-v20-');
  const dbPath = path.join(tmp, 'kith.db');
  const store = createSqliteStorage(dbPath, tmp);
  try {
    const l1 = store.memory.upsertLesson({ scope: 'ws:ops', summary: 'Rule A', detail: 'v1 detail' });
    assert.equal(l1.version, 1);

    const l1u = store.memory.upsertLesson({ scope: 'ws:ops', summary: 'Rule A', detail: 'v2 detail' });
    assert.equal(l1u.version, 2);

    const l1g = store.memory.updateLessonGovernance(l1.id, {
      status: 'verified', trials: 1, wins: 1, fails: 0, pinned: true, lastOutcomeAt: new Date().toISOString(),
    });
    assert.equal(l1g?.version, 3);

    const fb = store.memory.applyLessonFeedbackAtomic(
      l1.id,
      { status: 'verified', trials: 2, wins: 2, fails: 0, pinned: true },
      { sourceTaskId: 't_fb_1', outcome: 'win' }
    );
    assert.equal(fb.applied, true);
    assert.equal(fb.lesson?.version, 4);

    // Duplicate feedback is ignored and does not bump version
    const fbDup = store.memory.applyLessonFeedbackAtomic(
      l1.id,
      { status: 'verified', trials: 3, wins: 3, fails: 0, pinned: true },
      { sourceTaskId: 't_fb_1', outcome: 'win' }
    );
    assert.equal(fbDup.applied, false);
    assert.equal(fbDup.lesson?.version, 4);

    const l2 = store.memory.upsertLesson({ scope: 'ws:ops', summary: 'Rule B', detail: 'b1' });
    const auto = store.memory.upsertLessonWithAutoRetire(
      { scope: 'ws:ops', summary: 'Rule C', detail: 'c1', replaceLessonId: l2.id },
      { maxActivePerScope: 1, retireReason: 'cap' }
    );
    assert.equal(auto.lesson.version, 1);
    assert.ok(auto.retiredIds.includes(l2.id));
    assert.equal(store.memory.getLessonById(l2.id)?.supersededBy, auto.lesson.id);
    assert.equal(store.memory.getLessonById(l2.id)?.version, 2);

    store.memory.markLessonSuperseded(l1.id, auto.lesson.id);
    assert.equal(store.memory.getLessonById(l1.id)?.version, 5);
    assert.equal(store.memory.deleteLesson(l1.id), true);

    const outboxKeys = store.outbox.claimPending(50).map((i) => i.sourceEventId);
    for (const v of [1, 2, 3, 4, 5, 6]) {
      assert.ok(outboxKeys.includes(`playbook:${l1.id}:v${v}`), `missing ${l1.id}:v${v}`);
    }
    assert.ok(outboxKeys.includes(`playbook:${l2.id}:v1`));
    assert.ok(outboxKeys.includes(`playbook:${l2.id}:v2`));

    // Rollback safety test: trigger rejects outbox insert for Rule Fail
    const raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TRIGGER fail_outbox BEFORE INSERT ON memory_outbox
      WHEN NEW.payload_json LIKE '%Rule Fail%'
      BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;`);
    raw.close();

    assert.throws(() => {
      store.memory.upsertLessonWithAutoRetire(
        { scope: 'ws:ops', summary: 'Rule Fail', detail: 'must roll back', replaceLessonId: auto.lesson.id },
        { maxActivePerScope: 1 }
      );
    }, /simulated failure/);
    assert.equal(store.memory.getLessonById(auto.lesson.id)?.supersededBy, undefined);
    assert.equal(store.memory.listLessons('ws:ops').some((l) => l.summary === 'Rule Fail'), false);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('workstreams.work_id persists across content updates and mission hooks enqueue outbox events', () => {
  const tmp = makeTmpDir('kith-ws-mission-');
  const dbPath = path.join(tmp, 'kith.db');
  const store = createSqliteStorage(dbPath, tmp);
  try {
    const base = {
      slug: 'growth',
      title: 'Growth v1',
      status: 'active',
      autonomy: 'full',
      monitorIntervalSec: 300,
      monitorNetwork: false,
      maxTurnsPerBurst: 8,
      platforms: [],
      cadence: '',
      skillIds: [],
      keywords: [],
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    store.workstreams.upsert(base);
    const first = store.workstreams.getBySlug('growth');
    assert.ok(first?.workId);

    store.workstreams.upsertContent({ ...base, title: 'Growth v2', workId: 'work_should_not_overwrite', updatedAt: '2026-01-02T00:00:00.000Z' });
    const after = store.workstreams.getBySlug('growth');
    assert.equal(after?.title, 'Growth v2');
    assert.equal(after?.workId, first.workId);

    const now = '2026-01-02T00:00:00.000Z';
    store.missions.createMissionWithNodes(
      { id: 'mis_1', title: 'Launch', goal: 'Ship v2', originScopeId: 'ws:growth', status: 'active', maxNodes: 4, maxRetries: 2, createdAt: now, updatedAt: now },
      [{
        id: 'node_1', missionId: 'mis_1', nodeKey: 'n1', title: 'Draft', objective: 'Write draft', workerType: 'workstream',
        targetSlug: 'growth', dependsOn: [], status: 'pending', attempt: 0, maxRetries: 2, outputArtifacts: [], createdAt: now, updatedAt: now,
      }]
    );
    store.missions.bindNodeTaskInTx('node_1', 1, makeTask({ id: 'task_m1', scopeId: 'ws:growth', idempotencyKey: 'idem_m1', createdAt: now, updatedAt: now }));
    store.missions.settleNodeAttempt({ nodeId: 'node_1', expectedTaskId: 'task_m1', status: 'done', outputSummary: 'Draft complete' });
    store.missions.updateMissionStatus('mis_1', 'done', { summary: 'All done' });

    const keys = store.outbox.claimPending(50).map((i) => i.sourceEventId);
    assert.ok(keys.includes('task:task_m1:created'));
    assert.ok(keys.includes('mission_node:node_1:a1:running'));
    assert.ok(keys.includes('mission_node:node_1:a1:done'));
    assert.ok(keys.includes('mission:mis_1:done'));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MemoryHttpClient rejects non-loopback http URLs and missing role tokens', async () => {
  assert.throws(
    () => new MemoryHttpClient({ baseUrl: 'http://example.com:8787', secrets: makeSecrets({ MEMORY_SYNC_TOKEN: 'x' }) }),
    /non-loopback/
  );
  const client = new MemoryHttpClient({ baseUrl: 'http://127.0.0.1:9', secrets: makeSecrets({ MEMORY_SUPERVISOR_TOKEN: 'sup' }) });
  await assert.rejects(() => client.listChanges(0, 10, { role: 'sync' }), /MEMORY_SYNC_TOKEN/);
  await assert.rejects(() => client.recall({ query: 'x' }, { role: 'work', workSlug: 'alpha' }), /MEMORY_WORK_ALPHA_TOKEN/);
});

test('MemorySyncWorker end-to-end HTTP sync with live services/memory server', async () => {
  const tmp = makeTmpDir('kith-sync-e2e-');
  const kithDir = path.join(tmp, 'kith');
  const memDir = path.join(tmp, 'mem');
  fs.mkdirSync(kithDir, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });

  const store = createSqliteStorage(path.join(kithDir, 'kith.db'), kithDir);
  const memStore = new MemoryCoreStore(memDir);
  const memQuery = new MemoryQueryEngine(memStore);
  const tokens = new Map([
    ['sync-tok', { ownerId: 'owner-1', role: 'sync-writer', sourceId: 'kith-mac' }],
    ['sup-tok', { ownerId: 'owner-1', role: 'supervisor-reader' }],
  ]);
  const server = createMemoryHttpServer({ store: memStore, query: memQuery, tokens });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const client = new MemoryHttpClient({
      baseUrl,
      secrets: makeSecrets({ MEMORY_SYNC_TOKEN: 'sync-tok', MEMORY_SUPERVISOR_TOKEN: 'sup-tok' }),
    });
    const remoteEvents = [];
    const worker = new MemorySyncWorker({
      outbox: store.outbox,
      client,
      artifacts: store.artifacts,
      sourceId: 'kith-mac',
      onRemoteChange: (changes) => { remoteEvents.push(...changes); },
    });

    const deliverableRel = store.artifacts.offloadArtifact('e2e', 'summary.md', 'verified e2e deliverable');
    const qrRel = store.artifacts.offloadArtifact('e2e', 'login-qr.png', 'ephemeral qr');
    store.messages.append({
      id: 'm_e2e_1',
      sessionId: 's_e2e',
      scopeId: 'main',
      role: 'user',
      content: `hello e2e [ok](/api/artifacts?path=${encodeURIComponent(deliverableRel)}) [qr](/api/artifacts?path=${encodeURIComponent(qrRel)})`,
      turnId: 'turn_e2e',
      createdAt: '2026-01-05T10:00:00.000Z',
    });

    // 1) Drain uploads deliverable blob, skips qr, acks inserted event
    const r1 = await worker.tick();
    assert.equal(r1.drain.claimed, 1);
    assert.equal(r1.drain.acked, 1);
    assert.equal(r1.drain.uploadedBlobs, 1);
    assert.equal(r1.drain.conflicts, 0);
    assert.ok(r1.poll && r1.poll.received >= 2);
    assert.ok(remoteEvents.length >= 2);
    assert.equal(store.outbox.getCursor(), r1.poll.cursorSeq);

    const sha = createHash('sha256').update('verified e2e deliverable').digest('hex');
    const qrSha = createHash('sha256').update('ephemeral qr').digest('hex');
    assert.equal(memStore.blobs.has(sha), true);
    assert.equal(memStore.blobs.has(qrSha), false);

    // 2) Conflicting payload for the same sourceEventId is isolated via markConflict
    const raw = new DatabaseSync(path.join(kithDir, 'kith.db'));
    raw.prepare(`UPDATE memory_outbox SET payload_json = ?, status = 'pending', acked_at = NULL, next_retry_at = NULL WHERE source_event_id = 'message:m_e2e_1'`).run(
      JSON.stringify({
        sourceEventId: 'message:m_e2e_1', kind: 'chat.user', actor: 'user',
        body: 'DIFFERENT BODY CONFLICT', occurredAt: '2026-01-05T10:00:00.000Z',
      })
    );
    raw.close();

    const r2 = await worker.drainOnce();
    assert.equal(r2.claimed, 1);
    assert.equal(r2.conflicts, 1);
    assert.equal(r2.acked, 0);
    assert.equal(store.outbox.getStats().conflict, 1);

    // 3) Deduplicated direct syncEvents check + MCP recall readback
    const dupRes = await client.syncEvents({
      sourceId: 'kith-mac',
      events: [{
        sourceEventId: 'message:m_e2e_1',
        kind: 'chat.user',
        actor: 'user',
        body: `hello e2e [ok](/api/artifacts?path=${encodeURIComponent(deliverableRel)}) [qr](/api/artifacts?path=${encodeURIComponent(qrRel)})`,
        occurredAt: '2026-01-05T10:00:00.000Z',
        context: { conversationId: 's_e2e', originScope: 'main', originMessageId: 'm_e2e_1', turnId: 'turn_e2e', workId: 'main' },
      }],
    });
    assert.equal(dupRes.results[0].status, 'deduplicated');

    const health = await client.health();
    assert.equal(health.ok, true);
    const recalled = await client.recall({ query: 'hello e2e' });
    assert.ok(recalled.committedSeq >= 2);
    assert.ok(recalled.recentUnextractedEvents.length + recalled.items.length >= 1);

    // 4) Cursor does NOT advance if onRemoteChange throws
    const beforeCursor = store.outbox.getCursor();
    await client.syncEvents({
      sourceId: 'kith-mac',
      events: [{ sourceEventId: 'message:m_e2e_2', kind: 'chat.user', actor: 'user', body: 'later msg', occurredAt: '2026-01-05T10:02:00.000Z' }],
    });
    const failWorker = new MemorySyncWorker({
      outbox: store.outbox,
      client,
      artifacts: store.artifacts,
      sourceId: 'kith-mac',
      onRemoteChange: () => { throw new Error('callback boom'); },
    });
    await assert.rejects(() => failWorker.pollChangesOnce(), /callback boom/);
    assert.equal(store.outbox.getCursor(), beforeCursor);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    memStore.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Live outbox sync + importKithWorkspace under same sourceId deduplicates with 0 conflicts (P1 #7)', async () => {
  const tmp = makeTmpDir('kith-align-');
  const kithDir = path.join(tmp, 'kith');
  const memDir = path.join(tmp, 'mem');
  fs.mkdirSync(kithDir, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });

  const store = createSqliteStorage(path.join(kithDir, 'kith.db'), kithDir);
  const memStore = new MemoryCoreStore(memDir);
  const memQuery = new MemoryQueryEngine(memStore);
  const tokens = new Map([['sync-tok', { ownerId: 'owner-align', role: 'sync-writer', sourceId: 'kith-same' }]]);
  const server = createMemoryHttpServer({ store: memStore, query: memQuery, tokens });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const now = '2026-12-20T10:00:00.000Z';
    store.workstreams.upsert({
      slug: 'ops', title: 'Ops', status: 'active', autonomy: 'draft', controlRevision: 1,
      monitorIntervalSec: 300, monitorNetwork: false, maxTurnsPerBurst: 4, platforms: [], cadence: 'daily',
      skillIds: [], keywords: [], updatedAt: now,
    });
    store.messages.append({ id: 'm_a1', sessionId: 's1', scopeId: 'main', role: 'user', turnId: 't1', content: 'main align msg', createdAt: now });
    store.messages.append({ id: 'm_a2', sessionId: 's2', scopeId: 'ws:ops', role: 'assistant', turnId: 't2', content: 'ops align msg', createdAt: now });
    store.tasks.create(makeTask({ id: 't_a1', scopeId: 'ws:ops', idempotencyKey: 'idem_a1', createdAt: now, updatedAt: now }));
    store.tasks.finish({ taskId: 't_a1', status: 'done', summary: 'done summary', finishedAt: '2026-12-20T10:05:00.000Z' });
    store.missions.createMissionWithNodes(
      { id: 'mis_a1', title: 'Align Mission', goal: 'Test', originScopeId: 'ws:ops', status: 'active', maxNodes: 2, maxRetries: 1, createdAt: now, updatedAt: now },
      [{ id: 'node_a1', missionId: 'mis_a1', nodeKey: 'n1', title: 'Node 1', objective: 'Obj', workerType: 'workstream', targetSlug: 'ops', dependsOn: [], status: 'pending', attempt: 0, maxRetries: 1, outputArtifacts: [], createdAt: now, updatedAt: now }]
    );
    store.missions.settleNodeAttempt({ nodeId: 'node_a1', status: 'done', outputSummary: 'node ok', finishedAt: now });
    store.missions.updateMissionStatus('mis_a1', 'done', { summary: 'mission ok' });
    store.memory.upsertLesson({ scope: 'ws:ops', summary: 'Rule Align', detail: 'Align detail' });

    const client = new MemoryHttpClient({ baseUrl, secrets: makeSecrets({ MEMORY_SYNC_TOKEN: 'sync-tok' }) });
    const worker = new MemorySyncWorker({ outbox: store.outbox, client, artifacts: store.artifacts, sourceId: 'kith-same' });
    const drained = await worker.drainOnce();
    assert.ok(drained.acked >= 7);
    assert.equal(drained.conflicts, 0);

    const imp = await importKithWorkspace({ kithWorkspaceDir: kithDir, memoryStore: memStore, ownerId: 'owner-align', sourceId: 'kith-same' });
    assert.equal(imp.conflicts, 0, 'canonical alignment must yield 0 conflicts on same-sourceId re-import');
    assert.ok(imp.deduplicated >= 7, `expected >= 7 deduplicated events, got ${imp.deduplicated}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    memStore.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Missing attachment blocks only affected event, healthy event binds relation, ack scrubs body, and disabled mode skips outbox', async () => {
  const tmp = makeTmpDir('kith-att-strict-');
  const kithDir = path.join(tmp, 'kith');
  const memDir = path.join(tmp, 'mem');
  fs.mkdirSync(kithDir, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });

  const store = createSqliteStorage(path.join(kithDir, 'kith.db'), kithDir);
  const memStore = new MemoryCoreStore(memDir);
  const memQuery = new MemoryQueryEngine(memStore);
  const tokens = new Map([['sync-tok', { ownerId: 'owner-att', role: 'sync-writer', sourceId: 'kith-att' }]]);
  const server = createMemoryHttpServer({ store: memStore, query: memQuery, tokens });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const raw = new DatabaseSync(path.join(kithDir, 'kith.db'));

  try {
    // 1. Disabled outbox capture does not enqueue or block 90-day archiving.
    let enabled = false;
    store.outbox.setEnabledProvider(() => enabled);
    store.messages.append({ id: 'm_off', sessionId: 's', scopeId: 'main', role: 'user', content: 'old off msg', createdAt: '2025-01-01T00:00:00.000Z' });
    assert.equal(store.outbox.getStats().pending, 0);
    assert.equal(store.archive.archiveOlderThan(90, new Date('2026-06-01T00:00:00.000Z')).archivedMessages, 1);

    // 2. Re-enabled: missing attachment blocks only affected event; healthy event acks, binds relation, and scrubs body.
    enabled = true;
    const goneRel = store.artifacts.offloadArtifactBinary('gone', 'a.txt', Buffer.from('gone'));
    const okRel = store.artifacts.offloadArtifactBinary('ok', 'b.txt', Buffer.from('ok'));
    store.messages.append({ id: 'm_gone', sessionId: 's', scopeId: 'main', role: 'user', content: 'missing att', artifactPath: goneRel, createdAt: '2026-01-01T00:00:00.000Z' });
    store.messages.append({ id: 'm_ok', sessionId: 's', scopeId: 'main', role: 'user', content: 'healthy att', artifactPath: okRel, createdAt: '2026-01-01T00:01:00.000Z' });
    fs.unlinkSync(path.join(kithDir, goneRel));

    const client = new MemoryHttpClient({ baseUrl, secrets: makeSecrets({ MEMORY_SYNC_TOKEN: 'sync-tok' }) });
    const worker = new MemorySyncWorker({ outbox: store.outbox, client, artifacts: store.artifacts, sourceId: 'kith-att', isEnabled: () => enabled });
    const r1 = await worker.drainOnce();
    assert.equal(r1.acked, 1);
    assert.equal(r1.retried, 1);
    assert.equal(r1.uploadedBlobs, 1);
    assert.notEqual(raw.prepare("SELECT status FROM memory_outbox WHERE entity_id = 'm_gone'").get().status, 'acked');
    assert.equal(raw.prepare("SELECT status FROM memory_outbox WHERE entity_id = 'm_ok'").get().status, 'acked');
    assert.equal(Number(raw.prepare("SELECT COUNT(*) AS c FROM memory_outbox WHERE status = 'acked' AND json_extract(payload_json, '$.body') IS NOT NULL").get().c), 0);
    assert.equal(Number(memStore.db.prepare("SELECT COUNT(*) AS c FROM relations WHERE to_kind = 'artifact'").get().c), 1);

    // 3. Runtime disable stops drainOnce immediately.
    enabled = false;
    store.messages.append({ id: 'm_after_off', sessionId: 's', scopeId: 'main', role: 'user', content: 'should not send', createdAt: '2026-01-02T00:00:00.000Z' });
    const r2 = await worker.drainOnce();
    assert.equal(r2.claimed, 0);
    assert.equal(Number(memStore.db.prepare("SELECT COUNT(*) AS c FROM events WHERE source_event_id = 'message:m_after_off'").get().c), 0);
  } finally {
    raw.close();
    await new Promise((resolve) => server.close(resolve));
    memStore.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

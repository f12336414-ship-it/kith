import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createMemoryServiceRoutes } from '../dist/adapters/channels/web-routes-memory-service.js';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { MemorySyncWorker } from '../dist/runtime/memory/memory-sync-worker.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { createMemoryServiceWiring } from '../dist/wiring/memory-wiring.js';
import {
  formatReconciliationWarning,
  readMemoryReconciliationState,
} from '../scripts/stack-doctor.mjs';

function makeTmpDir(prefix = 'kith-p1-reconcile-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeMemoryServer(initialState) {
  const state = {
    datasetId: 'ds_primary',
    epoch: 1,
    generationId: 'gen_1',
    committedSeq: 0,
    presentIds: new Set(),
    tombstonedIds: new Set(),
    replayTombstoneIds: new Set(),
    checkEventsReturns404: false,
    failSyncEventsStatus: 0,
    ...initialState,
  };
  const calls = {
    syncEvents: [],
    uploadBlob: [],
    checkEvents: [],
    listChanges: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBuf = Buffer.concat(chunks);
    const bodyText = rawBuf.toString('utf8');
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && url.pathname === '/v1/health') {
      res.writeHead(200);
      res.end(JSON.stringify({
        ok: true,
        datasetId: state.datasetId,
        epoch: state.epoch,
        generationId: state.generationId,
        committedSeq: state.committedSeq,
        indexLagSeq: 0,
        engineStatus: 'ok',
      }));
      return;
    }

    if (req.method === 'PUT' && url.pathname.startsWith('/v1/blobs/')) {
      const digest = decodeURIComponent(url.pathname.slice('/v1/blobs/'.length));
      calls.uploadBlob.push({ digest, bytes: rawBuf.byteLength });
      res.writeHead(200);
      res.end(JSON.stringify({ digest, bytes: rawBuf.byteLength }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/sync/events') {
      const body = JSON.parse(bodyText);
      const expectedGen = req.headers['x-memory-expected-generation'];
      calls.syncEvents.push({
        expectedGen,
        ingestMode: body.ingest_mode ?? body.ingestMode,
        sourceId: body.sourceId,
        events: body.events,
      });
      if (expectedGen && expectedGen !== state.generationId) {
        res.writeHead(409);
        res.end(JSON.stringify({
          error: 'EPOCH_MISMATCH',
          code: 'EPOCH_MISMATCH',
          datasetId: state.datasetId,
          epoch: state.epoch,
          generationId: state.generationId,
          committedSeq: state.committedSeq,
        }));
        return;
      }
      if (state.failSyncEventsStatus) {
        res.writeHead(state.failSyncEventsStatus);
        res.end(JSON.stringify({ error: `Simulated HTTP ${state.failSyncEventsStatus}` }));
        return;
      }
      const results = [];
      for (const ev of body.events ?? []) {
        if (state.tombstonedIds.has(ev.sourceEventId) || state.replayTombstoneIds.has(ev.sourceEventId)) {
          results.push({ sourceEventId: ev.sourceEventId, status: 'tombstoned' });
        } else if (state.presentIds.has(ev.sourceEventId)) {
          results.push({ sourceEventId: ev.sourceEventId, status: 'deduplicated', seq: state.committedSeq });
        } else {
          state.committedSeq += 1;
          state.presentIds.add(ev.sourceEventId);
          results.push({ sourceEventId: ev.sourceEventId, status: 'inserted', seq: state.committedSeq });
        }
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        ok: true,
        datasetId: state.datasetId,
        epoch: state.epoch,
        generationId: state.generationId,
        committedSeq: state.committedSeq,
        results,
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/sync/changes') {
      const qDs = url.searchParams.get('dataset_id');
      const qEpoch = url.searchParams.get('epoch');
      const qGen = url.searchParams.get('generation_id');
      calls.listChanges.push({ qDs, qEpoch, qGen, afterSeq: Number(url.searchParams.get('after_seq') ?? '0') });
      if ((qDs && qDs !== state.datasetId) || (qEpoch && Number(qEpoch) !== state.epoch) || (qGen && qGen !== state.generationId)) {
        res.writeHead(409);
        res.end(JSON.stringify({
          error: 'EPOCH_MISMATCH',
          code: 'EPOCH_MISMATCH',
          datasetId: state.datasetId,
          epoch: state.epoch,
          generationId: state.generationId,
          committedSeq: state.committedSeq,
        }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        datasetId: state.datasetId,
        epoch: state.epoch,
        generationId: state.generationId,
        committedSeq: state.committedSeq,
        changes: [],
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/sync/check-events') {
      const body = JSON.parse(bodyText);
      calls.checkEvents.push(body);
      if (state.checkEventsReturns404) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }
      const ids = Array.isArray(body.sourceEventIds) && body.sourceEventIds.length > 0
        ? body.sourceEventIds
        : (Array.isArray(body.items) ? body.items.map((i) => i.sourceEventId) : []);
      const present = [];
      const tombstoned = [];
      const missing = [];
      for (const id of ids) {
        if (state.tombstonedIds.has(id)) tombstoned.push(id);
        else if (state.presentIds.has(id)) present.push(id);
        else missing.push(id);
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        datasetId: state.datasetId,
        epoch: state.epoch,
        generationId: state.generationId,
        committedSeq: state.committedSeq,
        present,
        tombstoned,
        missing,
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/constraints/active') {
      res.writeHead(200);
      res.end(JSON.stringify({
        datasetId: state.datasetId,
        epoch: state.epoch,
        generationId: state.generationId,
        committedSeq: state.committedSeq,
        constraints: [],
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/mcp') {
      const rpc = JSON.parse(bodyText);
      res.writeHead(200);
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              items: [{
                targetKind: 'memory', id: 'm_cached_1', revision: 1, kind: 'fact', text: 'cached fact before switch',
                basis: 'user_explicit', historicalOnly: false, sourceEventIds: [], artifactIds: [],
                occurredAt: '2026-12-26T00:00:00.000Z', source: 'primary',
              }],
              recentUnextractedEvents: [],
              suppressedStaleMemoryIds: [],
              committedSeq: state.committedSeq,
              indexedThrough: state.committedSeq,
              extractedThrough: state.committedSeq,
              indexLagSeq: 0,
              tailScanned: false,
              engineStatus: 'ok',
              degraded: false,
            }),
          }],
        },
      }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  return { server, state, calls };
}

test('P1 #8-1: SQLite v22 -> v23 migration persists memory_reconcile_state and reconstructs acked messages/tasks deterministically', (t) => {
  const dir = makeTmpDir('kith-p1-v23-');
  const dbPath = path.join(dir, 'kith.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(dbPath);
  assert.equal(runSqliteMigrations(raw, { projectSlug: (s) => s.toLowerCase() }, 22), 22);
  raw.prepare(
    `INSERT INTO messages (id, session_id, scope_id, role, content, turn_id, created_at)
     VALUES ('m_pre_v23', 'sess_legacy', 'main', 'user', 'legacy confirmed body', 'turn_legacy', '2026-12-20T08:00:00.000Z')`
  ).run();
  raw.prepare(
    `INSERT INTO memory_outbox (source_event_id, entity_kind, entity_id, payload_json, attachments_json, status, attempts, created_at, acked_at, sensitivity)
     VALUES ('message:m_pre_v23', 'message', 'm_pre_v23',
             '{"sourceEventId":"message:m_pre_v23","kind":"chat.user","actor":"user","occurredAt":"2026-12-20T08:00:00.000Z","sensitivity":"sensitive","scrubbed":true}',
             '[]', 'acked', 0, '2026-12-20T08:00:00.000Z', '2026-12-20T08:00:01.000Z', 'sensitive')`
  ).run();
  raw.close();

  const store = createSqliteStorage(dbPath, dir);
  assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
  assert.ok(LATEST_SCHEMA_VERSION >= 23);

  // Pre-v23 scrubbed row is listed for check-events with context joined from messages, and reconstructs cleanly.
  const acked = store.outbox.listAckedForReconcile(500, 0);
  assert.equal(acked.length, 1);
  assert.equal(acked[0].sourceEventId, 'message:m_pre_v23');
  assert.equal(acked[0].conversationId, 'sess_legacy');
  assert.equal(acked[0].turnId, 'turn_legacy');
  assert.equal(acked[0].originMessageId, 'm_pre_v23');
  assert.equal(acked[0].body, 'legacy confirmed body');

  const classified = store.outbox.classifyMissingSourceIds(['message:m_pre_v23', 'message:m_deleted']);
  assert.deepEqual(classified, { recoverable: ['message:m_pre_v23'], unrecoverable: ['message:m_deleted'] });

  const requeued = store.outbox.requeueBackfillEvents(['message:m_pre_v23', 'message:m_deleted']);
  assert.deepEqual(requeued, { requeued: ['message:m_pre_v23'], unrecoverable: ['message:m_deleted'] });
  const claimed = store.outbox.claimBySourceIds(['message:m_pre_v23']);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].sourceEventId, 'message:m_pre_v23');
  assert.equal(claimed[0].payload.occurredAt, '2026-12-20T08:00:00.000Z');
  assert.equal(claimed[0].payload.body, 'legacy confirmed body');
  assert.equal(claimed[0].payload.sensitivity, 'sensitive');
  assert.equal(claimed[0].payload.ingestMode, 'backfill');
  assert.equal(claimed[0].payload.context?.conversationId, 'sess_legacy');
  assert.equal(claimed[0].payload.context?.originMessageId, 'm_pre_v23');

  // Persisted reconciliation state survives DB reopen.
  store.outbox.setReconciliationState({
    status: 'gap_detected',
    previousLineage: { datasetId: 'ds_a', epoch: 1, generationId: 'gen_1' },
    currentLineage: { datasetId: 'ds_a', epoch: 1, generationId: 'gen_2' },
    missingEventIds: ['message:m_pre_v23', 'message:m_deleted'],
    recoverableEventIds: ['message:m_pre_v23'],
    unrecoverableEventIds: ['message:m_deleted'],
    tombstonedEventIds: ['message:m_tomb'],
    detectedAt: '2026-12-27T00:00:00.000Z',
    resolution: null,
  });
  store.close();

  const reopened = createSqliteStorage(dbPath, dir);
  t.after(() => reopened.close());
  const state = reopened.outbox.getReconciliationState();
  assert.equal(state.status, 'gap_detected');
  assert.deepEqual(state.previousLineage, { datasetId: 'ds_a', epoch: 1, generationId: 'gen_1' });
  assert.deepEqual(state.currentLineage, { datasetId: 'ds_a', epoch: 1, generationId: 'gen_2' });
  assert.deepEqual(state.missingEventIds, ['message:m_pre_v23', 'message:m_deleted']);
  assert.deepEqual(state.recoverableEventIds, ['message:m_pre_v23']);
  assert.deepEqual(state.unrecoverableEventIds, ['message:m_deleted']);
  assert.deepEqual(state.tombstonedEventIds, ['message:m_tomb']);
  assert.equal(state.resolution, null);
});

test('P1 #8-2: Foreign datasetId switch hard-pauses drainOnce, blocks blob upload & catchup, clears recall/grants, and requires explicit acceptDatasetSwitch', async (t) => {
  const dir = makeTmpDir('kith-p1-foreign-');
  const dbPath = path.join(dir, 'kith.db');
  const store = createSqliteStorage(dbPath, dir);
  const fake = createFakeMemoryServer({ datasetId: 'ds_mine', epoch: 1, generationId: 'gen_mine_1' });
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => fake.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${fake.server.address().port}`;
  let grantsCleared = 0;
  const wiring = createMemoryServiceWiring({
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, baseUrl }),
    secrets: { get: () => 'tok_sync' },
    outbox: store.outbox,
    artifacts: store.artifacts,
    localConstraints: store.localConstraints,
    onClearPermissionGrants: () => { grantsCleared += 1; },
    startWorker: false,
  });

  // 1. Sync initial message on ds_mine and warm recall cache.
  store.messages.append({
    id: 'm_mine_1', sessionId: 's1', scopeId: 'main', role: 'user',
    content: 'my private personal history', createdAt: '2026-12-26T10:00:00.000Z',
  });
  const firstDrain = await wiring.syncWorker.drainOnce();
  assert.equal(firstDrain.acked, 1);
  assert.equal(store.outbox.getLineageState().datasetId, 'ds_mine');

  const warm = await wiring.recallBridge.recallForChatTurn({
    scopeId: 'main', sessionId: 'sess_warm', query: 'fact', isWarmSession: true, isAcpEngine: true,
  });
  assert.ok(warm?.includes('cached fact before switch'));
  assert.equal(wiring.recallBridge.getSessionStats('sess_warm').injectedCount, 1);
  grantsCleared = 0;

  // 2. Enqueue a new message WITH deliverable attachment, then swap server to a FOREIGN datasetId!
  const attRel = store.artifacts.offloadArtifact('run_secret', 'personal-report.md', 'confidential report bytes');
  store.messages.append({
    id: 'm_mine_2', sessionId: 's1', scopeId: 'main', role: 'user',
    content: `see [report](/api/artifacts?path=${encodeURIComponent(attRel)})`,
    artifactPath: attRel,
    createdAt: '2026-12-26T10:05:00.000Z',
  });
  fake.state.datasetId = 'ds_foreign_other_user';
  fake.state.epoch = 1;
  fake.state.generationId = 'gen_foreign_1';
  fake.state.committedSeq = 5;
  fake.state.presentIds = new Set();
  fake.calls.syncEvents.length = 0;
  fake.calls.uploadBlob.length = 0;
  fake.calls.checkEvents.length = 0;

  // First drain detects foreign dataset BEFORE uploading any blob bytes or writing any personal history!
  const d1 = await wiring.syncWorker.drainOnce();
  assert.equal(d1.acked, 0);
  assert.equal(d1.datasetMismatch, true);
  assert.equal(d1.uploadedBlobs, 0, 'must NOT upload personal blob to foreign dataset');
  assert.equal(fake.calls.uploadBlob.length, 0);
  assert.equal(fake.calls.syncEvents.length, 0, 'must NOT send personal events to foreign dataset');
  assert.equal(fake.calls.checkEvents.length, 0, 'must NOT probe foreign dataset with personal sourceEventIds');

  // Recall cache and permission grants were cleared; persisted lineage stays on ds_mine.
  assert.equal(grantsCleared, 1);
  assert.equal(wiring.recallBridge.getSessionStats('sess_warm').injectedCount, 0);
  assert.equal(store.outbox.getLineageState().datasetId, 'ds_mine');

  // Status clearly reports dataset_mismatch & outboundPaused.
  const status = wiring.syncWorker.getStatus();
  assert.equal(status.outboundPaused, true);
  assert.equal(status.pauseReason, 'dataset_mismatch');
  assert.equal(status.reconciliation.status, 'dataset_mismatch');
  assert.equal(status.reconciliation.previousLineage?.datasetId, 'ds_mine');
  assert.equal(status.reconciliation.currentLineage?.datasetId, 'ds_foreign_other_user');

  // Subsequent drainOnce is HARD PAUSED without touching network or claiming pending items.
  const d2 = await wiring.syncWorker.drainOnce();
  assert.equal(d2.paused, true);
  assert.equal(d2.pauseReason, 'dataset_mismatch');
  assert.equal(d2.claimed, 0);
  assert.equal(fake.calls.syncEvents.length, 0);

  // Refuses catchup replay into foreign dataset (HTTP 409 error).
  await assert.rejects(
    () => wiring.syncWorker.reconcile('catchup'),
    (err) => err.statusCode === 409 && err.code === 'DATASET_MISMATCH_CATCHUP_FORBIDDEN',
  );

  // Survives process restart (reopen SQLite DB).
  wiring.dispose();
  store.close();
  const reopened = createSqliteStorage(dbPath, dir);
  const wiring2 = createMemoryServiceWiring({
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, baseUrl }),
    secrets: { get: () => 'tok_sync' },
    outbox: reopened.outbox,
    artifacts: reopened.artifacts,
    startWorker: false,
  });
  t.after(() => {
    wiring2.dispose();
    reopened.close();
  });
  const dAfterRestart = await wiring2.syncWorker.drainOnce();
  assert.equal(dAfterRestart.paused, true);
  assert.equal(dAfterRestart.pauseReason, 'dataset_mismatch');

  // Explicit acceptDatasetSwitch adopts new dataset baseline and resumes outbound sync without replaying old ds_mine history!
  const accepted = await wiring2.syncWorker.acceptDatasetSwitch();
  assert.equal(accepted.ok, true);
  assert.equal(accepted.action, 'accept_rollback');
  assert.equal(accepted.state.status, 'clean');
  assert.equal(accepted.state.outboundPaused, false);
  assert.equal(reopened.outbox.getLineageState().datasetId, 'ds_foreign_other_user');
  assert.equal(reopened.outbox.getLineageState().cursorSeq, 0);

  // Only the still-pending unsent m_mine_2 drains now; historical acked m_mine_1 is NEVER replayed to foreign dataset!
  const d3 = await wiring2.syncWorker.drainOnce();
  assert.equal(d3.acked, 1);
  assert.equal(fake.state.presentIds.has('message:m_mine_1'), false);
  assert.equal(fake.state.presentIds.has('message:m_mine_2'), true);
});

test('P1 #8-3: Same-dataset restore detects gap_detected, exposes GET/POST /api/memory/reconcile + stack-doctor warning, catchup replays only missing recoverable non-tombstoned events with original source_event_id', async (t) => {
  const dir = makeTmpDir('kith-p1-gap-');
  const dbPath = path.join(dir, 'kith.db');
  const store = createSqliteStorage(dbPath, dir);
  const fake = createFakeMemoryServer({ datasetId: 'ds_same', epoch: 1, generationId: 'gen_1' });
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));

  const baseUrl = `http://127.0.0.1:${fake.server.address().port}`;
  let grantsCleared = 0;
  const wiring = createMemoryServiceWiring({
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, baseUrl }),
    secrets: { get: () => 'tok_sync' },
    outbox: store.outbox,
    artifacts: store.artifacts,
    localConstraints: store.localConstraints,
    onClearPermissionGrants: () => { grantsCleared += 1; },
    startWorker: false,
  });

  const bus = new EventBus();
  const routes = [createMemoryServiceRoutes({
    isEnabled: () => wiring.enabled,
    getClient: () => wiring.client,
    syncNow: () => wiring.syncNow(),
    getOutboxStats: () => wiring.getOutboxStats(),
    getSyncStatus: () => wiring.getSyncStatus(),
    reconcile: (action) => wiring.reconcile(action),
  })];
  const web = new WebChannel(dir, routes, bus, { port: 0, authToken: 'secret-web-token' });
  await web.start();

  t.after(async () => {
    await web.stop();
    wiring.dispose();
    store.close();
    await new Promise((r) => fake.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Write 5 chat messages + 1 completed task receipt and sync all to gen_1.
  const msgs = [
    { id: 'm1_kept', content: 'early message present in backup', createdAt: '2026-12-20T09:00:00.000Z' },
    { id: 'm2_recover', content: 'recoverable post-backup message', createdAt: '2026-12-21T09:00:00.000Z' },
    { id: 'm3_tomb', content: 'forgotten message tombstoned on server', createdAt: '2026-12-21T10:00:00.000Z' },
    { id: 'm4_unrec', content: 'archived/deleted local message', createdAt: '2026-12-21T11:00:00.000Z' },
    { id: 'm5_replay_tomb', content: 'tombstoned only when replayed', createdAt: '2026-12-21T12:00:00.000Z' },
  ];
  for (const m of msgs) {
    store.messages.append({
      id: m.id, sessionId: 'sess_1', scopeId: 'main', role: 'user',
      content: m.content, turnId: `turn_${m.id}`, createdAt: m.createdAt,
    });
  }
  const taskRec = {
    id: 'task_rec_1', scopeId: 'main', kind: 'agent-job', title: 'Generate summary',
    queueProfile: 'workspace', status: 'queued', idempotencyKey: 'idem_rec_1',
    sideEffect: false, payloadJson: '{}', originMessageId: 'm2_recover',
    createdAt: '2026-12-21T09:01:00.000Z', updatedAt: '2026-12-21T09:01:00.000Z',
  };
  store.tasks.create(taskRec);
  const lifecycle = new TaskLifecycleService(store.tasks);
  const recClaim = lifecycle.claim(taskRec);
  lifecycle.complete('task_rec_1', recClaim.attempt.id, {
    taskId: 'task_rec_1', status: 'done', summary: 'Summary generated and verified',
    finishedAt: '2026-12-21T09:05:00.000Z',
  });

  const drained = await wiring.syncWorker.drainOnce();
  assert.equal(drained.acked, 8); // 5 messages + task:created + task:v2:status:running + task:receipt
  await wiring.syncWorker.pollChangesOnce();

  // Simulate m4_unrec having been pruned/archived out of hot messages table (while acked outbox row remains).
  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare('DELETE FROM messages WHERE id = ?').run('m4_unrec');
  rawDb.close();

  // Warm recall cache to ensure restore still clears it + grants.
  await wiring.recallBridge.recallForChatTurn({
    scopeId: 'main', sessionId: 'warm_gap', query: 'fact', isWarmSession: true, isAcpEngine: true,
  });
  assert.equal(wiring.recallBridge.getSessionStats('warm_gap').injectedCount, 1);
  grantsCleared = 0;

  // 2. Restore older backup on SAME datasetId (gen_2, lower committedSeq=1):
  //    Only m1_kept survived; m3_tomb is tombstoned; m2_recover, m4_unrec, m5_replay_tomb, task_rec_1:* are missing.
  //    m5_replay_tomb will be rejected as 'tombstoned' when catchup attempts replay.
  fake.state.generationId = 'gen_2';
  fake.state.committedSeq = 1;
  fake.state.presentIds = new Set(['message:m1_kept']);
  fake.state.tombstonedIds = new Set(['message:m3_tomb']);
  fake.state.replayTombstoneIds = new Set(['message:m5_replay_tomb']);
  fake.calls.syncEvents.length = 0;
  fake.calls.checkEvents.length = 0;

  const poll = await wiring.syncWorker.pollChangesOnce();
  assert.equal(poll.generationChanged, true);
  assert.equal(poll.cursorSeq, 0);
  assert.equal(grantsCleared, 1);
  assert.equal(wiring.recallBridge.getSessionStats('warm_gap').injectedCount, 0);
  assert.equal(fake.calls.checkEvents.length, 1);

  // Kith MUST NOT silently report clean (even though outbox has pending=0, failed=0!).
  const stats = store.outbox.getStats();
  assert.equal(stats.pending, 0);
  assert.equal(stats.failed, 0);
  const status = wiring.syncWorker.getStatus();
  assert.equal(status.outboundPaused, true);
  assert.equal(status.pauseReason, 'gap_detected');
  assert.equal(status.reconciliation.status, 'gap_detected');
  assert.equal(status.reconciliation.missingCount, 6); // m2, m4, m5, task:created, task:v2:status:running, task:receipt
  assert.equal(status.reconciliation.recoverableCount, 5); // m2, m5, task:created, task:v2:status:running, task:receipt
  assert.deepEqual(status.reconciliation.unrecoverableEventIds, ['message:m4_unrec']);
  assert.deepEqual(status.reconciliation.tombstonedEventIds, ['message:m3_tomb']);
  assert.equal(fake.calls.syncEvents.length, 0, 'must NOT silently auto-replay before operator choice');

  // stack-doctor helper detects and formats warning from kith.db!
  const docState = readMemoryReconciliationState(dir);
  assert.equal(docState?.status, 'gap_detected');
  assert.equal(docState?.missingCount, 6);
  const warning = formatReconciliationWarning(docState);
  assert.ok(warning && /gap_detected/.test(warning) && /\/api\/memory\/reconcile/.test(warning));

  // Authenticated Web API: unauthenticated -> 401; authenticated GET /api/memory/reconcile -> exact state.
  const webBase = `http://127.0.0.1:${web.getPort()}`;
  const unauthRes = await fetch(`${webBase}/api/memory/reconcile`);
  assert.equal(unauthRes.status, 401);

  const authHeaders = { Authorization: 'Bearer secret-web-token', 'Content-Type': 'application/json' };
  const getRec = await (await fetch(`${webBase}/api/memory/reconcile`, { headers: authHeaders })).json();
  assert.equal(getRec.ok, true);
  assert.equal(getRec.status, 'gap_detected');
  assert.equal(getRec.missingCount, 6);
  assert.equal(getRec.recoverableCount, 5);
  assert.equal(getRec.unrecoverableCount, 1);
  assert.equal(getRec.tombstonedCount, 1);
  assert.deepEqual(getRec.unrecoverableEventIds, ['message:m4_unrec']);

  // /api/memory/v2/health also surfaces degraded=true + reconciliation!
  const health = await (await fetch(`${webBase}/api/memory/v2/health`, { headers: authHeaders })).json();
  assert.equal(health.degraded, true);
  assert.equal(health.subsystems.sync.status, 'degraded');
  assert.equal(health.reconciliation.status, 'gap_detected');

  // Invalid action returns 400.
  const badPost = await fetch(`${webBase}/api/memory/reconcile`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'invalid' }),
  });
  assert.equal(badPost.status, 400);

  // 3. Explicit POST /api/memory/reconcile { action: 'catchup' }:
  //    Replays ONLY missing recoverable events with ingestMode='backfill', exact sourceEventId & occurredAt, honoring tombstones!
  const catchupRes = await (await fetch(`${webBase}/api/memory/reconcile`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'catchup' }),
  })).json();
  assert.equal(catchupRes.ok, true);
  assert.equal(catchupRes.action, 'catchup');
  assert.equal(catchupRes.replayedCount, 4); // m2_recover, task_rec_1:created, task_rec_1:v2:status:running, task_rec_1:receipt
  assert.equal(catchupRes.tombstonedCount, 1); // m5_replay_tomb rejected by server tombstone!
  assert.equal(catchupRes.failedCount, 0);
  assert.deepEqual(catchupRes.unrecoverableEventIds, ['message:m4_unrec']);
  assert.equal(catchupRes.state.status, 'gaps_remaining');
  assert.equal(catchupRes.state.resolution, 'catchup');
  assert.equal(catchupRes.state.outboundPaused, false);
  assert.deepEqual(new Set(catchupRes.state.tombstonedEventIds), new Set(['message:m3_tomb', 'message:m5_replay_tomb']));

  // Verify exact wire payload sent during catchup!
  assert.equal(fake.calls.syncEvents.length, 1);
  const sentBatch = fake.calls.syncEvents[0];
  assert.equal(sentBatch.ingestMode, 'backfill');
  assert.equal(sentBatch.expectedGen, 'gen_2');
  const sentById = new Map(sentBatch.events.map((e) => [e.sourceEventId, e]));
  assert.deepEqual(
    new Set(sentById.keys()),
    new Set(['message:m2_recover', 'message:m5_replay_tomb', 'task:task_rec_1:created', 'task:task_rec_1:v2:status:running', 'task:task_rec_1:receipt']),
  );
  assert.equal(sentById.get('task:task_rec_1:v2:status:running')?.metadata?.status, 'running');
  assert.equal(sentById.has('message:m1_kept'), false);
  assert.equal(sentById.has('message:m3_tomb'), false);
  assert.equal(sentById.has('message:m4_unrec'), false);
  assert.equal(sentById.get('message:m2_recover')?.occurredAt, '2026-12-21T09:00:00.000Z');
  assert.equal(sentById.get('message:m2_recover')?.body, 'recoverable post-backup message');
  assert.equal(sentById.get('message:m2_recover')?.ingestMode, 'backfill');
  assert.equal(sentById.get('task:task_rec_1:receipt')?.occurredAt, '2026-12-21T09:05:00.000Z');
  assert.equal(sentById.get('task:task_rec_1:receipt')?.body, 'Summary generated and verified');
  assert.equal(fake.state.presentIds.has('message:m2_recover'), true);
  assert.equal(fake.state.presentIds.has('task:task_rec_1:receipt'), true);
  assert.equal(fake.state.presentIds.has('message:m3_tomb'), false);
  assert.equal(fake.state.presentIds.has('message:m5_replay_tomb'), false);

  // stack-doctor still warns while status === 'gaps_remaining', then clears after explicit acknowledgment!
  assert.ok(formatReconciliationWarning(readMemoryReconciliationState(dir))?.includes('gaps_remaining'));
  const ackGaps = await (await fetch(`${webBase}/api/memory/reconcile`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ action: 'accept_rollback' }),
  })).json();
  assert.equal(ackGaps.state.status, 'clean');
  assert.equal(formatReconciliationWarning(readMemoryReconciliationState(dir)), null);
});

test('P1 #8-4: accept_rollback adopts restored baseline without replaying rolled-back events even after an interrupted catchup', async (t) => {
  const dir = makeTmpDir('kith-p1-rollback-');
  const store = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const fake = createFakeMemoryServer({ datasetId: 'ds_rb', epoch: 1, generationId: 'gen_1' });
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    store.close();
    await new Promise((r) => fake.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const client = new MemoryHttpClient({
    baseUrl: `http://127.0.0.1:${fake.server.address().port}`,
    secrets: { get: () => 'tok_sync' },
  });
  const worker = new MemorySyncWorker({
    outbox: store.outbox, client, artifacts: store.artifacts, sourceId: 'kith_local',
  });

  for (const id of ['rb_1', 'rb_2', 'rb_3']) {
    store.messages.append({
      id, sessionId: 's1', scopeId: 'main', role: 'user',
      content: `content ${id}`, createdAt: '2026-12-22T00:00:00.000Z',
    });
  }
  assert.equal((await worker.drainOnce()).acked, 3);
  await worker.pollChangesOnce();

  // Rollback server to gen_2 where only rb_1 exists.
  fake.state.generationId = 'gen_2';
  fake.state.committedSeq = 1;
  fake.state.presentIds = new Set(['message:rb_1']);
  fake.calls.syncEvents.length = 0;

  await worker.pollChangesOnce();
  assert.equal(worker.getStatus().reconciliation.status, 'gap_detected');
  assert.deepEqual(new Set(worker.getStatus().reconciliation.missingEventIds), new Set(['message:rb_2', 'message:rb_3']));

  // Simulate an interrupted/failed catchup (HTTP 503), leaving requeued backfill rows pending.
  fake.state.failSyncEventsStatus = 503;
  const failedCatchup = await worker.reconcile('catchup');
  assert.equal(failedCatchup.ok, false);
  assert.equal(failedCatchup.state.status, 'gap_detected');
  assert.equal(failedCatchup.failedCount, 2);

  // Operator switches decision to accept_rollback -> clears gap, discards requeued backfill rows, never replays rb_2/rb_3!
  fake.state.failSyncEventsStatus = 0;
  fake.calls.syncEvents.length = 0;
  const rb = await worker.reconcile('accept_rollback');
  assert.equal(rb.ok, true);
  assert.equal(rb.action, 'accept_rollback');
  assert.equal(rb.state.status, 'clean');
  assert.equal(rb.state.resolution, 'accept_rollback');
  assert.equal(rb.state.outboundPaused, false);

  // Subsequent drain does NOT replay rb_2 or rb_3; new event rb_after syncs cleanly!
  const emptyDrain = await worker.drainOnce();
  assert.equal(emptyDrain.claimed, 0);
  assert.equal(fake.calls.syncEvents.length, 0);

  store.messages.append({
    id: 'rb_after', sessionId: 's1', scopeId: 'main', role: 'user',
    content: 'new post-rollback message', createdAt: '2026-12-23T00:00:00.000Z',
  });
  const afterDrain = await worker.drainOnce();
  assert.equal(afterDrain.acked, 1);
  assert.equal(fake.state.presentIds.has('message:rb_after'), true);
  assert.equal(fake.state.presentIds.has('message:rb_2'), false);
  assert.equal(fake.state.presentIds.has('message:rb_3'), false);
});

test('P1 #8-5: checkEvents chunks confirmed events at <= 500 per request and returns null gracefully on 404 from older servers', async (t) => {
  const dir = makeTmpDir('kith-p1-chunk-');
  const dbPath = path.join(dir, 'kith.db');
  const store = createSqliteStorage(dbPath, dir);
  const fake = createFakeMemoryServer({ datasetId: 'ds_chunk', epoch: 1, generationId: 'gen_1', committedSeq: 520 });
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    store.close();
    await new Promise((r) => fake.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const client = new MemoryHttpClient({
    baseUrl: `http://127.0.0.1:${fake.server.address().port}`,
    secrets: { get: () => 'tok_sync' },
  });

  // 1. 404 graceful fallback on older server
  fake.state.checkEventsReturns404 = true;
  const fallback = await client.checkEvents({ sourceId: 'kith_local', sourceEventIds: ['message:m1'] });
  assert.equal(fallback, null);

  // 2. Seed 520 acked events and trigger same-dataset restore -> must chunk at <= 500 per POST!
  fake.state.checkEventsReturns404 = false;
  fake.calls.checkEvents.length = 0;
  store.outbox.setLineageState({ datasetId: 'ds_chunk', epoch: 1, generationId: 'gen_1', cursorSeq: 520 });
  const raw = new DatabaseSync(dbPath);
  raw.exec('BEGIN IMMEDIATE;');
  const insMsg = raw.prepare(
    `INSERT INTO messages (id, session_id, scope_id, role, content, created_at) VALUES (?, 's1', 'main', 'user', ?, '2026-12-20T00:00:00.000Z')`
  );
  const insOut = raw.prepare(
    `INSERT INTO memory_outbox (source_event_id, entity_kind, entity_id, payload_json, attachments_json, status, attempts, created_at, acked_at, sensitivity)
     VALUES (?, 'message', ?, ?, '[]', 'acked', 0, '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:01.000Z', 'private')`
  );
  for (let i = 1; i <= 520; i += 1) {
    const id = `mc_${i}`;
    insMsg.run(id, `body ${i}`);
    insOut.run(
      `message:${id}`, id,
      JSON.stringify({ sourceEventId: `message:${id}`, kind: 'chat.user', actor: 'user', occurredAt: '2026-12-20T00:00:00.000Z', scrubbed: true }),
    );
    if (i <= 518) fake.state.presentIds.add(`message:${id}`);
  }
  raw.exec('COMMIT;');
  raw.close();

  const worker = new MemorySyncWorker({
    outbox: store.outbox, client, artifacts: store.artifacts, sourceId: 'kith_local',
  });
  fake.state.generationId = 'gen_2';
  fake.state.committedSeq = 518;

  await worker.pollChangesOnce();
  assert.equal(fake.calls.checkEvents.length, 2);
  assert.equal(fake.calls.checkEvents[0].items.length, 500);
  assert.equal(fake.calls.checkEvents[1].items.length, 20);
  assert.ok(fake.calls.checkEvents.every((c) => c.sourceEventIds === undefined && c.items.length <= 500));

  const status = worker.getStatus();
  assert.equal(status.reconciliation.status, 'gap_detected');
  assert.deepEqual(new Set(status.reconciliation.missingEventIds), new Set(['message:mc_519', 'message:mc_520']));

  // All 2 missing events are recoverable -> catchup transitions all the way to 'clean'!
  const catchup = await worker.reconcile('catchup');
  assert.equal(catchup.ok, true);
  assert.equal(catchup.replayedCount, 2);
  assert.equal(catchup.state.status, 'clean');
  assert.equal(catchup.state.resolution, 'catchup');
  assert.equal(catchup.state.outboundPaused, false);
});

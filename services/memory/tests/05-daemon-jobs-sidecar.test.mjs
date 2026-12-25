import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuthStore } from '../dist/auth-store.js';
import { startMemoryDaemon } from '../dist/daemon.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { MemoryQueryEngine } from '../dist/query.js';
import { HindsightHttpAdapter } from '../dist/sidecar.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function rpc(baseUrl, token, method, params, id = 1) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return res.json();
}

function startMockHindsight() {
  const docs = new Map();
  const createdBanks = new Set();
  const leakedObservations = new Map();
  let leakNextDelete = false;
  let bankDeleteCount = 0;

  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;
    const send = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    const memMatch = /^\/v1\/default\/banks\/([^/]+)\/memories$/.exec(p);
    if (req.method === 'POST' && memMatch) {
      const bankId = decodeURIComponent(memMatch[1]);
      for (const [idx, item] of (body.items ?? []).entries()) {
        if (item.metadata && typeof item.metadata === 'object') {
          for (const [mk, mv] of Object.entries(item.metadata)) {
            if (typeof mv !== 'string') {
              return send(422, { detail: [{ type: 'string_type', loc: ['body', 'items', idx, 'metadata', mk] }] });
            }
          }
        }
        docs.set(item.document_id, { ...item, bankId });
      }
      createdBanks.add(bankId);
      return send(200, { ok: true, count: (body.items ?? []).length });
    }
    const recallMatch = /^\/v1\/default\/banks\/([^/]+)\/memories\/recall$/.exec(p);
    if (req.method === 'POST' && recallMatch) {
      const bankId = decodeURIComponent(recallMatch[1]);
      if (!createdBanks.has(bankId)) return send(404, { detail: `Bank '${bankId}' not found` });
      if ('limit' in body) return send(400, { error: 'Unexpected deprecated limit param' });
      if (typeof body.max_tokens !== 'number') return send(400, { error: 'Missing max_tokens' });
      const q = String(body.query ?? '').toLowerCase();
      const results = [];
      for (const item of docs.values()) {
        if (!q || String(item.content).toLowerCase().includes(q) || String(item.document_id).toLowerCase().includes(q)) {
          results.push({ document_id: item.document_id, content: item.content, metadata: item.metadata, scores: { final: 0.91, semantic: 0.9, keyword: 0.8 } });
        }
      }
      for (const obs of leakedObservations.values()) {
        if (!q || obs.content.toLowerCase().includes(q) || obs.source_id.toLowerCase().includes(q)) {
          results.push({ id: obs.id, content: obs.content, source_fact_ids: [obs.source_id], metadata: { derived_from: JSON.stringify([obs.source_id]) }, scores: { final: 0.8 } });
        }
      }
      return send(200, { results });
    }
    const reflectMatch = /^\/v1\/default\/banks\/([^/]+)\/reflect$/.exec(p);
    if (req.method === 'POST' && reflectMatch) {
      const bankId = decodeURIComponent(reflectMatch[1]);
      if (!createdBanks.has(bankId)) return send(404, { detail: `Bank '${bankId}' not found` });
      if ('max_chars' in body) return send(400, { error: 'Unexpected deprecated max_chars param' });
      if (!body.include?.facts || typeof body.max_tokens !== 'number') return send(400, { error: 'Missing include.facts or max_tokens' });
      const memories = body.query.includes('leak')
        ? [{ id: 'hs-uuid-leak', metadata: { target_id: 'unauthorized_secret_id' } }]
        : [...docs.values()].map((d, i) => ({ id: `hs-uuid-${i}`, document_id: d.document_id, metadata: d.metadata }));
      return send(200, { text: `Hindsight synthesis for: ${body.query}`, based_on: { memories, mental_models: [], directives: [] } });
    }
    const docMatch = /^\/v1\/default\/banks\/([^/]+)\/documents\/([^/]+)$/.exec(p);
    if (docMatch) {
      const docId = decodeURIComponent(docMatch[2]);
      if (req.method === 'GET') {
        return docs.has(docId) ? send(200, docs.get(docId)) : send(404, { error: 'Not found' });
      }
      if (req.method === 'DELETE') {
        const existed = docs.get(docId);
        docs.delete(docId);
        if (leakNextDelete && existed) {
          const targetId = existed.metadata?.target_id ?? docId;
          leakedObservations.set(`obs_${docId}`, {
            id: `obs_${docId}`,
            source_id: targetId,
            content: `derived residual observation from ${targetId}`,
          });
          leakNextDelete = false;
        }
        return existed ? send(200, { ok: true }) : send(404, { error: 'Not found' });
      }
    }
    const bankMatch = /^\/v1\/default\/banks\/([^/]+)$/.exec(p);
    if (req.method === 'DELETE' && bankMatch) {
      const bankId = decodeURIComponent(bankMatch[1]);
      docs.clear();
      createdBanks.delete(bankId);
      leakedObservations.clear();
      bankDeleteCount += 1;
      return send(200, { ok: true });
    }
    send(404, { error: 'Unknown route' });
  });

  return {
    server: srv,
    docs,
    leakedObservations,
    setLeakNextDelete: (v) => { leakNextDelete = v; },
    getBankDeleteCount: () => bankDeleteCount,
  };
}

test('AuthStore persists only SHA-256 hashes with 0600 mode and supports revocation', () => {
  const dir = tmpDir('kith-mem-auth-');
  try {
    const store = new AuthStore(dir);
    assert.equal(fs.existsSync(store.filePath), true);
    const mode = fs.statSync(store.filePath).mode & 0o777;
    assert.equal(mode, 0o600);

    const issued = store.issueToken({ ownerId: 'o1', role: 'supervisor-reader' }, 'test-sup');
    const rawJson = fs.readFileSync(store.filePath, 'utf8');
    assert.equal(rawJson.includes(issued.token), false, 'plaintext token must NEVER be persisted');
    assert.equal(rawJson.includes('tokenHash'), true);

    const list = store.listTokens();
    assert.equal(list.length, 1);
    assert.equal(list[0].tokenPrefix, issued.tokenPrefix);
    assert.equal('tokenHash' in list[0], false, 'listTokens must not expose tokenHash');
    assert.equal('token' in list[0], false, 'listTokens must not expose plaintext token');

    assert.deepEqual(store.resolveBearer(`Bearer ${issued.token}`), { ownerId: 'o1', role: 'supervisor-reader' });
    assert.equal(store.resolveBearer('Bearer wrong_token'), null);

    // Reload from disk and revoke.
    const reloaded = new AuthStore(dir);
    assert.equal(reloaded.resolveBearer(`Bearer ${issued.token}`)?.ownerId, 'o1');
    assert.equal(reloaded.revokeToken(issued.id), true);
    assert.equal(reloaded.resolveBearer(`Bearer ${issued.token}`), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Daemon lease lock, graceful shutdown, external tombstone backup, cursor pagination, reflect, and MCP -32602', async () => {
  const dir = tmpDir('kith-mem-daemon-');
  const tombBackup = path.join(dir, 'external', 'tombstones.jsonl');
  const owner = 'owner_d';
  const daemon = await startMemoryDaemon({ dataDir: dir, port: 0, tombstoneBackupPath: tombBackup, pollIntervalMs: 5000, registerSignalHandlers: false });
  try {
    // Second daemon must be rejected by exclusive lease.
    await assert.rejects(
      () => startMemoryDaemon({ dataDir: dir, port: 0, registerSignalHandlers: false }),
      (err) => err.code === 'LEASE_HELD'
    );

    const supTok = daemon.authStore.issueToken({ ownerId: owner, role: 'supervisor-reader' }).token;
    const workerTok = daemon.authStore.issueToken({ ownerId: owner, role: 'work-scoped-reader', workId: 'ws:a' }).token;
    const discTok = daemon.authStore.issueToken({ ownerId: owner, role: 'work-scoped-reader', workId: 'ws:discovery', restrictedNoPrivate: true }).token;
    const mutTok = daemon.authStore.issueToken({ ownerId: owner, role: 'mutator' }).token;

    const health = await (await fetch(`${daemon.url}/v1/health`, { headers: { Authorization: `Bearer ${supTok}` } })).json();
    assert.equal(health.ok, true);

    // Seed 7 events (including identical occurredAt timestamps for deterministic tie-breaking).
    const evInputs = Array.from({ length: 7 }, (_, i) => ({
      sourceEventId: `tl:${i + 1}`,
      kind: 'user_message',
      actor: 'user',
      body: `时间线测试记录 ${i + 1} 部署策略`,
      occurredAt: i < 3 ? '2026-12-25T10:00:00.000Z' : `2026-12-25T10:0${i}:00.000Z`,
      context: { workId: i === 6 ? 'ws:b' : 'ws:a' },
    }));
    const appended = daemon.store.appendEvents(owner, 'kith_1', evInputs);
    assert.equal(appended.length, 7);

    // Timeline snapshot-bound cursor pagination across all pages.
    const seenIds = [];
    let cursor = undefined;
    let snapshotSeq = undefined;
    let pages = 0;
    while (true) {
      const res = await rpc(daemon.url, supTok, 'tools/call', {
        name: 'memory_timeline',
        arguments: { order: 'desc', limit: 2, ...(cursor ? { cursor } : {}) },
      });
      const body = JSON.parse(res.result.content[0].text);
      if (pages === 0) {
        snapshotSeq = body.snapshotSeq;
        // Inject a new event AFTER page 1 — snapshot binding must exclude it from subsequent pages!
        daemon.store.appendEvents(owner, 'kith_1', [{
          sourceEventId: 'tl:after-snap',
          kind: 'user_message',
          actor: 'user',
          body: '快照之后写入的新事件',
          occurredAt: '2026-12-25T11:00:00.000Z',
          context: { workId: 'ws:a' },
        }]);
      } else {
        assert.equal(body.snapshotSeq, snapshotSeq);
      }
      for (const e of body.events) seenIds.push(e.eventId);
      pages += 1;
      if (!body.nextCursor) break;
      cursor = body.nextCursor;
      assert.ok(pages < 10, 'pagination loop safeguard');
    }
    assert.equal(seenIds.length, 7, 'zero skips across snapshot pages');
    assert.equal(new Set(seenIds).size, 7, 'zero duplicates across snapshot pages');

    // Tampered cursor and mismatched filter cursor rejected with 400 INVALID_CURSOR.
    assert.throws(
      () => daemon.query.timeline({ cursor: 'not-valid-base64-json' }, { ownerId: owner, role: 'supervisor-reader' }),
      (err) => err.code === 'INVALID_CURSOR' && err.statusCode === 400
    );
    const page1 = daemon.query.timeline({ order: 'desc', limit: 2 }, { ownerId: owner, role: 'supervisor-reader' });
    assert.ok(page1.nextCursor);
    assert.throws(
      () => daemon.query.timeline({ order: 'asc', limit: 2, cursor: page1.nextCursor }, { ownerId: owner, role: 'supervisor-reader' }),
      (err) => err.code === 'INVALID_CURSOR' && err.statusCode === 400
    );

    // memory_reflect: cited synthesis, basis model_inferred, saved: false; denied for workers & restricted.
    const refl = await rpc(daemon.url, supTok, 'tools/call', { name: 'memory_reflect', arguments: { query: '部署策略' } });
    const reflBody = JSON.parse(refl.result.content[0].text);
    assert.equal(reflBody.basis, 'model_inferred');
    assert.equal(reflBody.saved, false);
    assert.ok(reflBody.citations.length >= 1);
    assert.equal(daemon.store.db.prepare('SELECT COUNT(*) AS c FROM memories').get().c, 0, 'reflect must never persist memories');

    const workerRefl = await rpc(daemon.url, workerTok, 'tools/call', { name: 'memory_reflect', arguments: { query: '部署策略' } });
    assert.ok(workerRefl.error, 'worker must be denied memory_reflect');
    const discRefl = await rpc(daemon.url, discTok, 'tools/call', { name: 'memory_reflect', arguments: { query: '部署策略' } });
    assert.ok(discRefl.error, 'restricted token must be denied memory_reflect');

    // Strict MCP -32602 parameter validation.
    const badRecall = await rpc(daemon.url, supTok, 'tools/call', { name: 'memory_recall', arguments: {} });
    assert.equal(badRecall.error.code, -32602);
    const badSource = await rpc(daemon.url, supTok, 'tools/call', { name: 'memory_source', arguments: { target_kind: 'invalid', target_id: 'e1' } });
    assert.equal(badSource.error.code, -32602);
    const badForget = await rpc(daemon.url, mutTok, 'tools/call', { name: 'memory_forget', arguments: { target_kind: 'event', target_id: appended[0].eventId } });
    assert.equal(badForget.error.code, -32602);
    const badTimeline = await rpc(daemon.url, supTok, 'tools/call', { name: 'memory_timeline', arguments: { limit: 'ten' } });
    assert.equal(badTimeline.error.code, -32602);

    // memory_forget automatically writes external tombstone backup file.
    const forgetRes = await rpc(daemon.url, mutTok, 'tools/call', {
      name: 'memory_forget',
      arguments: { target_kind: 'event', target_id: appended[0].eventId, operation_id: 'op_backup_1' },
    });
    const forgetBody = JSON.parse(forgetRes.result.content[0].text);
    assert.equal(forgetBody.tombstoneHashes.length, 1);
    assert.equal(fs.existsSync(tombBackup), true);
    const tombLines = fs.readFileSync(tombBackup, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(tombLines.some((t) => t.key_hash === forgetBody.tombstoneHashes[0]));

    await daemon.stop();
    // Re-acquiring lease after graceful stop must succeed!
    const daemon2 = await startMemoryDaemon({ dataDir: dir, port: 0, registerSignalHandlers: false });
    await daemon2.stop();
  } finally {
    try { await daemon.stop(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Job worker monotonic watermarks, dead-letter isolation, and Hindsight residual quarantine + rebuild recovery', async () => {
  const dir = tmpDir('kith-mem-sidecar-');
  const mock = startMockHindsight();
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mock.server.address().port}`;
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_sc';

  try {
    // Part A: monotonic watermark advancement (never skip lower-seq pending/failed job).
    let failEventId = null;
    const flakyAdapter = {
      name: 'flaky',
      async ingest(_o, item) {
        if (item.targetId === failEventId) throw new Error('transient failure');
        return { docId: `event:${item.targetId}` };
      },
      async recall() { return []; },
      async reflect() { return null; },
      async remove() {},
      async verifyRemoval() { return { clean: true, residualIds: [] }; },
      async rebuildBank(_o, items) { return { rebuiltCount: items.length }; },
    };
    const [e1, e2, e3] = store.appendEvents(owner, 'kith_1', [
      { sourceEventId: 'm:1', kind: 'user_message', actor: 'user', body: '第一条消息', occurredAt: '2026-12-25T09:00:00Z' },
      { sourceEventId: 'm:2', kind: 'user_message', actor: 'user', body: '第二条消息', occurredAt: '2026-12-25T09:01:00Z' },
      { sourceEventId: 'm:3', kind: 'user_message', actor: 'user', body: '第三条消息', occurredAt: '2026-12-25T09:02:00Z' },
    ]);
    failEventId = e2.eventId;
    const flakyWorker = new MemoryJobWorker({ store, sidecar: flakyAdapter, maxAttempts: 2, baseBackoffMs: 5000 });
    const t1 = await flakyWorker.tick();
    assert.equal(t1.completed, 2);
    assert.equal(t1.retried, 1);
    const stMid = store.getEngineState(owner);
    assert.equal(stMid.indexedThrough, e1.seq, 'must NOT skip failed seq 2');
    assert.equal(stMid.extractedThrough, 0, 'indexing alone must NOT advance extractedThrough');

    // Recover seq 2 and tick in future past backoff.
    failEventId = null;
    const future = new Date(Date.now() + 60_000).toISOString();
    const t2 = await flakyWorker.tick(future);
    assert.equal(t2.completed, 1);
    assert.equal(store.getEngineState(owner).indexedThrough, e3.seq);
    assert.equal(store.getEngineState(owner).extractedThrough, 0, 'indexing alone must NOT advance extractedThrough');

    // Dead-letter isolation after maxAttempts.
    const [e4] = store.appendEvents(owner, 'kith_1', [
      { sourceEventId: 'm:4', kind: 'user_message', actor: 'user', body: '坏任务测试', occurredAt: '2026-12-25T09:03:00Z' },
    ]);
    failEventId = e4.eventId;
    await flakyWorker.tick();
    const deadTick = await flakyWorker.tick(new Date(Date.now() + 120_000).toISOString());
    assert.equal(deadTick.dead, 1);
    assert.equal(store.db.prepare(`SELECT state FROM jobs WHERE target_id = ?`).get(e4.eventId).state, 'dead');

    // Part B: Hindsight HTTP adapter end-to-end (v1.4.1 wire protocol) + residual derived observation -> auto-quarantine -> rebuild recovery.
    const adapter = new HindsightHttpAdapter({ baseUrl: mockUrl, timeoutMs: 2000 });
    assert.deepEqual(await adapter.recall('missing_bank_owner', 'Alpha'), []);
    assert.deepEqual(await adapter.verifyRemoval('missing_bank_owner', 'event', 'e_missing'), { clean: true, residualIds: [] });

    const worker = new MemoryJobWorker({ store, sidecar: adapter, maxAttempts: 3 });
    const [ev] = store.appendEvents(owner, 'kith_1', [
      { sourceEventId: 'hs:1', kind: 'user_message', actor: 'user', body: 'Hindsight 集成验证文档 Alpha', occurredAt: '2026-12-25T09:10:00Z' },
    ]);
    await adapter.ingest(owner, {
      targetKind: 'event', targetId: ev.eventId,
      text: 'Hindsight 集成验证文档 Alpha',
      metadata: { seq: 1, source_event_ids: ['e:1', 'e:2'], ignored: null },
    });
    const recalled = await adapter.recall(owner, 'Alpha');
    const alphaHit = recalled.find((c) => c.targetId === ev.eventId);
    assert.ok(alphaHit);
    assert.equal(alphaHit.score, 0.91);

    // Colon-containing targetId survives parseDocRef and metadata stringification round-trip.
    await adapter.ingest(owner, { targetKind: 'memory', targetId: 'mem:ns:1', revision: 3, text: 'ColonTargetBeta', metadata: { seq: 7 } });
    const colonDoc = mock.docs.get('memory:mem:ns:1:r3');
    assert.equal(colonDoc.metadata.revision, '3');
    assert.equal(colonDoc.metadata.seq, '7');
    const colonHit = (await adapter.recall(owner, 'ColonTargetBeta')).find((c) => c.targetId === 'mem:ns:1');
    assert.ok(colonHit);
    assert.equal(colonHit.revision, 3);
    // Also verify parseDocRef fallback when metadata omits target_kind/target_id/revision.
    const savedMeta = colonDoc.metadata;
    colonDoc.metadata = {};
    const colonRefFallback = (await adapter.recall(owner, 'ColonTargetBeta')).find((c) => c.targetId === 'mem:ns:1');
    assert.deepEqual(colonRefFallback, { targetKind: 'memory', targetId: 'mem:ns:1', revision: 3, score: 0.91, final: 0.91, semantic: 0.9, keyword: 0.8 });
    colonDoc.metadata = savedMeta;
    await adapter.remove(owner, 'memory', 'mem:ns:1', 3);

    // reflect parses based_on.memories and blocks leaked unauthorized citations.
    const safeRefl = await query.reflect({ query: 'Alpha' }, { ownerId: owner, role: 'supervisor-reader' }, adapter);
    assert.equal(safeRefl.summary.includes('Hindsight synthesis'), true);
    const leakedRefl = await query.reflect({ query: 'Alpha leak' }, { ownerId: owner, role: 'supervisor-reader' }, adapter);
    assert.equal(leakedRefl.summary.includes('Hindsight synthesis'), false, 'must reject sidecar synthesis citing unauthorized id');

    // Forget event while mock leaks a derived observation after DELETE -> worker must auto-quarantine!
    mock.setLeakNextDelete(true);
    store.forgetSource(owner, { targetKind: 'event', targetId: ev.eventId, operationId: 'op_hs_forget' });
    const qTick = await worker.tick(new Date(Date.now() + 200_000).toISOString());
    assert.deepEqual(qTick.quarantinedOwners, [owner]);
    assert.equal(store.getEngineState(owner).engineStatus, 'quarantined');
    assert.equal(mock.leakedObservations.size, 1);

    const degradedRecall = query.recall({ query: 'Alpha' }, { ownerId: owner, role: 'supervisor-reader' }, [{ targetKind: 'event', targetId: ev.eventId, score: 1 }]);
    assert.equal(degradedRecall.engineStatus, 'quarantined');
    assert.equal(degradedRecall.degraded, true);
    assert.equal(degradedRecall.items.length, 0);

    // Rebuild bank wipes mock + leaked observations and restores engine_status = 'ok'.
    const rebuilt = await worker.rebuildSidecarBank(owner);
    assert.equal(rebuilt.engineStatus, 'ok');
    assert.equal(mock.getBankDeleteCount(), 1);
    assert.equal(mock.leakedObservations.size, 0);
    assert.equal(store.getEngineState(owner).engineStatus, 'ok');

    // Part C (P1 #6): dead directive job must cap extractedThrough and keep stale-memory suppression active.
    const dirOwner = 'owner_dead_dir';
    const [oldEv] = store.appendEvents(dirOwner, 'kith_1', [
      { sourceEventId: 'd:old', kind: 'chat.user', actor: 'user', body: '允许自动发布到CSDN', occurredAt: '2026-12-01T00:00:00Z', context: { workId: 'main' } },
    ]);
    const permMem = store.createMemory(dirOwner, {
      memoryId: 'mem_perm_csdn', kind: 'preference', subjectKey: 'csdn:pub', subject: 'CSDN发布',
      value: '允许自动发布到CSDN', appliesTo: 'main', basis: 'user_explicit', generatorVersion: 'v1',
      validFrom: '2026-12-01T00:00:00Z', sourceEventIds: [oldEv.eventId],
    });
    const baseSeq = store.currentSeq(dirOwner);
    store.setEngineState(dirOwner, { indexedThrough: baseSeq, extractedThrough: baseSeq, engineStatus: 'ok' });
    const [dirEv] = store.appendEvents(dirOwner, 'kith_1', [
      { sourceEventId: 'd:rev', kind: 'chat.user', actor: 'user', body: '以后不要自动发布到CSDN', occurredAt: '2026-12-25T12:00:00Z', context: { workId: 'main' } },
    ]);
    let failId = dirEv.eventId;
    const dirFlaky = {
      name: 'dir-flaky',
      async ingest(_o, item) {
        if (item.targetId === failId) throw new Error('boom');
        return { docId: `event:${item.targetId}` };
      },
      async recall() { return []; },
      async reflect() { return null; },
      async remove() {},
      async verifyRemoval() { return { clean: true, residualIds: [] }; },
      async rebuildBank(_o, items) { return { rebuiltCount: items.length }; },
    };
    const dirWorker = new MemoryJobWorker({ store, sidecar: dirFlaky, maxAttempts: 1, baseBackoffMs: 100 });
    await dirWorker.tick();
    assert.equal(store.db.prepare(`SELECT state FROM jobs WHERE owner_id = ? AND target_id = ?`).get(dirOwner, dirEv.eventId).state, 'dead');
    assert.ok(store.getEngineState(dirOwner).extractedThrough < dirEv.seq, 'dead directive job must block extractedThrough');
    const dirRecall = query.recall({ query: '自动发布' }, { ownerId: dirOwner, role: 'supervisor-reader' });
    assert.ok(dirRecall.suppressedStaleMemoryIds.includes(permMem.memoryId));
    assert.equal(dirRecall.items.some((i) => i.id === permMem.memoryId), false);

    // Part C2: MCP memory_recall invokes sidecar.recall when sidecar is configured and healthy.
    let sidecarCalls = 0;
    const { buildMcpTools } = await import('../dist/mcp-tools.js');
    const recallTools = buildMcpTools({
      store,
      query,
      sidecar: {
        name: 'probe',
        async ingest() { return { docId: 'x' }; },
        async recall() { sidecarCalls += 1; return []; },
        async reflect() { return null; },
        async remove() {},
        async verifyRemoval() { return { clean: true, residualIds: [] }; },
        async rebuildBank() { return { rebuiltCount: 0 }; },
      },
    });
    await recallTools.find((t) => t.name === 'memory_recall').run({ query: '自动发布' }, { ownerId: dirOwner, role: 'supervisor-reader' });
    assert.equal(sidecarCalls, 1, 'MCP memory_recall must invoke sidecar.recall');

    // Part D (P2 #8): rebuildSidecarBank captures snapshotSeq before scanning so mid-rebuild events are not skipped.
    const raceOwner = 'owner_rebuild_race';
    const [r1] = store.appendEvents(raceOwner, 'kith_1', [
      { sourceEventId: 'rc:1', kind: 'chat.user', actor: 'user', body: '快照前事件', occurredAt: '2026-12-25T13:00:00Z' },
    ]);
    let midEvent = null;
    const raceIndexed = [];
    const raceSidecar = {
      name: 'race-sidecar',
      async ingest(_o, item) { raceIndexed.push(item.targetId); return { docId: item.targetId }; },
      async recall() { return []; },
      async reflect() { return null; },
      async remove() {},
      async verifyRemoval() { return { clean: true, residualIds: [] }; },
      async rebuildBank(_o, items) {
        [midEvent] = store.appendEvents(raceOwner, 'kith_1', [
          { sourceEventId: 'rc:mid', kind: 'chat.user', actor: 'user', body: '重建期间新事件', occurredAt: '2026-12-25T13:01:00Z' },
        ]);
        return { rebuiltCount: items.length };
      },
    };
    const raceWorker = new MemoryJobWorker({ store, sidecar: raceSidecar, maxAttempts: 2 });
    await raceWorker.rebuildSidecarBank(raceOwner);
    assert.ok(midEvent && midEvent.seq > r1.seq);
    assert.equal(store.getEngineState(raceOwner).indexedThrough, r1.seq, 'watermark must stop at snapshotSeq');
    await raceWorker.tick();
    assert.ok(raceIndexed.includes(midEvent.eventId), 'mid-rebuild event must still be indexed');
    assert.equal(store.getEngineState(raceOwner).indexedThrough, midEvent.seq);
  } finally {
    store.close();
    await new Promise((r) => mock.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /v1/admin/rebuild-sidecar enforces admin role, handles disabled sidecar, and rebuilds live daemon bank', async () => {
  const dirNoSc = tmpDir('kith-mem-rebuild-nosc-');
  const dirSc = tmpDir('kith-mem-rebuild-sc-');
  const mock = startMockHindsight();
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mock.server.address().port}`;
  const owner = 'owner_rebuild_http';
  let daemonNoSc = null;
  let daemonSc = null;
  try {
    daemonNoSc = await startMemoryDaemon({ dataDir: dirNoSc, port: 0, pollIntervalMs: 5000, registerSignalHandlers: false });
    const noScSup = daemonNoSc.authStore.issueToken({ ownerId: owner, role: 'supervisor-reader' }).token;
    const noScAdmin = daemonNoSc.authStore.issueToken({ ownerId: owner, role: 'admin' }).token;

    const r403NoSc = await fetch(`${daemonNoSc.url}/v1/admin/rebuild-sidecar`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${noScSup}` },
    });
    assert.equal(r403NoSc.status, 403);

    const r400NoSc = await fetch(`${daemonNoSc.url}/v1/admin/rebuild-sidecar`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${noScAdmin}` },
    });
    assert.equal(r400NoSc.status, 400);
    const b400 = await r400NoSc.json();
    assert.equal(b400.code, 'SIDECAR_DISABLED');
    await daemonNoSc.stop();
    daemonNoSc = null;

    daemonSc = await startMemoryDaemon({ dataDir: dirSc, port: 0, sidecarUrl: mockUrl, pollIntervalMs: 5000, registerSignalHandlers: false });
    const supTok = daemonSc.authStore.issueToken({ ownerId: owner, role: 'supervisor-reader' }).token;
    const adminTok = daemonSc.authStore.issueToken({ ownerId: owner, role: 'admin' }).token;
    daemonSc.store.appendEvents(owner, 'kith_1', [
      { sourceEventId: 'rb:1', kind: 'chat.user', actor: 'user', body: '管理员重建测试事件', occurredAt: '2026-12-25T15:00:00Z' },
    ]);

    const r403 = await fetch(`${daemonSc.url}/v1/admin/rebuild-sidecar`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${supTok}` },
    });
    assert.equal(r403.status, 403);

    const r200 = await fetch(`${daemonSc.url}/v1/admin/rebuild-sidecar`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminTok}` },
    });
    assert.equal(r200.status, 200);
    const b200 = await r200.json();
    assert.equal(b200.ok, true);
    assert.ok(b200.rebuiltCount >= 1);
    assert.equal(b200.engineStatus, 'ok');
    assert.equal(mock.getBankDeleteCount(), 1);

    const health = await (await fetch(`${daemonSc.url}/v1/health`, { headers: { Authorization: `Bearer ${supTok}` } })).json();
    assert.equal(health.engineStatus, 'ok');
    assert.equal(health.indexLagSeq, 0);
    assert.equal(health.indexedThrough, health.committedSeq);
  } finally {
    try { if (daemonNoSc) await daemonNoSc.stop(); } catch {}
    try { if (daemonSc) await daemonSc.stop(); } catch {}
    await new Promise((r) => mock.server.close(r));
    fs.rmSync(dirNoSc, { recursive: true, force: true });
    fs.rmSync(dirSc, { recursive: true, force: true });
  }
});

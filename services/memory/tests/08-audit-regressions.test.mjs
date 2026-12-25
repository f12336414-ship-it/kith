import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportArchive, exportTombstoneLog } from '../dist/archive.js';
import { exportTombstoneCheckpoint } from '../dist/archive-helpers.js';
import { listApplicableActiveConstraints, resolveDirectiveTargets } from '../dist/constraints.js';
import { splitExclusionClause } from '../dist/directives.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { buildMcpTools } from '../dist/mcp-tools.js';
import { MemoryQueryEngine } from '../dist/query.js';
import { createMemoryHttpServer } from '../dist/server.js';
import { HindsightHttpAdapter } from '../dist/sidecar.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P0 #1: forgetSource orders remove_memory before remove_event and verifyRemoval matches exact revision', async () => {
  const dir = tmpDir('kith-mem-p0-1-');
  const docs = new Map();
  const mockSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };

    if (req.method === 'POST' && p.endsWith('/memories')) {
      for (const item of body.items ?? []) docs.set(item.document_id, item);
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && p.endsWith('/memories/recall')) {
      const q = String(body.query ?? '');
      const results = [];
      for (const item of docs.values()) {
        const metaStr = JSON.stringify(item.metadata ?? {});
        if (!q || item.document_id.includes(q) || String(item.content).includes(q) || metaStr.includes(q)) {
          results.push({ document_id: item.document_id, content: item.content, metadata: item.metadata, scores: { final: 1.09, semantic: 0.62, keyword: null, reranker: null } });
        }
      }
      return send(200, { results });
    }
    const docMatch = /^\/v1\/default\/banks\/[^/]+\/documents\/([^/]+)$/.exec(p);
    if (docMatch) {
      const docId = decodeURIComponent(docMatch[1]);
      if (req.method === 'GET') return docs.has(docId) ? send(200, docs.get(docId)) : send(404, { error: 'not found' });
      if (req.method === 'DELETE') { docs.delete(docId); return send(200, { ok: true }); }
    }
    return send(404, { error: 'unknown' });
  });
  await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockSrv.address().port}`;
  const store = new MemoryCoreStore(dir);
  const adapter = new HindsightHttpAdapter({ baseUrl: mockUrl, timeoutMs: 2000 });
  const worker = new MemoryJobWorker({ store, sidecar: adapter, maxAttempts: 3 });
  const owner = 'owner_p0_1';

  try {
    const [e1, e2] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 'drv:1', kind: 'chat.user', actor: 'user', body: '初始策略 A', occurredAt: '2026-12-01T00:00:00Z' },
      { sourceEventId: 'drv:2', kind: 'chat.user', actor: 'user', body: '更新策略 B', occurredAt: '2026-12-02T00:00:00Z' },
    ]);
    const m1 = store.createMemory(owner, {
      memoryId: 'mem_multi_rev', kind: 'preference', subjectKey: 'pref:k', subject: '策略', value: 'A',
      appliesTo: 'global', basis: 'user_explicit', generatorVersion: 'v1', validFrom: '2026-12-01T00:00:00Z', sourceEventIds: [e1.eventId],
    });
    const m2 = store.correctMemory(owner, {
      memoryId: m1.memoryId, expectedRevision: 1, value: 'B', basis: 'user_explicit',
      effectiveFrom: '2026-12-02T00:00:00Z', sourceEventIds: [e2.eventId],
    });
    await worker.tick();
    assert.ok(docs.has(`memory:${m1.memoryId}:r1`));
    assert.ok(docs.has(`memory:${m2.memoryId}:r2`));

    // Forget e2 -> revokes r2 only; surviving r1 and e1 must NOT trigger false quarantine.
    store.forgetSource(owner, { targetKind: 'event', targetId: e2.eventId, operationId: 'op_fg_e2' });
    const queuedActions = store.db.prepare(`SELECT action FROM jobs WHERE owner_id = ? AND state = 'pending' ORDER BY rowid ASC`).all(owner).map((r) => r.action);
    assert.deepEqual(queuedActions, ['remove_memory', 'remove_event']);

    const tick = await worker.tick();
    assert.deepEqual(tick.quarantinedOwners, []);
    assert.equal(store.getEngineState(owner).engineStatus, 'ok');
    assert.equal(docs.has(`event:${e2.eventId}`), false);
    assert.equal(docs.has(`memory:${m2.memoryId}:r2`), false);
    assert.equal(docs.has(`memory:${m1.memoryId}:r1`), true);
    assert.equal(docs.has(`event:${e1.eventId}`), true);

    // Direct verifyRemoval on r2 ignores surviving r1, yet flags an actual residual r2 doc.
    assert.equal((await adapter.verifyRemoval(owner, 'memory', m1.memoryId, 2)).clean, true);
    docs.set(`memory:${m1.memoryId}:r2`, { document_id: `memory:${m1.memoryId}:r2`, content: 'leaked', metadata: { target_id: m1.memoryId, revision: '2' } });
    assert.equal((await adapter.verifyRemoval(owner, 'memory', m1.memoryId, 2)).clean, false);

    // Worker defers remove_event without burning attempts when a sibling remove_memory job is still pending/failed.
    const [e3] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 'drv:3', kind: 'chat.user', actor: 'user', body: '待延期验证事件', occurredAt: '2026-12-03T00:00:00Z' },
    ]);
    await worker.tick();
    store.enqueueJob(owner, 'event', e3.eventId, null, 'remove_event', new Date().toISOString());
    const m3 = store.createMemory(owner, {
      memoryId: 'mem_defer', kind: 'fact', subjectKey: 'defer:k', subject: 'D', value: 'V',
      appliesTo: 'global', basis: 'user_explicit', generatorVersion: 'v1', validFrom: '2026-12-03T00:00:00Z', sourceEventIds: [e3.eventId],
    });
    const deferFlaky = {
      name: 'defer-flaky',
      async ingest() { return { docId: 'x' }; },
      async recall() { return []; },
      async reflect() { return null; },
      async remove(_o, kind, id, rev) { if (kind === 'memory' && id === m3.memoryId && rev === 1) throw new Error('temp'); },
      async verifyRemoval() { return { clean: false, residualIds: ['should_not_verify_yet'] }; },
      async rebuildBank() { return { rebuiltCount: 0 }; },
    };
    const deferWorker = new MemoryJobWorker({ store, sidecar: deferFlaky, maxAttempts: 3, baseBackoffMs: 1000 });
    store.enqueueJob(owner, 'memory', m3.memoryId, 1, 'remove_memory', new Date().toISOString());
    const dt = await deferWorker.tick();
    assert.deepEqual(dt.quarantinedOwners, []);
    const evJob = store.db.prepare(`SELECT state, attempts FROM jobs WHERE owner_id = ? AND target_id = ? AND action = 'remove_event'`).get(owner, e3.eventId);
    assert.equal(evJob.state, 'pending');
    assert.equal(evJob.attempts, 0);
  } finally {
    store.close();
    await new Promise((r) => mockSrv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 #2: concurrent forgetSource during rebuildSidecarBank never marks new remove_event done', async () => {
  const dir = tmpDir('kith-mem-p0-2-');
  const store = new MemoryCoreStore(dir);
  const owner = 'owner_p0_2';
  const sidecarDocs = new Set();
  try {
    const [e1] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 'rb:fg:1', kind: 'chat.user', actor: 'user', body: '敏感信息不应复活', occurredAt: '2026-12-25T10:00:00Z' },
    ]);
    const sidecar = {
      name: 'race-fg-sidecar',
      async ingest(_o, item) { sidecarDocs.add(`${item.targetKind}:${item.targetId}`); return { docId: item.targetId }; },
      async recall() { return []; },
      async reflect() { return null; },
      async remove(_o, kind, id) { sidecarDocs.delete(`${kind}:${id}`); },
      async verifyRemoval(_o, kind, id) {
        const key = `${kind}:${id}`;
        return { clean: !sidecarDocs.has(key), residualIds: sidecarDocs.has(key) ? [key] : [] };
      },
      async rebuildBank(_o, items) {
        for (const it of items) sidecarDocs.add(`${it.targetKind}:${it.targetId}`);
        // Forget fires mid-rebuild (even within the same millisecond!).
        store.forgetSource(owner, { targetKind: 'event', targetId: e1.eventId, operationId: 'op_mid_rebuild_fg' });
        return { rebuiltCount: items.length };
      },
    };
    const worker = new MemoryJobWorker({ store, sidecar, maxAttempts: 2 });
    await worker.rebuildSidecarBank(owner);

    const rmJob = store.db.prepare(`SELECT state FROM jobs WHERE owner_id = ? AND target_id = ? AND action = 'remove_event'`).get(owner, e1.eventId);
    assert.equal(rmJob.state, 'pending', 'new remove_event created during rebuild must NOT be marked done');
    assert.equal(sidecarDocs.has(`event:${e1.eventId}`), true);

    const t = await worker.tick();
    assert.equal(t.completed, 1);
    assert.equal(sidecarDocs.has(`event:${e1.eventId}`), false, 'forgotten event must be removed on next tick');
    assert.equal(store.getEngineState(owner).engineStatus, 'ok');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #1-#4 & P2 #1: sidecar score gating, FTS5 precedence, body dedup, reflect citations, and degraded flag', async () => {
  const dir = tmpDir('kith-mem-p1-recall-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_p1_r';
  const sup = { ownerId: owner, role: 'supervisor-reader' };
  try {
    const [exactEv, semNoiseEv, semGoodEv, dup1, dup2, dup3] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 'r:exact', kind: 'chat.user', actor: 'user', body: '文章禁止出现的内容红线说明', occurredAt: '2026-12-20T00:00:00Z' },
      { sourceEventId: 'r:noise', kind: 'chat.user', actor: 'user', body: '现在恢复了嘛', occurredAt: '2026-12-21T00:00:00Z' },
      { sourceEventId: 'r:sem', kind: 'chat.user', actor: 'user', body: '部署上线必须走灰度观察窗口', occurredAt: '2026-12-22T00:00:00Z' },
      { sourceEventId: 'r:dup1', kind: 'task.created', actor: 'x-ops', body: '执行 x-ops 例行监测工作。', occurredAt: '2026-12-20T01:00:00Z' },
      { sourceEventId: 'r:dup2', kind: 'task.created', actor: 'x-ops', body: '执行  x-ops 例行监测工作。', occurredAt: '2026-12-24T01:00:00Z' },
      { sourceEventId: 'r:dup3', kind: 'task.created', actor: 'x-ops', body: '执行 x-ops 例行监测工作。', occurredAt: '2026-12-22T01:00:00Z' },
    ]);
    store.setEngineState(owner, { indexedThrough: store.currentSeq(owner), extractedThrough: store.currentSeq(owner), engineStatus: 'ok' });

    // Low-relevance noise (semantic=0.41, keyword=null, reranker=null, final=1.09) is gated out; exact FTS5 ranks above semantic-only.
    const res = query.recall({ query: '红线', limit: 5 }, sup, [
      { targetKind: 'event', targetId: semNoiseEv.eventId, score: 1.09, final: 1.09, semantic: 0.41, keyword: null, reranker: null },
      { targetKind: 'event', targetId: semGoodEv.eventId, score: 0.90, final: 0.90, semantic: 0.52, keyword: null, reranker: null },
    ]);
    assert.equal(res.items[0].id, exactEv.eventId, 'exact FTS5 match must rank first');
    assert.equal(res.items.some((i) => i.id === semNoiseEv.eventId), false, 'low-similarity semantic noise must be gated out');
    assert.equal(res.items.some((i) => i.id === semGoodEv.eventId), true, 'high-similarity candidate passes gate');

    // Legacy mock candidate carrying only plain `score` passes through.
    const legacy = query.recall({ query: '无关查询词xyz' }, sup, [{ targetKind: 'event', targetId: semNoiseEv.eventId, score: 0.77 }]);
    assert.equal(legacy.items.length, 1);

    // Reranker overrides semantic/keyword ranking when present.
    const reranked = query.recall({ query: '无关查询词xyz' }, sup, [
      { targetKind: 'event', targetId: semNoiseEv.eventId, score: 1.1, final: 1.1, semantic: 0.9, keyword: 5, reranker: 0.1 },
      { targetKind: 'event', targetId: semGoodEv.eventId, score: 0.4, final: 0.4, semantic: 0.3, keyword: null, reranker: 0.95 },
    ]);
    assert.equal(reranked.items[0].id, semGoodEv.eventId);

    // Duplicate normalized bodies collapse keeping newest occurredAt.
    const dedup = query.recall({ query: 'x-ops', limit: 10 }, sup);
    const dupHits = dedup.items.filter((i) => [dup1.eventId, dup2.eventId, dup3.eventId].includes(i.id));
    assert.equal(dupHits.length, 1);
    assert.equal(dupHits[0].id, dup2.eventId, 'must retain newest duplicate event');

    // memory_reflect fetches sidecar.recall candidates and returns citations on semantic paraphrase queries.
    const semanticSidecar = {
      name: 'sem-mock',
      async ingest() { return { docId: 'x' }; },
      async recall() {
        return [{ targetKind: 'event', targetId: semGoodEv.eventId, score: 1.09, final: 1.09, semantic: 0.56, keyword: null, reranker: null }];
      },
      async reflect() { return { text: '灰度上线策略引用。', citedIds: [semGoodEv.eventId] }; },
      async remove() {},
      async verifyRemoval() { return { clean: true, residualIds: [] }; },
      async rebuildBank() { return { rebuiltCount: 0 }; },
    };
    const refl = await query.reflect({ query: '发布风险控制流程' }, sup, semanticSidecar);
    assert.equal(refl.citations.length, 1);
    assert.equal(refl.citations[0].id, semGoodEv.eventId);
    assert.equal(refl.summary, '灰度上线策略引用。');
    assert.equal(refl.degraded, false);

    // Sidecar recall error sets degraded: true on both memory_recall and memory_reflect.
    const brokenSidecar = { ...semanticSidecar, async recall() { throw new Error('down'); } };
    const tools = buildMcpTools({ store, query, sidecar: brokenSidecar });
    const mcpRecall = await tools.find((t) => t.name === 'memory_recall').run({ query: '红线' }, sup);
    assert.equal(mcpRecall.degraded, true);
    const reflDown = await query.reflect({ query: '红线' }, sup, brokenSidecar);
    assert.equal(reflDown.degraded, true);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #5 & #6: Chinese multi-scope exclusion spaces and global ban preserved in unextracted tail', () => {
  const dir = tmpDir('kith-mem-p1-dir-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_p1_d';
  try {
    store.registerWork(owner, 'ws:csdn-ops', 'csdn-ops', 'CSDN');
    store.registerWork(owner, 'ws:juejin-ops', 'juejin-ops', '掘金');
    store.registerWork(owner, 'ws:x-ops', 'x-ops', 'X');

    assert.equal(splitExclusionClause('除了 CSDN 和掘金以外，其他所有平台禁止自动发布').excludedText, 'CSDN 和掘金');
    assert.equal(splitExclusionClause('除了 X 和 CSDN，其他平台都禁止自动发布').excludedText, 'X 和 CSDN');

    const t1 = resolveDirectiveTargets(store.db, owner, 'main', '除了 CSDN 和掘金以外，其他所有平台禁止自动发布');
    assert.deepEqual(t1.targets, ['global']);
    assert.deepEqual(t1.excludedScopes.sort(), ['ws:csdn-ops', 'ws:juejin-ops']);

    const t2 = resolveDirectiveTargets(store.db, owner, 'main', '除了 X 和 CSDN，其他平台都禁止自动发布');
    assert.deepEqual(t2.excludedScopes.sort(), ['ws:csdn-ops', 'ws:x-ops']);

    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'ex:1', kind: 'chat.user', actor: 'user', body: '除了 CSDN 和掘金以外，其他所有平台禁止自动发布', occurredAt: '2026-12-01T00:00:00Z', context: { workId: 'main' } },
    ]);
    assert.equal(listApplicableActiveConstraints(store, owner, { ownerId: owner, role: 'work-scoped-reader', workId: 'ws:juejin-ops' }).length, 0);
    assert.equal(listApplicableActiveConstraints(store, owner, { ownerId: owner, role: 'work-scoped-reader', workId: 'ws:x-ops' }).length, 1);

    // Unextracted tail: newer work-specific allow must NOT suppress older global ban when workHint is omitted.
    const owner2 = 'owner_p1_tail';
    const [globalBan, csdnAllow] = store.appendEvents(owner2, 'kith', [
      { sourceEventId: 't:gban', kind: 'chat.user', actor: 'user', body: '所有平台严禁自动发布文章', occurredAt: '2026-12-02T00:00:00Z', context: { workId: 'global' } },
      { sourceEventId: 't:callow', kind: 'chat.user', actor: 'user', body: 'CSDN 允许自动发布文章', occurredAt: '2026-12-02T00:05:00Z', context: { workId: 'ws:csdn-ops' } },
    ]);
    const supRes = query.recall({ query: '发布' }, { ownerId: owner2, role: 'supervisor-reader' });
    const unextIds = supRes.recentUnextractedEvents.map((e) => e.id);
    assert.ok(unextIds.includes(globalBan.eventId), 'older global ban must remain visible in unextracted tail');
    assert.ok(unextIds.includes(csdnAllow.eventId));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #7: CLI import validates --tombstone-checkpoint and rejects stale tombstone log', async () => {
  const dir = tmpDir('kith-mem-p1-cli-');
  const arcDir = tmpDir('kith-mem-p1-cli-arc-');
  const restoreBad = tmpDir('kith-mem-p1-cli-bad-');
  const restoreGood = tmpDir('kith-mem-p1-cli-good-');
  const staleTomb = path.join(dir, 'stale.jsonl');
  const freshTomb = path.join(dir, 'fresh.jsonl');
  const cpPath = path.join(dir, 'tombstones.checkpoint.json');
  const store = new MemoryCoreStore(dir);
  const owner = 'owner_cli_cp';
  try {
    const [e1] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 'cp:1', kind: 'chat.user', actor: 'user', body: '待遗忘记录', occurredAt: '2026-12-01T00:00:00Z' },
    ]);
    await exportArchive(store, arcDir);
    exportTombstoneLog(store, staleTomb);
    store.forgetSource(owner, { targetKind: 'event', targetId: e1.eventId, operationId: 'op_cli_cp' });
    exportTombstoneLog(store, freshTomb);
    exportTombstoneCheckpoint(store, cpPath);
    store.close();

    const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/cli.js');
    assert.throws(() => execFileSync(process.execPath, [cliPath, 'import', arcDir, restoreBad, '--tombstones', staleTomb, '--tombstone-checkpoint', cpPath], { stdio: 'pipe' }));
    const out = JSON.parse(execFileSync(process.execPath, [cliPath, 'import', arcDir, restoreGood, '--tombstones', freshTomb, '--tombstone-checkpoint', cpPath], { encoding: 'utf8' }));
    assert.equal(out.ok, true);
    assert.ok(out.suppressedTombstones >= 1);
  } finally {
    try { store.close(); } catch {}
    for (const d of [dir, arcDir, restoreBad, restoreGood]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('P1 #8 & P2 #6: HTTP server validates JSON, admin paths, sync event shape, query ints, and Host port range', async () => {
  const dir = tmpDir('kith-mem-p1-http-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_http_val';
  const tokens = new Map([
    ['tok_sync', { ownerId: owner, role: 'sync-writer', sourceId: 'kith' }],
    ['tok_admin', { ownerId: owner, role: 'admin' }],
  ]);
  const srv = createMemoryHttpServer({ store, query, tokens });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const undefPath = path.resolve('undefined');
  const undefExisted = fs.existsSync(undefPath);

  const rawRequest = (method, reqPath, headers, body) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: srv.address().port, path: reqPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

  try {
    // Malformed JSON -> 400 INVALID_JSON
    const badJsonSync = await rawRequest('POST', '/v1/sync/events', { Authorization: 'Bearer tok_sync', 'Content-Type': 'application/json' }, '{bad');
    assert.equal(badJsonSync.status, 400);
    assert.equal(JSON.parse(badJsonSync.body).code, 'INVALID_JSON');

    // JSON null & [] -> 400 INVALID_JSON
    for (const payload of ['null', '[]']) {
      const rMcp = await rawRequest('POST', '/mcp', { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' }, payload);
      assert.equal(rMcp.status, 400);
      const rSync = await rawRequest('POST', '/v1/sync/events', { Authorization: 'Bearer tok_sync', 'Content-Type': 'application/json' }, payload);
      assert.equal(rSync.status, 400);
    }

    // Invalid events item / non-array events -> 400
    const badEv = await fetch(`${base}/v1/sync/events`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_sync', 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{}] }),
    });
    assert.equal(badEv.status, 400);
    const nonArrEv = await fetch(`${base}/v1/sync/events`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_sync', 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: 'oops' }),
    });
    assert.equal(nonArrEv.status, 400);

    // Invalid query ints -> 400
    const badChanges = await fetch(`${base}/v1/sync/changes?after_seq=abc&limit=xyz`, { headers: { Authorization: 'Bearer tok_sync' } });
    assert.equal(badChanges.status, 400);

    // Admin export/verify missing or blank paths -> 400 and never create ./undefined
    const badExp = await fetch(`${base}/v1/admin/export`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(badExp.status, 400);
    const badVer = await fetch(`${base}/v1/admin/verify`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ archiveDir: '   ' }),
    });
    assert.equal(badVer.status, 400);
    if (!undefExisted) assert.equal(fs.existsSync(undefPath), false, 'must not create ./undefined directory');

    // Out-of-range Host ports -> 403
    for (const badHost of ['127.0.0.1:99999', '127.0.0.1:0', 'localhost:65536']) {
      const rHost = await rawRequest('GET', '/v1/health', { Authorization: 'Bearer tok_admin', Host: badHost });
      assert.equal(rHost.status, 403, `expected 403 for Host: ${badHost}`);
    }
  } finally {
    await new Promise((r) => srv.close(r));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

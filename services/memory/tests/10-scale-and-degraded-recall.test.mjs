import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryQueryEngine } from '../dist/query.js';
import { buildMcpTools } from '../dist/mcp-tools.js';
import { createMemoryHttpServer } from '../dist/server.js';
import { HindsightHttpAdapter, SidecarTelemetryTracker } from '../dist/sidecar.js';
import { MemoryCoreStore } from '../dist/store.js';
import { tokenizeForFts } from '../dist/tokenizer.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function bulkInsertEvents(store, ownerId, rows) {
  const insEv = store.db.prepare(
    `INSERT INTO events (event_id, owner_id, source_id, source_event_id, kind, actor, body, content_hash, occurred_at, occurred_tz, recorded_at, seq, deleted_at, metadata_json, is_directive)
     VALUES (?, ?, 'bulk', ?, ?, 'agent', ?, ?, ?, NULL, ?, ?, NULL, NULL, 0)`
  );
  const insCtx = store.db.prepare(
    `INSERT INTO event_context (event_id, owner_id, work_id) VALUES (?, ?, ?)`
  );
  const insFts = store.db.prepare(
    `INSERT INTO events_fts (event_id, owner_id, work_id, tokens) VALUES (?, ?, ?, ?)`
  );
  store.ensureOwner(ownerId);
  const baseSeq = store.currentSeq(ownerId);
  const now = '2026-12-26T00:00:00Z';
  const ids = [];
  store.tx(() => {
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      const id = r.id;
      const seq = baseSeq + i + 1;
      insEv.run(id, ownerId, id, r.kind ?? 'task.note', r.body, `h_${id}`, r.occurredAt ?? now, now, seq);
      insCtx.run(id, ownerId, r.workId ?? null);
      insFts.run(id, ownerId, r.workId ?? '', r.tokens ?? tokenizeForFts(r.body));
      ids.push(id);
    }
    store.db.prepare('UPDATE owner_seq SET last_seq = ? WHERE owner_id = ?').run(baseSeq + rows.length, ownerId);
  });
  return ids;
}

function bulkInsertMemories(store, ownerId, rows) {
  const insMem = store.db.prepare(
    `INSERT INTO memories (memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at, seq, source_event_ids_json, artifact_ids_json)
     VALUES (?, ?, ?, 'fact', ?, ?, ?, ?, 'user_explicit', ?, 'test', ?, ?, ?, ?, '[]', '[]')`
  );
  const insFts = store.db.prepare(
    `INSERT INTO memories_fts (memory_id, revision, owner_id, applies_to, tokens) VALUES (?, ?, ?, ?, ?)`
  );
  store.ensureOwner(ownerId);
  const baseSeq = store.currentSeq(ownerId);
  const now = '2026-12-26T00:00:00Z';
  store.tx(() => {
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      const rev = r.revision ?? 1;
      const seq = baseSeq + i + 1;
      insMem.run(
        r.id, rev, ownerId, r.id, r.subject, r.value, r.appliesTo,
        r.status ?? 'active', r.validFrom ?? '2026-12-01T00:00:00Z', r.validTo ?? null,
        r.recordedAt ?? now, seq
      );
      insFts.run(r.id, rev, ownerId, r.appliesTo, tokenizeForFts(`${r.subject} ${r.value}`));
    }
    store.db.prepare('UPDATE owner_seq SET last_seq = ? WHERE owner_id = ?').run(baseSeq + rows.length, ownerId);
  });
}

test('Bug 2: SQL pre-filtered FTS5 isolates CSDN from 50/200 X rows and 100k total scale', () => {
  const dir = tmpDir('kith-mem-scale-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_scale';
  const csdnAuth = { ownerId: owner, role: 'work-scoped-reader', workId: 'ws:csdn' };
  const supAuth = { ownerId: owner, role: 'supervisor-reader' };
  try {
    // Case A: 1 CSDN + 50 X (events + memories)
    bulkInsertEvents(store, owner, [
      ...Array.from({ length: 50 }, (_, i) => ({
        id: `evt_x50_${i}`, workId: 'ws:x', body: `发布流水线执行记录 X 平台 batchA-${i} deploygate`,
      })),
      { id: 'evt_csdn_target', workId: 'ws:csdn', body: '发布流水线执行记录 CSDN 唯一目标 deploygate' },
    ]);
    bulkInsertMemories(store, owner, [
      ...Array.from({ length: 50 }, (_, i) => ({
        id: `mem_x50_${i}`, appliesTo: 'ws:x', subject: `X规则${i}`, value: `发布流水线 deploygate xval-${i}`,
      })),
      { id: 'mem_csdn_target', appliesTo: 'ws:csdn', subject: 'CSDN规则', value: '发布流水线 deploygate csdn-only' },
    ]);
    store.setEngineState(owner, { indexedThrough: store.currentSeq(owner), extractedThrough: store.currentSeq(owner), engineStatus: 'ok' });

    for (const limit of [1, 5, 6]) {
      const res = query.recall({ query: 'deploygate', limit }, csdnAuth);
      assert.equal(res.items.some((i) => i.id === 'evt_csdn_target' || i.id === 'mem_csdn_target'), true, `50X limit=${limit} must find CSDN`);
      assert.equal(res.items.some((i) => i.id.includes('_x50_')), false, `50X limit=${limit} must leak ZERO X records`);
    }

    // Case B: add 150 more X rows => 1 CSDN + 200 X (events + memories)
    bulkInsertEvents(store, owner, Array.from({ length: 150 }, (_, i) => ({
      id: `evt_x200_${i}`, workId: 'ws:x', body: `发布流水线执行记录 X 平台 batchB-${i} deploygate`,
    })));
    bulkInsertMemories(store, owner, Array.from({ length: 150 }, (_, i) => ({
      id: `mem_x200_${i}`, appliesTo: 'ws:x', subject: `X大批量${i}`, value: `发布流水线 deploygate xbig-${i}`,
    })));
    store.setEngineState(owner, { indexedThrough: store.currentSeq(owner), extractedThrough: store.currentSeq(owner), engineStatus: 'ok' });

    for (const limit of [1, 5, 6]) {
      const res = query.recall({ query: 'deploygate', limit }, csdnAuth);
      const ids = res.items.map((i) => i.id);
      assert.ok(ids.includes('evt_csdn_target') || ids.includes('mem_csdn_target'), `200X limit=${limit} must find CSDN`);
      assert.equal(ids.some((id) => id.includes('_x50_') || id.includes('_x200_')), false, `200X limit=${limit} must leak ZERO X`);
    }

    // Supervisor can see X records and scope with workHint.
    const supX = query.recall({ query: 'deploygate', workHint: 'ws:x', limit: 5 }, supAuth);
    assert.ok(supX.items.length > 0 && supX.items.every((i) => i.id.includes('_x')));

    // Case C: 100,000 total events (1 CSDN + 50 X + 99,949 filler) in a fresh owner
    const owner100k = 'owner_100k';
    const csdn100k = { ownerId: owner100k, role: 'work-scoped-reader', workId: 'ws:csdn' };
    const fillerTokens = 'filleritem commonlog';
    const fillerRows = Array.from({ length: 99_949 }, (_, i) => ({
      id: `evt_f_${i}`, workId: 'ws:filler', body: `filleritem commonlog ${i}`, tokens: fillerTokens,
    }));
    const x50 = Array.from({ length: 50 }, (_, i) => ({
      id: `evt_100k_x_${i}`, workId: 'ws:x', body: `commonlog deploygate xrow-${i}`, tokens: `commonlog deploygate xrow`,
    }));
    bulkInsertEvents(store, owner100k, [
      ...fillerRows,
      ...x50,
      { id: 'evt_100k_csdn', workId: 'ws:csdn', body: 'commonlog deploygate csdn-needle', tokens: 'commonlog deploygate csdn' },
    ]);
    store.setEngineState(owner100k, { indexedThrough: store.currentSeq(owner100k), extractedThrough: store.currentSeq(owner100k), engineStatus: 'ok' });

    const count = store.db.prepare('SELECT COUNT(*) AS n FROM events WHERE owner_id = ?').get(owner100k).n;
    assert.equal(count, 100_000, 'must have exactly 100,000 events');

    for (const limit of [1, 5, 6]) {
      const res = query.recall({ query: 'deploygate', limit }, csdn100k);
      assert.deepEqual(res.items.map((i) => i.id), ['evt_100k_csdn'], `100k limit=${limit} must return exact CSDN needle`);
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bug 2: global scope, grantedEventIds buried behind 100 rows, temporal filter, and playbook ESCAPE', () => {
  const dir = tmpDir('kith-mem-auth-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_auth';
  try {
    bulkInsertEvents(store, owner, [
      ...Array.from({ length: 120 }, (_, i) => ({
        id: `evt_other_${i}`, workId: 'ws:other', body: `alphakey matching row ${i}`,
      })),
      { id: 'evt_granted_buried', workId: 'ws:secret', body: 'alphakey granted needle' },
      { id: 'evt_global_ok', workId: 'global', body: 'alphakey global policy' },
      { id: 'evt_playbook_hidden', workId: 'global', kind: 'playbook_retired', body: 'alphakey old playbook' },
      { id: 'evt_playbook_dot', workId: 'global', kind: 'playbook.archived', body: 'alphakey dot playbook' },
      { id: 'evt_playbookx_visible', workId: 'global', kind: 'playbookx', body: 'alphakey non-playbook underscore edge' },
    ]);
    bulkInsertMemories(store, owner, [
      ...Array.from({ length: 80 }, (_, i) => ({
        id: `mem_wd_${i}`, appliesTo: 'ws:csdn', subject: 'alphakey', value: `withdrawn ${i}`, status: 'withdrawn',
      })),
      { id: 'mem_old_active', appliesTo: 'ws:csdn', subject: 'alphakey', value: 'historical v1', status: 'superseded', validFrom: '2026-01-01T00:00:00Z', validTo: '2026-06-01T00:00:00Z', recordedAt: '2026-01-02T00:00:00Z' },
      { id: 'mem_global_rule', appliesTo: 'global', subject: 'alphakey', value: 'global rule', status: 'active' },
      { id: 'mem_csdn_live', appliesTo: 'ws:csdn', subject: 'alphakey', value: 'active csdn', status: 'active', validFrom: '2026-06-01T00:00:00Z', recordedAt: '2026-06-02T00:00:00Z' },
    ]);
    store.setEngineState(owner, { indexedThrough: store.currentSeq(owner), extractedThrough: store.currentSeq(owner), engineStatus: 'ok' });

    const worker = { ownerId: owner, role: 'work-scoped-reader', workId: 'ws:csdn', grantedEventIds: ['evt_granted_buried'] };
    const r = query.recall({ query: 'alphakey', limit: 10 }, worker);
    const ids = r.items.map((i) => i.id);
    assert.ok(ids.includes('evt_granted_buried'), 'buried grantedEventIds must be recalled');
    assert.ok(ids.includes('evt_global_ok'), 'global event must be visible');
    assert.ok(ids.includes('evt_playbookx_visible'), 'playbookx must NOT be excluded by LIKE _ wildcard');
    assert.ok(ids.includes('mem_global_rule') && ids.includes('mem_csdn_live'), 'global + own active memories visible');
    assert.equal(ids.includes('evt_playbook_hidden'), false);
    assert.equal(ids.includes('evt_playbook_dot'), false);
    assert.equal(ids.some((id) => id.startsWith('evt_other_')), false);
    assert.equal(ids.some((id) => id.startsWith('mem_wd_')), false);

    // workHint='global' hides own work memory but keeps global + grantedEventIds.
    const gOnly = query.recall({ query: 'alphakey', workHint: 'global', limit: 10 }, worker);
    assert.ok(gOnly.items.some((i) => i.id === 'mem_global_rule'));
    assert.ok(gOnly.items.some((i) => i.id === 'evt_granted_buried'));
    assert.equal(gOnly.items.some((i) => i.id === 'mem_csdn_live'), false);

    // workHint='ws:other' for work-scoped-reader still keeps global memory + granted event, never other work events.
    const otherHint = query.recall({ query: 'alphakey', workHint: 'ws:other', limit: 10 }, worker);
    assert.equal(otherHint.items.some((i) => i.id.startsWith('evt_other_')), false);
    assert.ok(otherHint.items.some((i) => i.id === 'evt_granted_buried'));
    assert.ok(otherHint.items.some((i) => i.id === 'mem_global_rule'));

    // Bitemporal asOf/knownAt pushes through SQL and returns superseded revision valid at 2026-03-01.
    const asOfRes = query.recall({ query: 'alphakey', asOf: '2026-03-01T00:00:00Z', knownAt: '2026-04-01T00:00:00Z', limit: 10 }, worker);
    assert.ok(asOfRes.items.some((i) => i.id === 'mem_old_active'));
    assert.equal(asOfRes.items.some((i) => i.id === 'mem_csdn_live'), false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bug 3: bounded sidecar recall/reflect returns primary SQLite hits within budget on slow/failing sidecar', async () => {
  const dir = tmpDir('kith-mem-sidecar-budget-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_budget';
  const sup = { ownerId: owner, role: 'supervisor-reader' };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const [ev] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 'b:1', kind: 'chat.user', actor: 'user', body: '主存储必达记录 budgetneedle', occurredAt: '2026-12-26T00:00:00Z' },
    ]);
    store.setEngineState(owner, { indexedThrough: store.currentSeq(owner), extractedThrough: store.currentSeq(owner), engineStatus: 'ok' });

    const telemetry = new SidecarTelemetryTracker(true);
    const fastSidecar = {
      name: 'fast',
      async ingest() { return { docId: 'x' }; },
      async recall() { await sleep(5); return []; },
      async reflect() { return { text: '快速合成', citedIds: [ev.eventId] }; },
      async remove() {},
      async verifyRemoval() { return { clean: true, residualIds: [] }; },
      async rebuildBank() { return { rebuiltCount: 0 }; },
    };
    const fastRecall = await buildMcpTools({ store, query, sidecar: fastSidecar, sidecarTelemetry: telemetry })
      .find((t) => t.name === 'memory_recall').run({ query: 'budgetneedle' }, sup);
    assert.equal(fastRecall.degraded, false);
    assert.equal(fastRecall.sidecarStatus, 'ok');
    assert.equal(typeof fastRecall.sidecarLatencyMs, 'number');
    assert.ok(fastRecall.items.some((i) => i.id === ev.eventId));
    assert.ok(telemetry.snapshot().lastSuccessAt);

    // Failing sidecar -> immediate SQLite hits + degraded: true + error telemetry
    const failSidecar = { ...fastSidecar, async recall() { throw new Error('boom-503'); } };
    const failRecall = await buildMcpTools({ store, query, sidecar: failSidecar, sidecarTelemetry: telemetry })
      .find((t) => t.name === 'memory_recall').run({ query: 'budgetneedle' }, sup);
    assert.equal(failRecall.degraded, true);
    assert.equal(failRecall.sidecarStatus, 'error');
    assert.ok(failRecall.items.some((i) => i.id === ev.eventId));
    assert.equal(telemetry.snapshot().status, 'error');
    assert.ok(telemetry.snapshot().lastError.includes('boom-503'));

    // Slow sidecar (900ms, ignores AbortSignal!) with explicit sidecar_budget_ms=400
    const slowSidecar = {
      ...fastSidecar,
      async recall() { await sleep(900); throw new Error('late-rejection-must-not-crash'); },
      async reflect() { await sleep(900); throw new Error('late-reflect-error'); },
    };
    const slowTools = buildMcpTools({ store, query, sidecar: slowSidecar, sidecarTelemetry: telemetry });
    const t0 = Date.now();
    const slowExplicit = await slowTools.find((t) => t.name === 'memory_recall').run({ query: 'budgetneedle', sidecar_budget_ms: 400 }, sup);
    const dtExplicit = Date.now() - t0;
    assert.ok(dtExplicit < 750, `explicit 400ms budget took too long: ${dtExplicit}ms`);
    assert.equal(slowExplicit.degraded, true);
    assert.equal(slowExplicit.sidecarStatus, 'timeout');
    assert.ok(slowExplicit.items.some((i) => i.id === ev.eventId));
    assert.equal(telemetry.snapshot().status, 'timeout');

    // Slow sidecar with DEFAULT budget (500ms)
    const t1 = Date.now();
    const slowDefault = await slowTools.find((t) => t.name === 'memory_recall').run({ query: 'budgetneedle' }, sup);
    const dtDefault = Date.now() - t1;
    assert.ok(dtDefault < 800, `default 500ms budget took too long: ${dtDefault}ms`);
    assert.equal(slowDefault.degraded, true);
    assert.equal(slowDefault.sidecarStatus, 'timeout');
    assert.ok(slowDefault.items.some((i) => i.id === ev.eventId));

    // Budget 0 skips sidecar cleanly without degraded flag.
    let zeroCalled = false;
    const zeroTools = buildMcpTools({ store, query, sidecar: { ...fastSidecar, async recall() { zeroCalled = true; return []; } }, sidecarTelemetry: telemetry });
    const zeroRes = await zeroTools.find((t) => t.name === 'memory_recall').run({ query: 'budgetneedle', sidecar_budget_ms: 0 }, sup);
    assert.equal(zeroCalled, false);
    assert.equal(zeroRes.degraded, false);
    assert.equal(zeroRes.sidecarStatus, 'disabled');
    assert.ok(zeroRes.items.some((i) => i.id === ev.eventId));

    // query.reflect bounded race on slow sidecar.reflect
    const slowReflectOnly = {
      ...fastSidecar,
      async recall() { return []; },
      async reflect() { await sleep(900); return { text: 'should timeout', citedIds: [ev.eventId] }; },
    };
    const t2 = Date.now();
    const refl = await query.reflect({ query: 'budgetneedle', sidecarBudgetMs: 350 }, sup, slowReflectOnly, telemetry);
    const dtRefl = Date.now() - t2;
    assert.ok(dtRefl < 700, `reflect 350ms budget took too long: ${dtRefl}ms`);
    assert.equal(refl.degraded, true);
    assert.equal(refl.sidecarStatus, 'timeout');
    assert.ok(refl.citations.some((c) => c.id === ev.eventId));

    // HindsightHttpAdapter combines per-call signal and timeoutMs.
    let seenAborted = false;
    const adapter = new HindsightHttpAdapter({
      baseUrl: 'http://127.0.0.1:9',
      timeoutMs: 5000,
      fetchImpl: async (_url, init) => {
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => { seenAborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
        });
      },
    });
    const extCtrl = new AbortController();
    setTimeout(() => extCtrl.abort(), 30);
    await assert.rejects(() => adapter.recall(owner, 'test', 5, { signal: extCtrl.signal, timeoutMs: 2000 }), /TIMEOUT|abort/i);
    assert.equal(seenAborted, true);

    // Let slow background promises settle to ensure zero unhandled rejections.
    await sleep(950);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Server routes: POST /v1/works, enriched GET /v1/health telemetry, and optional hooks', async () => {
  const dir = tmpDir('kith-mem-routes-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_routes';
  const tokens = new Map([
    ['tok_reader', { ownerId: owner, role: 'supervisor-reader' }],
    ['tok_writer', { ownerId: owner, role: 'sync-writer', sourceId: 'kith' }],
    ['tok_admin', { ownerId: owner, role: 'admin' }],
    ['tok_worker', { ownerId: owner, role: 'work-scoped-reader', workId: 'ws:csdn' }],
  ]);
  const telemetry = new SidecarTelemetryTracker(true);
  const sidecar = {
    name: 'flaky',
    async ingest() { return { docId: 'x' }; },
    async recall() { throw new Error('sidecar-down-health'); },
    async reflect() { return null; },
    async remove() {},
    async verifyRemoval() { return { clean: true, residualIds: [] }; },
    async rebuildBank() { return { rebuiltCount: 0 }; },
  };
  const server = createMemoryHttpServer({
    store,
    query,
    tokens,
    sidecar,
    sidecarTelemetry: telemetry,
    onConsolidate: (oid) => ({ consolidated: true, ownerId: oid }),
    onListDigests: (oid, category) => [{ id: 'd1', ownerId: oid, category: category ?? 'all' }],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // POST /v1/works RBAC + persistence
    const denied = await fetch(`${base}/v1/works`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_reader', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workId: 'ws:csdn', alias: 'csdn-ops' }),
    });
    assert.equal(denied.status, 403);

    const created = await fetch(`${base}/v1/works`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_writer', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workId: 'ws:csdn', alias: 'csdn-ops', title: 'CSDN Operations' }),
    });
    assert.equal(created.status, 200);
    assert.deepEqual(await created.json(), { ok: true, workId: 'ws:csdn', alias: 'csdn-ops' });
    assert.equal(store.resolveWorkId(owner, 'csdn-ops'), 'ws:csdn');

    // Trigger a failing recall via /mcp and verify GET /v1/health reflects telemetry without blocking I/O.
    await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_reader', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'test' } } }),
    });
    const health = await (await fetch(`${base}/v1/health`, { headers: { Authorization: 'Bearer tok_reader' } })).json();
    assert.equal(health.ok, true);
    assert.equal(health.sidecar.configured, true);
    assert.equal(health.sidecar.status, 'error');
    assert.ok(health.sidecar.lastError.includes('sidecar-down-health'));
    assert.ok(health.sidecar.lastErrorAt);

    // Optional hooks: POST /v1/admin/consolidate & GET /v1/digests
    assert.equal((await fetch(`${base}/v1/admin/consolidate`, { method: 'POST', headers: { Authorization: 'Bearer tok_reader' } })).status, 403);
    const cons = await (await fetch(`${base}/v1/admin/consolidate`, { method: 'POST', headers: { Authorization: 'Bearer tok_admin' } })).json();
    assert.equal(cons.ok, true);
    assert.equal(cons.consolidated, true);

    assert.equal((await fetch(`${base}/v1/digests`, { headers: { Authorization: 'Bearer tok_worker' } })).status, 403);
    const digs = await (await fetch(`${base}/v1/digests?category=weekly`, { headers: { Authorization: 'Bearer tok_reader' } })).json();
    assert.equal(digs.ok, true);
    assert.deepEqual(digs.digests, [{ id: 'd1', ownerId: owner, category: 'weekly' }]);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

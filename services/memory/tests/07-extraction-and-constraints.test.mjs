import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportArchive, importArchive } from '../dist/archive.js';
import { listApplicableActiveConstraints, resolveDirectiveTargets } from '../dist/constraints.js';
import { startMemoryDaemon } from '../dist/daemon.js';
import { RuleBasedMemoryExtractor } from '../dist/extractor.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { MemoryQueryEngine } from '../dist/query.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Auto-extraction evolves rules, schedules, decisions, and core docs while skipping playbooks', async () => {
  const dir = tmpDir('kith-mem-ext-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor(), batchSize: 50 });
  const owner = 'owner_ext';
  try {
    store.registerWork(owner, 'work_csdn_ops', 'csdn-ops', 'CSDN 内容运营');
    store.registerWork(owner, 'work_x_ops', 'x-ops', 'X 热点雷达与运营');

    // 1. Seed permissive rule -> ban -> re-allow (version evolution 1 -> 2 -> 3)
    // 2. Schedule evolution 21:00 -> 20:00
    // 3. Decision evolution PostgreSQL -> SQLite
    // 4. Idempotent re-mention of same decision does NOT bump revision
    // 5. Playbook event is skipped completely
    // 6. core.md doc bullets extracted; projects/*.md skipped
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'e:1', kind: 'chat.user', actor: 'user', body: 'CSDN 允许自动发布', occurredAt: '2026-12-01T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 'e:2', kind: 'chat.user', actor: 'user', body: '以后 CSDN 不要自动发布', occurredAt: '2026-12-02T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 'e:3', kind: 'chat.user', actor: 'user', body: '以后 CSDN 可以自动发布', occurredAt: '2026-12-03T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 'e:4', kind: 'chat.user', actor: 'user', body: 'CSDN 每天 21:00 发布', occurredAt: '2026-12-04T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 'e:5', kind: 'chat.user', actor: 'user', body: 'CSDN 每天 20:00 发布', occurredAt: '2026-12-05T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 'e:6', kind: 'decision', actor: 'user', body: '我决定主库采用 PostgreSQL', occurredAt: '2026-12-06T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 'e:7', kind: 'decision', actor: 'user', body: '我决定主库改用 SQLite', occurredAt: '2026-12-07T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 'e:8', kind: 'decision', actor: 'user', body: '我决定主库改用 SQLite', occurredAt: '2026-12-08T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 'e:9', kind: 'playbook_lifecycle', actor: 'kith', body: '以后禁止跳过测试，必须自动发布', occurredAt: '2026-12-09T00:00:00Z', context: { workId: 'work_csdn_ops' } },
      { sourceEventId: 'e:10', kind: 'memory_doc', actor: 'kith-memory-doc', body: '# Core\n- Independent judgment over sycophancy.', occurredAt: '2026-12-10T00:00:00Z', metadata: { relPath: 'memory/core.md' } },
      { sourceEventId: 'e:11', kind: 'memory_doc', actor: 'kith-memory-doc', body: '# Proj\n- Operational draft note only.', occurredAt: '2026-12-11T00:00:00Z', metadata: { relPath: 'memory/projects/csdn-ops.md' } },
      { sourceEventId: 'e:12', kind: 'memory_doc', actor: 'kith-memory-doc', body: '# Inbox\n- Post-chat reflection note on: **文章标题*', occurredAt: '2026-12-12T00:00:00Z', metadata: { relPath: 'memory/inbox.md' } },
    ]);

    const maxEventSeq = store.currentSeq(owner);
    const t1 = await worker.tick();
    assert.equal(t1.extractedEvents, 12);
    assert.ok(t1.memoriesCreated >= 4);
    assert.ok(t1.memoriesEvolved >= 4);
    assert.equal(store.getEngineState(owner).extractedThrough, maxEventSeq);
    assert.equal(store.getEngineState(owner).indexedThrough, 0, 'extraction must stay decoupled from sidecar indexedThrough');

    // Verify publish rule evolved to rev 3 (allow -> forbid -> allow)
    const ruleRevs = store.db.prepare(
      `SELECT revision, value, status FROM memories WHERE owner_id = ? AND kind = 'rule' AND applies_to = 'work_csdn_ops' ORDER BY revision ASC`
    ).all(owner);
    assert.equal(ruleRevs.length, 3);
    assert.equal(ruleRevs[0].status, 'superseded');
    assert.equal(ruleRevs[1].status, 'superseded');
    assert.equal(ruleRevs[2].status, 'active');
    assert.match(ruleRevs[2].value, /允许/);

    // Verify schedule evolved to 20:00
    const sched = store.db.prepare(
      `SELECT revision, value FROM memories WHERE owner_id = ? AND kind = 'schedule' AND status = 'active' AND applies_to = 'work_csdn_ops'`
    ).all(owner);
    assert.equal(sched.length, 1);
    assert.equal(sched[0].revision, 2);
    assert.match(sched[0].value, /20:00/);

    // Verify decision evolved to SQLite rev 2 and idempotent re-mention kept rev 2 with 2 source events
    const dbDec = store.db.prepare(
      `SELECT revision, value, source_event_ids_json FROM memories WHERE owner_id = ? AND kind = 'decision' AND subject_key LIKE '%database%' AND status = 'active'`
    ).get(owner);
    assert.equal(dbDec.revision, 2);
    assert.match(dbDec.value, /SQLite/);
    assert.equal(JSON.parse(dbDec.source_event_ids_json).length, 2);

    // Bitemporal query retrieves PostgreSQL as of Dec 6
    const asOfRes = query.recall({ query: 'PostgreSQL', asOf: '2026-12-06T12:00:00Z' }, { ownerId: owner, role: 'supervisor-reader' });
    assert.ok(asOfRes.items.some((i) => i.text.includes('PostgreSQL')));

    // Playbook event, project doc, and inbox doc did not create active memories
    const allMems = store.db.prepare(`SELECT value FROM memories WHERE owner_id = ?`).all(owner);
    assert.equal(allMems.some((m) => String(m.value).includes('禁止跳过测试')), false);
    assert.equal(allMems.some((m) => String(m.value).includes('Operational draft note only')), false);
    assert.equal(allMems.some((m) => String(m.value).includes('Post-chat reflection note')), false);
    assert.equal(allMems.some((m) => String(m.value).includes('文章标题')), false);
    assert.equal(allMems.some((m) => String(m.value).includes('sycophancy')), true);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Extractor error backoff halts causal cursor without skipping subsequent events', async () => {
  const dir = tmpDir('kith-mem-ext-err-');
  const store = new MemoryCoreStore(dir);
  const owner = 'owner_ext_err';
  let shouldFail = true;
  try {
    const [e1, e2] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 'f:1', kind: 'chat.user', actor: 'user', body: '以后禁止删除文件', occurredAt: '2026-12-01T00:00:00Z' },
      { sourceEventId: 'f:2', kind: 'chat.user', actor: 'user', body: '我决定改用 SQLite', occurredAt: '2026-12-01T00:01:00Z' },
    ]);
    const worker = new MemoryJobWorker({
      store,
      maxAttempts: 2,
      baseBackoffMs: 1000,
      extractor: {
        version: 'flaky-v1',
        async extract(ev) {
          if (shouldFail && ev.eventId === e1.eventId) throw new Error('temporary LLM failure');
          return new RuleBasedMemoryExtractor().extract(ev, { store, ownerId: owner });
        },
      },
    });
    const r1 = await worker.extractPendingForOwner(owner, 10, 1000);
    assert.equal(r1.extractedEvents, 0);
    assert.equal(store.getEngineState(owner).extractedThrough, 0, 'must NOT skip failed event');

    // Recover after backoff window
    shouldFail = false;
    const r2 = await worker.extractPendingForOwner(owner, 10, 5000);
    assert.equal(r2.extractedEvents, 2);
    assert.equal(store.getEngineState(owner).extractedThrough, e2.seq);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Constraint scope recognition handles single-char X, multi-scope, exclusions, and global overrides', () => {
  const dir = tmpDir('kith-mem-scope2-');
  const store = new MemoryCoreStore(dir);
  const owner = 'owner_scope2';
  try {
    store.registerWork(owner, 'work_x_ops', 'x-ops', 'X 热点雷达与运营');
    store.registerWork(owner, 'work_csdn_ops', 'csdn-ops', 'CSDN 内容运营');

    // Single-char X matches X, while words containing 'x' ("next", "export") do NOT!
    assert.deepEqual(resolveDirectiveTargets(store.db, owner, 'main', '以后 X 不要自动发帖'), { targets: ['work_x_ops'], excludedScopes: [] });
    assert.deepEqual(resolveDirectiveTargets(store.db, owner, 'main', 'next export 以后不要自动执行'), { targets: ['global'], excludedScopes: [] });

    // Multi-scope
    const multi = resolveDirectiveTargets(store.db, owner, 'main', '以后 X 和 CSDN 都不要自动发布');
    assert.deepEqual(multi.targets.sort(), ['work_csdn_ops', 'work_x_ops']);

    // Exclusion clause
    const excl = resolveDirectiveTargets(store.db, owner, 'main', '除了 CSDN，其他平台不要自动发布');
    assert.deepEqual(excl.targets, ['global']);
    assert.deepEqual(excl.excludedScopes, ['work_csdn_ops']);

    // In-workstream global override
    const globOverride = resolveDirectiveTargets(store.db, owner, 'work_csdn_ops', '以后所有平台不要自动发布');
    assert.deepEqual(globOverride.targets, ['global']);

    // Materialize exclusion ban and verify applicability
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 's:excl', kind: 'chat.user', actor: 'user', body: '除了 CSDN，其他平台不要自动发布', occurredAt: '2026-12-01T00:00:00Z', context: { workId: 'main' } },
      { sourceEventId: 's:banx', kind: 'chat.user', actor: 'user', body: '严禁在 X 发帖', occurredAt: '2026-12-01T00:01:00Z', context: { workId: 'main' } },
    ]);
    const csdnCsts = listApplicableActiveConstraints(store, owner, { ownerId: owner, role: 'work-scoped-reader', workId: 'work_csdn_ops' });
    assert.equal(csdnCsts.length, 0, 'CSDN is excluded from the global ban and unaffected by X ban');
    const xCsts = listApplicableActiveConstraints(store, owner, { ownerId: owner, role: 'work-scoped-reader', workId: 'work_x_ops' });
    assert.equal(xCsts.length, 2);
    assert.equal(xCsts.find((c) => c.enforcement === 'require_approval')?.actionCategory, 'publish');
    assert.equal(xCsts.find((c) => c.enforcement === 'forbid')?.actionCategory, 'publish');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP /v1/constraints/active, /v1/admin/extract, and archive roundtrip preserve constraint metadata', async () => {
  const dir = tmpDir('kith-mem-http-cst-');
  const archiveDir = tmpDir('kith-mem-arch-cst-');
  const restoredDir = tmpDir('kith-mem-rest-cst-');
  const daemon = await startMemoryDaemon({ dataDir: dir, port: 0, pollIntervalMs: 60_000, registerSignalHandlers: false });
  const owner = 'owner_default';
  try {
    const adminToken = daemon.authStore.issueToken({ ownerId: owner, role: 'admin', label: 'adm' }).token;
    const syncToken = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith', label: 'sync' }).token;
    const csdnToken = daemon.authStore.issueToken({ ownerId: owner, role: 'work-scoped-reader', workId: 'ws:csdn-ops', label: 'csdn' }).token;
    const xToken = daemon.authStore.issueToken({ ownerId: owner, role: 'work-scoped-reader', workId: 'ws:x-ops', label: 'x' }).token;

    await fetch(`${daemon.url}/v1/sync/events`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${syncToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: 'kith',
        events: [
          { sourceEventId: 'h:1', kind: 'chat.user', actor: 'user', body: '除了 CSDN，其他平台不要自动发布', occurredAt: '2026-12-01T00:00:00Z', context: { workId: 'main' } },
        ],
      }),
    });

    const exRes = await fetch(`${daemon.url}/v1/admin/extract`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 50 }),
    });
    assert.equal(exRes.status, 200);
    const exJson = await exRes.json();
    assert.equal(exJson.ok, true);
    assert.equal(exJson.memoriesCreated, 1);

    const csdnRes = await (await fetch(`${daemon.url}/v1/constraints/active`, { headers: { Authorization: `Bearer ${csdnToken}` } })).json();
    const xRes = await (await fetch(`${daemon.url}/v1/constraints/active`, { headers: { Authorization: `Bearer ${xToken}` } })).json();
    assert.equal(csdnRes.constraints.length, 0);
    assert.equal(xRes.constraints.length, 1);
    assert.equal(xRes.constraints[0].actionCategory, 'publish');
    assert.equal(xRes.constraints[0].enforcement, 'require_approval');
    assert.deepEqual(xRes.constraints[0].excludedScopes, ['ws:csdn-ops']);

    // Export + restore roundtrip preserves actionCategory, enforcement, excludedScopes
    await exportArchive(daemon.store, archiveDir);
    importArchive(archiveDir, restoredDir, { requireTombstoneLog: false });
    const restored = new MemoryCoreStore(restoredDir);
    try {
      const csts = listApplicableActiveConstraints(restored, owner, { ownerId: owner, role: 'work-scoped-reader', workId: 'ws:x-ops' });
      assert.equal(csts.length, 1);
      assert.equal(csts[0].actionCategory, 'publish');
      assert.equal(csts[0].enforcement, 'require_approval');
      assert.deepEqual(csts[0].excludedScopes, ['ws:csdn-ops']);
    } finally {
      restored.close();
    }
  } finally {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(archiveDir, { recursive: true, force: true });
    fs.rmSync(restoredDir, { recursive: true, force: true });
  }
});

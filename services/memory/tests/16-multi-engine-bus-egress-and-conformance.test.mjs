import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scanChangeFeed, scanRebuildBatches } from '../dist/change-stream.js';
import { DEFAULT_CLOUD_EGRESS_POLICY, DEFAULT_LOCAL_EGRESS_POLICY, evaluateEgress } from '../dist/egress-policy.js';
import { runEngineConformanceSuite } from '../dist/engine-conformance.js';
import { EngineOrchestrator } from '../dist/engine-orchestrator.js';
import { getEngineConsumer } from '../dist/engine-registry.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { HindsightHttpAdapter, sidecarDocId } from '../dist/sidecar.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createInMemoryEngine(name = 'mem-local', opts = {}) {
  const banks = new Map();
  const ingested = [];
  let clearCalls = 0;
  let reflectCalls = 0;
  const bankFor = (ownerId) => {
    if (!banks.has(ownerId)) banks.set(ownerId, new Map());
    return banks.get(ownerId);
  };
  return {
    name,
    capabilities: opts.capabilities ?? { lexical: true, vector: true, reflect: true },
    egressPolicy: opts.egressPolicy,
    get ingested() { return ingested; },
    get clearCalls() { return clearCalls; },
    get reflectCalls() { return reflectCalls; },
    async clearBank(ownerId) {
      clearCalls += 1;
      banks.delete(ownerId);
    },
    async ingestBatch(ownerId, items) {
      const bank = bankFor(ownerId);
      for (const item of items) {
        const docId = sidecarDocId(item.targetKind, item.targetId, item.revision);
        bank.set(docId, { docId, ...item });
        ingested.push(item);
      }
      return { count: items.length };
    },
    async ingest(ownerId, item) {
      const docId = sidecarDocId(item.targetKind, item.targetId, item.revision);
      bankFor(ownerId).set(docId, { docId, ...item });
      ingested.push(item);
      return { docId };
    },
    async recall(ownerId, query, limit = 10) {
      const q = String(query ?? '').toLowerCase();
      const out = [];
      for (const doc of bankFor(ownerId).values()) {
        if (opts.filterFn && !opts.filterFn(doc)) continue;
        if (!q || doc.text.toLowerCase().includes(q) || doc.targetId.toLowerCase().includes(q)) {
          out.push({
            targetKind: doc.targetKind, targetId: doc.targetId,
            ...(doc.revision !== undefined ? { revision: doc.revision } : {}),
            score: 0.9, semantic: 0.9, keyword: 0.8,
          });
          if (out.length >= limit) break;
        }
      }
      return out;
    },
    async reflect(ownerId, query, maxChars = 2000) {
      reflectCalls += 1;
      if (opts.reflectOverride) return opts.reflectOverride(ownerId, query, maxChars);
      const ids = [...bankFor(ownerId).values()].map((d) => d.targetId);
      return { text: `Reflected(${name}): ${query}`.slice(0, maxChars), citedIds: ids.slice(0, 1) };
    },
    async remove(ownerId, targetKind, targetId, revision) {
      const bank = bankFor(ownerId);
      const exact = sidecarDocId(targetKind, targetId, revision);
      if (revision !== undefined) {
        bank.delete(exact);
      } else {
        const base = `${targetKind}:${targetId}`;
        for (const k of [...bank.keys()]) {
          if (k === base || k.startsWith(`${base}:`)) bank.delete(k);
        }
      }
    },
    async verifyRemoval(ownerId, targetKind, targetId, revision) {
      const bank = bankFor(ownerId);
      const docId = sidecarDocId(targetKind, targetId, revision);
      const base = `${targetKind}:${targetId}`;
      const residualIds = [];
      for (const [k, doc] of bank.entries()) {
        if (revision !== undefined ? k === docId : (k === base || k.startsWith(`${base}:`) || doc.text.includes(targetId))) {
          residualIds.push(k);
        }
      }
      return { clean: residualIds.length === 0, residualIds };
    },
    async rebuildBank(ownerId, items) {
      await this.clearBank(ownerId);
      const { count } = await this.ingestBatch(ownerId, items);
      return { rebuiltCount: count };
    },
  };
}

function startMockHindsightServer() {
  const banks = new Map();
  const bankFor = (id) => {
    if (!banks.has(id)) banks.set(id, new Map());
    return banks.get(id);
  };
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
      const bank = bankFor(decodeURIComponent(memMatch[1]));
      for (const it of body.items ?? []) bank.set(it.document_id, it);
      return send(200, { ok: true, count: (body.items ?? []).length });
    }
    const recallMatch = /^\/v1\/default\/banks\/([^/]+)\/memories\/recall$/.exec(p);
    if (req.method === 'POST' && recallMatch) {
      const bankId = decodeURIComponent(recallMatch[1]);
      if (!banks.has(bankId)) return send(404, { detail: 'not found' });
      const q = String(body.query ?? '').toLowerCase();
      const results = [];
      for (const it of bankFor(bankId).values()) {
        if (!q || String(it.content).toLowerCase().includes(q) || String(it.document_id).toLowerCase().includes(q)) {
          results.push({ document_id: it.document_id, content: it.content, metadata: it.metadata, scores: { final: 0.9, semantic: 0.88, keyword: 0.8 } });
        }
      }
      return send(200, { results });
    }
    const reflectMatch = /^\/v1\/default\/banks\/([^/]+)\/reflect$/.exec(p);
    if (req.method === 'POST' && reflectMatch) {
      const bankId = decodeURIComponent(reflectMatch[1]);
      if (!banks.has(bankId)) return send(404, { detail: 'not found' });
      const memories = [...bankFor(bankId).values()].map((d) => ({ document_id: d.document_id, metadata: d.metadata }));
      return send(200, { text: `Hindsight reflect: ${body.query}`, based_on: { memories } });
    }
    const docMatch = /^\/v1\/default\/banks\/([^/]+)\/documents\/([^/]+)$/.exec(p);
    if (docMatch) {
      const bank = bankFor(decodeURIComponent(docMatch[1]));
      const docId = decodeURIComponent(docMatch[2]);
      if (req.method === 'GET') return bank.has(docId) ? send(200, bank.get(docId)) : send(404, { error: 'missing' });
      if (req.method === 'DELETE') {
        const base = docId;
        for (const k of [...bank.keys()]) {
          if (k === base || k.startsWith(`${base}:`)) bank.delete(k);
        }
        return send(200, { deleted: true });
      }
    }
    const bankMatch = /^\/v1\/default\/banks\/([^/]+)$/.exec(p);
    if (req.method === 'DELETE' && bankMatch) {
      banks.delete(decodeURIComponent(bankMatch[1]));
      return send(200, { cleared: true });
    }
    return send(404, { error: `Unhandled ${req.method} ${p}` });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

test('evaluateEgress enforces trustZone, sensitivity, allowedScopes, and always denies deleted', () => {
  assert.equal(evaluateEgress(DEFAULT_LOCAL_EGRESS_POLICY, { sensitivity: 'sensitive', deleted: false }).allowed, true);
  assert.equal(evaluateEgress(DEFAULT_LOCAL_EGRESS_POLICY, { sensitivity: 'public', deleted: true }).allowed, false);
  assert.equal(evaluateEgress(DEFAULT_CLOUD_EGRESS_POLICY, { sensitivity: 'public', deleted: false }).allowed, true);
  assert.equal(evaluateEgress(DEFAULT_CLOUD_EGRESS_POLICY, { sensitivity: 'work', deleted: false }).allowed, false);
  assert.equal(evaluateEgress(DEFAULT_CLOUD_EGRESS_POLICY, { sensitivity: 'private', deleted: false }).allowed, false);
  assert.equal(evaluateEgress(DEFAULT_CLOUD_EGRESS_POLICY, { sensitivity: 'sensitive', deleted: false }).allowed, false);
  assert.equal(evaluateEgress(DEFAULT_CLOUD_EGRESS_POLICY, { deleted: false }).allowed, false);
  const scoped = { trustZone: 'cloud', allowedSensitivities: ['public'], allowedScopes: ['proj-a'], denyDeleted: true };
  assert.equal(evaluateEgress(scoped, { sensitivity: 'public', scope: 'proj-a', deleted: false }).allowed, true);
  assert.equal(evaluateEgress(scoped, { sensitivity: 'public', scope: 'proj-b', deleted: false }).allowed, false);
  assert.equal(evaluateEgress(scoped, { sensitivity: 'public', scope: null, deleted: false }).allowed, false);
});

test('runEngineConformanceSuite passes on second local in-memory engine', async () => {
  const result = await runEngineConformanceSuite(() => ({ adapter: createInMemoryEngine('in-mem-v2') }));
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, 6);
  assert.ok(result.checks.every((c) => c.ok));
});

test('runEngineConformanceSuite passes on mocked HindsightHttpAdapter', async () => {
  const result = await runEngineConformanceSuite(async () => {
    const srv = await startMockHindsightServer();
    return { adapter: new HindsightHttpAdapter({ baseUrl: srv.url, timeoutMs: 2000 }), cleanup: srv.close };
  });
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, 6);
  assert.ok(result.checks.every((c) => c.ok));
});

test('scanChangeFeed and scanRebuildBatches paginate cleanly and expose event_artifacts_attached', () => {
  const dir = tmpDir('kith-mem-cdc-');
  const store = new MemoryCoreStore(dir);
  try {
    const ownerId = 'owner_cdc';
    store.appendEvents(ownerId, 'src', [
      { sourceEventId: 'e1', kind: 'note', actor: 'user', body: 'first note', occurredAt: '2026-01-01T00:00:00Z', sensitivity: 'public' },
      { sourceEventId: 'e2', kind: 'note', actor: 'user', body: 'second note', occurredAt: '2026-01-02T00:00:00Z', sensitivity: 'private' },
      { sourceEventId: 'e3', kind: 'note', actor: 'user', body: 'third note', occurredAt: '2026-01-03T00:00:00Z', sensitivity: 'sensitive' },
    ]);
    const page1 = scanChangeFeed(store, ownerId, 0, 2);
    assert.equal(page1.entries.length, 2);
    assert.equal(page1.hasMore, true);
    const page2 = scanChangeFeed(store, ownerId, page1.nextSeq, 2);
    assert.equal(page2.entries.length, 1);
    assert.equal(page2.hasMore, false);

    const payload = Buffer.from('late doc', 'utf8');
    const digest = createHash('sha256').update(payload).digest('hex');
    store.blobs.putBuffer(digest, payload);
    const art = store.registerArtifact(ownerId, { digest, bytes: payload.length, mediaType: 'text/plain', filename: 'late.txt', category: 'user_attachment', sensitivity: 'public' });
    store.appendEvents(ownerId, 'src', [
      { sourceEventId: 'e1', kind: 'note', actor: 'user', body: 'first note', occurredAt: '2026-01-01T00:00:00Z', sensitivity: 'public', artifactDigests: [digest] },
    ]);
    const page3 = scanChangeFeed(store, ownerId, page2.nextSeq, 10);
    const attachEntry = page3.entries.find((e) => e.operation === 'event_artifacts_attached');
    assert.ok(attachEntry);
    assert.ok(attachEntry.artifactIds.includes(art.artifactId));

    const batches = [...scanRebuildBatches(store, ownerId, store.currentSeq(ownerId), 2)];
    assert.equal(batches.length, 2);
    assert.equal(batches[0].length, 2);
    assert.equal(batches[1].length, 1);
    assert.ok(batches[0][0].metadata.artifact_ids.includes(art.artifactId));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hot-swap lifecycle: register primary -> shadow -> catchUp -> shadowCompare -> cutover -> rollback', async () => {
  const dir = tmpDir('kith-mem-hotswap-');
  const store = new MemoryCoreStore(dir);
  try {
    const ownerId = 'owner_swap';
    const auth = { ownerId, role: 'supervisor-reader' };
    const orch = new EngineOrchestrator(store);
    const engA = createInMemoryEngine('eng-a');
    const engB = createInMemoryEngine('eng-b', {
      filterFn: (doc) => !doc.text.includes('exclusive-a'),
    });
    store.appendEvents(ownerId, 'src', [
      { sourceEventId: 's1', kind: 'note', actor: 'user', body: 'shared-topic common', occurredAt: '2026-01-01T00:00:00Z', sensitivity: 'public' },
      { sourceEventId: 's2', kind: 'note', actor: 'user', body: 'shared-topic exclusive-a', occurredAt: '2026-01-02T00:00:00Z', sensitivity: 'public' },
    ]);
    orch.registerEngine({ ownerId, consumerId: 'primary-a', adapter: engA, role: 'primary' });
    orch.registerEngine({ ownerId, consumerId: 'shadow-b', adapter: engB, role: 'shadow' });

    assert.throws(() => orch.cutoverPrimary(ownerId, 'shadow-b'), /not ready|expected 'ok'/i);

    await orch.catchUpConsumer(ownerId, 'primary-a', 10);
    await orch.catchUpConsumer(ownerId, 'shadow-b', 10);

    const cmp = await orch.shadowCompare(ownerId, { query: 'shared-topic', limit: 10 }, auth);
    assert.equal(cmp.primaryConsumerId, 'primary-a');
    assert.equal(cmp.shadowConsumerId, 'shadow-b');
    assert.ok(cmp.overlapCount >= 1);
    assert.equal(typeof cmp.primaryLatencyMs, 'number');
    assert.equal(typeof cmp.shadowLatencyMs, 'number');

    const cut = orch.cutoverPrimary(ownerId, 'shadow-b');
    assert.equal(cut.previousPrimaryId, 'primary-a');
    assert.equal(cut.newPrimaryId, 'shadow-b');
    assert.equal(getEngineConsumer(store.db, ownerId, 'primary-a').role, 'rollback_ready');
    assert.equal(getEngineConsumer(store.db, ownerId, 'shadow-b').role, 'primary');

    const viaB = await orch.recallWithRouting(ownerId, { query: 'shared-topic', limit: 5 }, auth);
    assert.equal(viaB.consumerId, 'shadow-b');

    const rb = orch.rollbackPrimary(ownerId);
    assert.equal(rb.previousPrimaryId, 'shadow-b');
    assert.equal(rb.restoredPrimaryId, 'primary-a');
    assert.equal(getEngineConsumer(store.db, ownerId, 'primary-a').role, 'primary');
    assert.equal(getEngineConsumer(store.db, ownerId, 'shadow-b').role, 'shadow');

    store.bumpDatasetEpoch('fork_test');
    const blocked = await orch.recallWithRouting(ownerId, { query: 'shared-topic', limit: 5 }, auth);
    assert.equal(blocked.engineBlockedReason, 'needs_rebuild');
    assert.throws(() => orch.cutoverPrimary(ownerId, 'shadow-b'), /epoch|dataset/i);

    await orch.rebuildConsumer(ownerId, 'primary-a', 10);
    const restored = await orch.recallWithRouting(ownerId, { query: 'shared-topic', limit: 5 }, auth);
    assert.equal(restored.engineBlockedReason, null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cloud egress policy blocks private/sensitive in both EngineOrchestrator and MemoryJobWorker', async () => {
  const dir = tmpDir('kith-mem-egress-');
  const store = new MemoryCoreStore(dir);
  try {
    const ownerId = 'owner_cloud';
    const [evPub, evWork, evPriv, evSens] = store.appendEvents(ownerId, 'src', [
      { sourceEventId: 'c1', kind: 'note', actor: 'user', body: 'public announcement', occurredAt: '2026-01-01T00:00:00Z', sensitivity: 'public' },
      { sourceEventId: 'c2', kind: 'note', actor: 'user', body: 'work internal', occurredAt: '2026-01-02T00:00:00Z', sensitivity: 'work' },
      { sourceEventId: 'c3', kind: 'note', actor: 'user', body: 'private diary', occurredAt: '2026-01-03T00:00:00Z', sensitivity: 'private' },
      { sourceEventId: 'c4', kind: 'note', actor: 'user', body: 'sensitive token', occurredAt: '2026-01-04T00:00:00Z', sensitivity: 'sensitive' },
    ]);
    store.createMemory(ownerId, {
      kind: 'fact', subjectKey: 'pub', subject: 'PubKey', value: 'PubVal', appliesTo: 'global',
      basis: 'user_explicit', generatorVersion: '1', validFrom: '2026-01-01T00:00:00Z',
      sourceEventIds: [evPub.eventId], sensitivity: 'public',
    });
    store.createMemory(ownerId, {
      kind: 'fact', subjectKey: 'sec', subject: 'SecKey', value: 'SecVal', appliesTo: 'global',
      basis: 'user_explicit', generatorVersion: '1', validFrom: '2026-01-01T00:00:00Z',
      sourceEventIds: [evSens.eventId], sensitivity: 'sensitive',
    });
    assert.ok(evWork.eventId && evPriv.eventId);

    const cloudOrchAdapter = createInMemoryEngine('cloud-orch', { egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY });
    const orch = new EngineOrchestrator(store);
    orch.registerEngine({ ownerId, consumerId: 'cloud-1', adapter: cloudOrchAdapter, role: 'primary', egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY });
    const cu = await orch.catchUpConsumer(ownerId, 'cloud-1', 20);
    assert.equal(cu.ingested, 2);
    assert.equal(cu.denied, 4);
    assert.ok(cloudOrchAdapter.ingested.every((it) => it.sensitivity === 'public'));

    cloudOrchAdapter.ingested.length = 0;
    const rbOrch = await orch.rebuildConsumer(ownerId, 'cloud-1', 2);
    assert.equal(rbOrch.rebuiltCount, 2);
    assert.equal(rbOrch.deniedCount, 4);
    assert.ok(cloudOrchAdapter.ingested.every((it) => it.sensitivity === 'public'));

    const cloudWorkerAdapter = createInMemoryEngine('cloud-worker', { egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY });
    const worker = new MemoryJobWorker({ store, sidecar: cloudWorkerAdapter, batchSize: 20 });
    await worker.tick();
    assert.equal(cloudWorkerAdapter.ingested.length, 2);
    assert.ok(cloudWorkerAdapter.ingested.every((it) => it.sensitivity === 'public'));

    cloudWorkerAdapter.ingested.length = 0;
    const rbStream = await worker.rebuildSidecarBank(ownerId);
    assert.equal(rbStream.rebuiltCount, 2);
    assert.ok(cloudWorkerAdapter.clearCalls >= 1);
    assert.ok(cloudWorkerAdapter.ingested.every((it) => it.sensitivity === 'public'));

    const legacyCaptured = [];
    const legacyAdapter = {
      name: 'legacy-cloud',
      egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY,
      async ingest(_o, it) { legacyCaptured.push(it); return { docId: it.targetId }; },
      async recall() { return []; },
      async reflect() { return null; },
      async remove() {},
      async verifyRemoval() { return { clean: true, residualIds: [] }; },
      async rebuildBank(_o, items) { legacyCaptured.push(...items); return { rebuiltCount: items.length }; },
    };
    const legacyWorker = new MemoryJobWorker({ store, sidecar: legacyAdapter, batchSize: 20 });
    const rbLegacy = await legacyWorker.rebuildSidecarBank(ownerId);
    assert.equal(rbLegacy.rebuiltCount, 2);
    assert.ok(legacyCaptured.every((it) => it.sensitivity === 'public'));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recallWithRouting gates reflect on capabilities.reflect and verifies authorized citations', async () => {
  const dir = tmpDir('kith-mem-reflect-');
  const store = new MemoryCoreStore(dir);
  try {
    const ownerId = 'owner_ref';
    const auth = { ownerId, role: 'supervisor-reader' };
    const [ev] = store.appendEvents(ownerId, 'src', [
      { sourceEventId: 'r1', kind: 'note', actor: 'user', body: 'reflect-target alpha', occurredAt: '2026-01-01T00:00:00Z', sensitivity: 'public' },
    ]);
    const noReflect = createInMemoryEngine('no-ref', { capabilities: { lexical: true, reflect: false } });
    const withReflect = createInMemoryEngine('yes-ref', {
      capabilities: { lexical: true, reflect: true },
      reflectOverride: () => ({ text: 'Verified reflection', citedIds: [ev.eventId] }),
    });
    const badCiteReflect = createInMemoryEngine('bad-ref', {
      capabilities: { lexical: true, reflect: true },
      reflectOverride: () => ({ text: 'Leaked reflection', citedIds: ['unauthorized_id'] }),
    });
    const orch = new EngineOrchestrator(store);
    orch.registerEngine({ ownerId, consumerId: 'c-no', adapter: noReflect, role: 'primary' });
    orch.registerEngine({ ownerId, consumerId: 'c-yes', adapter: withReflect, role: 'shadow' });
    orch.registerEngine({ ownerId, consumerId: 'c-bad', adapter: badCiteReflect, role: 'shadow' });
    await orch.catchUpConsumer(ownerId, 'c-no', 10);
    await orch.catchUpConsumer(ownerId, 'c-yes', 10);
    await orch.catchUpConsumer(ownerId, 'c-bad', 10);

    const r1 = await orch.recallWithRouting(ownerId, { query: 'reflect-target', limit: 5 }, auth, { consumerId: 'c-no', includeReflect: true });
    assert.equal(noReflect.reflectCalls, 0);
    assert.equal(r1.reflectText, null);

    const r2 = await orch.recallWithRouting(ownerId, { query: 'reflect-target', limit: 5 }, auth, { consumerId: 'c-yes', includeReflect: true });
    assert.equal(withReflect.reflectCalls, 1);
    assert.equal(r2.reflectText, 'Verified reflection');

    const r3 = await orch.recallWithRouting(ownerId, { query: 'reflect-target', limit: 5 }, auth, { consumerId: 'c-bad', includeReflect: true });
    assert.equal(badCiteReflect.reflectCalls, 1);
    assert.equal(r3.reflectText, null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shadowCompare does not query primary twice when shadow is missing or invalid', async () => {
  const dir = tmpDir('kith-mem-noshadow-');
  const store = new MemoryCoreStore(dir);
  try {
    const ownerId = 'owner_noshadow';
    const auth = { ownerId, role: 'supervisor-reader' };
    store.appendEvents(ownerId, 'src', [
      { sourceEventId: 'ns1', kind: 'note', actor: 'user', body: 'solo-primary alpha', occurredAt: '2026-01-01T00:00:00Z', sensitivity: 'public' },
    ]);
    let primaryRecallCalls = 0;
    const basePrimary = createInMemoryEngine('solo-a');
    const primary = {
      ...basePrimary,
      async recall(owner, query, limit, opts) {
        primaryRecallCalls += 1;
        return basePrimary.recall(owner, query, limit, opts);
      },
    };
    const orch = new EngineOrchestrator(store);
    orch.registerEngine({ ownerId, consumerId: 'primary-solo', adapter: primary, role: 'primary' });
    await orch.catchUpConsumer(ownerId, 'primary-solo', 10);

    const cmpNoShadow = await orch.shadowCompare(ownerId, { query: 'solo-primary', limit: 5 }, auth);
    assert.equal(primaryRecallCalls, 1);
    assert.equal(cmpNoShadow.primaryConsumerId, 'primary-solo');
    assert.equal(cmpNoShadow.shadowConsumerId, null);
    assert.ok(cmpNoShadow.primaryIds.length >= 1);
    assert.deepEqual(cmpNoShadow.shadowIds, []);
    assert.deepEqual(cmpNoShadow.overlapIds, []);
    assert.equal(cmpNoShadow.overlapCount, 0);
    assert.deepEqual(cmpNoShadow.primaryOnly, cmpNoShadow.primaryIds);
    assert.deepEqual(cmpNoShadow.shadowOnly, []);
    assert.equal(cmpNoShadow.shadowLatencyMs, 0);
    assert.equal(cmpNoShadow.shadowResponse.consumerId, null);
    assert.equal(cmpNoShadow.shadowResponse.engineBlockedReason, 'no_consumer');
    assert.equal(cmpNoShadow.shadowResponse.sidecarStatus, 'disabled');
    assert.deepEqual(cmpNoShadow.shadowResponse.items, []);
    assert.equal(cmpNoShadow.shadowResponse.reflectText, null);

    let realShadowCalls = 0;
    const baseShadow = createInMemoryEngine('real-shadow');
    const realShadow = {
      ...baseShadow,
      async recall(owner, query, limit, opts) {
        realShadowCalls += 1;
        return baseShadow.recall(owner, query, limit, opts);
      },
    };
    orch.registerEngine({ ownerId, consumerId: 'shadow-real', adapter: realShadow, role: 'shadow' });
    await orch.catchUpConsumer(ownerId, 'shadow-real', 10);

    const cmpMissingId = await orch.shadowCompare(ownerId, { query: 'solo-primary', limit: 5 }, auth, { shadowConsumerId: 'does-not-exist' });
    assert.equal(primaryRecallCalls, 2);
    assert.equal(realShadowCalls, 0);
    assert.equal(cmpMissingId.shadowConsumerId, null);
    assert.equal(cmpMissingId.overlapCount, 0);
    assert.deepEqual(cmpMissingId.shadowIds, []);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('catchUpConsumer revokes previously ingested items reclassified to egress-denied sensitivity and ignores 404', async () => {
  const dir = tmpDir('kith-mem-revoke-');
  const store = new MemoryCoreStore(dir);
  try {
    const ownerId = 'owner_revoke';
    const [evPub] = store.appendEvents(ownerId, 'src', [
      { sourceEventId: 'rv1', kind: 'note', actor: 'user', body: 'originally public note', occurredAt: '2026-01-01T00:00:00Z', sensitivity: 'public' },
    ]);
    const memPub = store.createMemory(ownerId, {
      kind: 'fact', subjectKey: 'rv', subject: 'RvKey', value: 'RvVal', appliesTo: 'global',
      basis: 'user_explicit', generatorVersion: '1', validFrom: '2026-01-01T00:00:00Z',
      sourceEventIds: [evPub.eventId], sensitivity: 'public',
    });

    const removedCalls = [];
    const baseCloud = createInMemoryEngine('cloud-revoke', { egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY });
    const cloudAdapter = {
      ...baseCloud,
      async remove(owner, kind, id, rev) {
        removedCalls.push({ owner, kind, id, rev });
        return baseCloud.remove(owner, kind, id, rev);
      },
    };
    const orch = new EngineOrchestrator(store);
    orch.registerEngine({ ownerId, consumerId: 'cloud-rv', adapter: cloudAdapter, role: 'primary', egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY });

    const cu1 = await orch.catchUpConsumer(ownerId, 'cloud-rv', 20);
    assert.equal(cu1.ingested, 2);
    assert.equal(cu1.denied, 0);
    assert.equal((await cloudAdapter.recall(ownerId, 'originally public', 10)).length, 1);
    assert.equal((await cloudAdapter.recall(ownerId, 'RvVal', 10)).length, 1);

    // Simulate reclassification of both event and memory from public -> private/sensitive with new CDC entries.
    const nextEvSeq = store.currentSeq(ownerId) + 1;
    const nextMemSeq = nextEvSeq + 1;
    const now = '2026-01-02T00:00:00Z';
    store.db.prepare('UPDATE events SET sensitivity = ? WHERE owner_id = ? AND event_id = ?').run('private', ownerId, evPub.eventId);
    store.db.prepare('INSERT INTO changes (owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ownerId, nextEvSeq, 'event', evPub.eventId, null, 'event_reclassified', null, now);
    store.db.prepare('UPDATE memories SET sensitivity = ? WHERE owner_id = ? AND memory_id = ? AND revision = ?').run('sensitive', ownerId, memPub.memoryId, memPub.revision);
    store.db.prepare('INSERT INTO changes (owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ownerId, nextMemSeq, 'memory', memPub.memoryId, memPub.revision, 'memory_reclassified', null, now);

    const cu2 = await orch.catchUpConsumer(ownerId, 'cloud-rv', 20);
    assert.equal(cu2.ingested, 0);
    assert.equal(cu2.denied, 2);
    assert.equal(removedCalls.length, 2);
    assert.equal((await cloudAdapter.recall(ownerId, 'originally public', 10)).length, 0);
    assert.equal((await cloudAdapter.recall(ownerId, 'RvVal', 10)).length, 0);

    // 404 / not-found errors from adapter.remove on egress-denied items must be swallowed idempotently.
    const err404Adapter = {
      ...createInMemoryEngine('cloud-404', { egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY }),
      async remove() {
        const err = new Error('document missing');
        err.statusCode = 404;
        throw err;
      },
    };
    orch.registerEngine({ ownerId, consumerId: 'cloud-404', adapter: err404Adapter, role: 'shadow', egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY });
    const cu404 = await orch.catchUpConsumer(ownerId, 'cloud-404', 20);
    assert.equal(cu404.ok, true);
    assert.equal(cu404.denied, 4);

    // Non-404 errors must still propagate.
    const err500Adapter = {
      ...createInMemoryEngine('cloud-500', { egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY }),
      async remove() {
        const err = new Error('upstream failure');
        err.statusCode = 500;
        throw err;
      },
    };
    orch.registerEngine({ ownerId, consumerId: 'cloud-500', adapter: err500Adapter, role: 'shadow', egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY });
    await assert.rejects(() => orch.catchUpConsumer(ownerId, 'cloud-500', 20), /upstream failure/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scanChangeFeed strips payload fields on deleted event, memory, and artifact entries', () => {
  const dir = tmpDir('kith-mem-delstrip-');
  const store = new MemoryCoreStore(dir);
  try {
    const ownerId = 'owner_delstrip';
    const payload = Buffer.from('secret attachment', 'utf8');
    const digest = createHash('sha256').update(payload).digest('hex');
    store.blobs.putBuffer(digest, payload);
    const art = store.registerArtifact(ownerId, {
      digest, bytes: payload.length, mediaType: 'text/plain', filename: 'secret.txt',
      category: 'user_attachment', sensitivity: 'public', extensions: { 'ext.v1': { tag: 'art' } },
    });
    const [ev] = store.appendEvents(ownerId, 'src', [
      {
        sourceEventId: 'ds1', kind: 'note', actor: 'user', body: 'event to delete',
        occurredAt: '2026-01-01T00:00:00Z', sensitivity: 'public',
        artifactDigests: [digest], metadata: { secretMeta: 'keep-out' }, extensions: { 'voice.v1': { durationMs: 500 } },
      },
    ]);
    const mem = store.createMemory(ownerId, {
      kind: 'fact', subjectKey: 'ds', subject: 'DelKey', value: 'DelVal', appliesTo: 'global',
      basis: 'user_explicit', generatorVersion: '1', validFrom: '2026-01-01T00:00:00Z',
      sourceEventIds: [ev.eventId], artifactIds: [art.artifactId],
      metadata: { memoMeta: 'keep-out' }, extensions: { 'mem.v1': { confidence: 0.9 } }, sensitivity: 'public',
    });

    const seqBeforeDeletes = store.currentSeq(ownerId);
    const now = '2026-01-02T00:00:00Z';
    // Record deletion operations while underlying rows still exist in DB to verify hydration strips all payload fields.
    store.db.prepare('INSERT INTO changes (owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ownerId, seqBeforeDeletes + 1, 'event', ev.eventId, null, 'event_deleted', 'hash-ev', now);
    store.db.prepare('INSERT INTO changes (owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ownerId, seqBeforeDeletes + 2, 'memory', mem.memoryId, mem.revision, 'memory_withdrawn', 'hash-mem', now);
    store.db.prepare('INSERT INTO changes (owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ownerId, seqBeforeDeletes + 3, 'artifact', art.artifactId, null, 'artifact_deleted', 'hash-art', now);

    const page = scanChangeFeed(store, ownerId, seqBeforeDeletes, 10);
    assert.equal(page.entries.length, 3);
    for (const entry of page.entries) {
      assert.equal(entry.deleted, true);
      assert.equal(entry.text, null);
      assert.deepEqual(entry.artifactIds, []);
      assert.deepEqual(entry.relations, []);
      assert.equal(entry.metadata, null);
      assert.equal(entry.extensions, null);
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

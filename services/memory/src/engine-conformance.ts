import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CLOUD_EGRESS_POLICY, DEFAULT_LOCAL_EGRESS_POLICY } from './egress-policy.js';
import { EngineOrchestrator } from './engine-orchestrator.js';
import { getEngineConsumer } from './engine-registry.js';
import type { SidecarEngineAdapter, SidecarIngestItem } from './sidecar.js';
import { MemoryCoreStore } from './store.js';
import type { AuthContext } from './types.js';

export interface ConformanceAdapterInstance {
  adapter: SidecarEngineAdapter;
  cleanup?: () => Promise<void> | void;
}

export interface ConformanceCheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ConformanceSuiteResult {
  ok: boolean;
  checks: ConformanceCheckResult[];
}

function withTempStore<T>(fn: (store: MemoryCoreStore) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-mem-conf-'));
  const store = new MemoryCoreStore(dir);
  return fn(store).finally(() => {
    try { store.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

function wrapSpyAdapter(inner: SidecarEngineAdapter, captured: SidecarIngestItem[]): SidecarEngineAdapter {
  return {
    name: inner.name,
    capabilities: inner.capabilities,
    egressPolicy: inner.egressPolicy,
    async ingest(ownerId, item) {
      captured.push(item);
      return inner.ingest(ownerId, item);
    },
    ...(inner.ingestBatch ? {
      async ingestBatch(ownerId: string, items: readonly SidecarIngestItem[]) {
        captured.push(...items);
        return inner.ingestBatch!(ownerId, items);
      },
    } : {}),
    ...(inner.clearBank ? { clearBank: (ownerId: string) => inner.clearBank!(ownerId) } : {}),
    recall: (ownerId, query, limit, opts) => inner.recall(ownerId, query, limit, opts),
    reflect: (ownerId, query, maxChars, opts) => inner.reflect(ownerId, query, maxChars, opts),
    remove: (ownerId, kind, id, rev) => inner.remove(ownerId, kind, id, rev),
    verifyRemoval: (ownerId, kind, id, rev) => inner.verifyRemoval(ownerId, kind, id, rev),
    async rebuildBank(ownerId, items) {
      captured.push(...items);
      return inner.rebuildBank(ownerId, items);
    },
  };
}

function wrapSlowAdapter(inner: SidecarEngineAdapter, delayMs: number): SidecarEngineAdapter {
  return {
    name: `${inner.name}-slow`,
    capabilities: inner.capabilities,
    egressPolicy: inner.egressPolicy,
    ingest: (o, it) => inner.ingest(o, it),
    ...(inner.ingestBatch ? { ingestBatch: (o: string, its: readonly SidecarIngestItem[]) => inner.ingestBatch!(o, its) } : {}),
    ...(inner.clearBank ? { clearBank: (o: string) => inner.clearBank!(o) } : {}),
    async recall(ownerId, query, limit, opts) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, delayMs);
        opts?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
      return inner.recall(ownerId, query, limit, opts);
    },
    reflect: (o, q, m, opts) => inner.reflect(o, q, m, opts),
    remove: (o, k, id, r) => inner.remove(o, k, id, r),
    verifyRemoval: (o, k, id, r) => inner.verifyRemoval(o, k, id, r),
    rebuildBank: (o, its) => inner.rebuildBank(o, its),
  };
}

export async function runEngineConformanceSuite(
  factory: () => ConformanceAdapterInstance | Promise<ConformanceAdapterInstance>
): Promise<ConformanceSuiteResult> {
  const checks: ConformanceCheckResult[] = [];
  const ownerId = 'owner_conf';
  const auth: AuthContext = { ownerId, role: 'supervisor-reader' };

  const runCheck = async (name: string, fn: () => Promise<void>) => {
    await fn();
    checks.push({ name, ok: true });
  };

  await runCheck('paginated_streaming_rebuild', () => withTempStore(async (store) => {
    const inst = await factory();
    try {
      const orch = new EngineOrchestrator(store);
      const events = Array.from({ length: 5 }, (_, i) => ({
        sourceEventId: `rb-${i}`, kind: 'note', actor: 'user',
        body: `rebuild-token-${i} alpha`, occurredAt: `2026-01-0${i + 1}T00:00:00Z`, sensitivity: 'public' as const,
      }));
      store.appendEvents(ownerId, 'src', events);
      orch.registerEngine({ ownerId, consumerId: 'c1', adapter: inst.adapter, role: 'primary', egressPolicy: DEFAULT_LOCAL_EGRESS_POLICY });
      const rb = await orch.rebuildConsumer(ownerId, 'c1', 2);
      assert.equal(rb.ok, true);
      assert.equal(rb.rebuiltCount, 5);
      assert.equal(rb.cursorSeq, store.currentSeq(ownerId));
      const hits = await orch.recallWithRouting(ownerId, { query: 'rebuild-token-4', limit: 10 }, auth);
      assert.ok(hits.items.some((it) => it.text.includes('rebuild-token-4')));
      assert.equal(hits.engineBlockedReason, null);
    } finally { await inst.cleanup?.(); }
  }));

  await runCheck('incremental_catchup_and_late_artifact_attachment', () => withTempStore(async (store) => {
    const inst = await factory();
    try {
      const captured: SidecarIngestItem[] = [];
      const orch = new EngineOrchestrator(store);
      orch.registerEngine({ ownerId, consumerId: 'c1', adapter: wrapSpyAdapter(inst.adapter, captured), role: 'primary', egressPolicy: DEFAULT_LOCAL_EGRESS_POLICY });
      store.appendEvents(ownerId, 'src', [{
        sourceEventId: 'ev-att', kind: 'note', actor: 'user',
        body: 'late attachment memo', occurredAt: '2026-02-01T00:00:00Z', sensitivity: 'public',
      }]);
      const first = await orch.catchUpConsumer(ownerId, 'c1', 10);
      assert.equal(first.ok, true);
      assert.equal(first.ingested, 1);
      const bytes = Buffer.from('attachment payload', 'utf8');
      const digest = createHash('sha256').update(bytes).digest('hex');
      store.blobs.putBuffer(digest, bytes);
      const art = store.registerArtifact(ownerId, {
        digest, bytes: bytes.length, mediaType: 'text/plain', filename: 'note.txt', category: 'user_attachment', sensitivity: 'public',
      });
      const attachRes = store.appendEvents(ownerId, 'src', [{
        sourceEventId: 'ev-att', kind: 'note', actor: 'user',
        body: 'late attachment memo', occurredAt: '2026-02-01T00:00:00Z', sensitivity: 'public',
        artifactDigests: [digest],
      }]);
      assert.equal(attachRes[0].status, 'deduplicated');
      const second = await orch.catchUpConsumer(ownerId, 'c1', 10);
      assert.equal(second.ok, true);
      assert.equal(second.ingested, 1);
      assert.equal(second.cursorSeq, store.currentSeq(ownerId));
      const last = captured[captured.length - 1];
      const lastArts = Array.isArray(last?.metadata?.artifact_ids) ? last.metadata.artifact_ids : [];
      assert.ok(lastArts.includes(art.artifactId));
    } finally { await inst.cleanup?.(); }
  }));

  await runCheck('epoch_fork_invalidation', () => withTempStore(async (store) => {
    const inst = await factory();
    try {
      const orch = new EngineOrchestrator(store);
      store.appendEvents(ownerId, 'src', [{
        sourceEventId: 'ev-ep', kind: 'note', actor: 'user',
        body: 'epoch-fork-token', occurredAt: '2026-03-01T00:00:00Z', sensitivity: 'public',
      }]);
      orch.registerEngine({ ownerId, consumerId: 'c1', adapter: inst.adapter, role: 'primary', egressPolicy: DEFAULT_LOCAL_EGRESS_POLICY });
      await orch.rebuildConsumer(ownerId, 'c1', 10);
      store.bumpDatasetEpoch('conformance_fork');
      const cu = await orch.catchUpConsumer(ownerId, 'c1', 10);
      assert.equal(cu.ok, false);
      assert.equal(cu.reason, 'epoch_mismatch');
      assert.equal(getEngineConsumer(store.db, ownerId, 'c1')?.status, 'needs_rebuild');
      const blocked = await orch.recallWithRouting(ownerId, { query: 'epoch-fork-token', limit: 5 }, auth);
      assert.equal(blocked.engineBlockedReason, 'needs_rebuild');
      assert.ok(blocked.items.every((it) => it.source !== 'sidecar'));
      const rb = await orch.rebuildConsumer(ownerId, 'c1', 10);
      assert.equal(rb.ok, true);
      assert.equal(getEngineConsumer(store.db, ownerId, 'c1')?.status, 'ok');
      const after = await orch.recallWithRouting(ownerId, { query: 'epoch-fork-token', limit: 5 }, auth);
      assert.equal(after.engineBlockedReason, null);
    } finally { await inst.cleanup?.(); }
  }));

  await runCheck('forget_zero_residual', () => withTempStore(async (store) => {
    const inst = await factory();
    try {
      const orch = new EngineOrchestrator(store);
      const [evRes] = store.appendEvents(ownerId, 'src', [{
        sourceEventId: 'ev-fgt', kind: 'note', actor: 'user',
        body: 'secret-forget-token', occurredAt: '2026-04-01T00:00:00Z', sensitivity: 'public',
      }]);
      orch.registerEngine({ ownerId, consumerId: 'c1', adapter: inst.adapter, role: 'primary', egressPolicy: DEFAULT_LOCAL_EGRESS_POLICY });
      await orch.catchUpConsumer(ownerId, 'c1', 10);
      store.forgetSource(ownerId, { targetKind: 'event', targetId: evRes.eventId!, operationId: 'op-fgt-1' });
      const cu = await orch.catchUpConsumer(ownerId, 'c1', 10);
      assert.equal(cu.ok, true);
      assert.equal(cu.removed, 1);
      const check = await inst.adapter.verifyRemoval(ownerId, 'event', evRes.eventId!);
      assert.equal(check.clean, true);
      assert.deepEqual(check.residualIds, []);
      const recalled = await orch.recallWithRouting(ownerId, { query: 'secret-forget-token', limit: 5 }, auth);
      assert.ok(recalled.items.every((it) => it.id !== evRes.eventId));
    } finally { await inst.cleanup?.(); }
  }));

  await runCheck('pre_egress_privacy_gate', () => withTempStore(async (store) => {
    const inst = await factory();
    try {
      const captured: SidecarIngestItem[] = [];
      const orch = new EngineOrchestrator(store);
      store.appendEvents(ownerId, 'src', [
        { sourceEventId: 'p1', kind: 'note', actor: 'user', body: 'cloud-public-ok', occurredAt: '2026-05-01T00:00:00Z', sensitivity: 'public' },
        { sourceEventId: 'p2', kind: 'note', actor: 'user', body: 'cloud-private-deny', occurredAt: '2026-05-02T00:00:00Z', sensitivity: 'private' },
        { sourceEventId: 'p3', kind: 'note', actor: 'user', body: 'cloud-sensitive-deny', occurredAt: '2026-05-03T00:00:00Z', sensitivity: 'sensitive' },
      ]);
      orch.registerEngine({ ownerId, consumerId: 'cloud', adapter: wrapSpyAdapter(inst.adapter, captured), role: 'shadow', egressPolicy: DEFAULT_CLOUD_EGRESS_POLICY });
      const cu = await orch.catchUpConsumer(ownerId, 'cloud', 20);
      assert.equal(cu.ok, true);
      assert.equal(cu.ingested, 1);
      assert.equal(cu.denied, 2);
      assert.ok(captured.every((it) => it.sensitivity === 'public'));
      captured.length = 0;
      const rb = await orch.rebuildConsumer(ownerId, 'cloud', 2);
      assert.equal(rb.rebuiltCount, 1);
      assert.equal(rb.deniedCount, 2);
      assert.ok(captured.every((it) => it.sensitivity === 'public'));
    } finally { await inst.cleanup?.(); }
  }));

  await runCheck('slow_engine_isolation', () => withTempStore(async (store) => {
    const inst = await factory();
    try {
      const orch = new EngineOrchestrator(store);
      store.appendEvents(ownerId, 'src', [{
        sourceEventId: 'ev-slow', kind: 'note', actor: 'user',
        body: 'sqlite-fallback-token', occurredAt: '2026-06-01T00:00:00Z', sensitivity: 'public',
      }]);
      orch.registerEngine({ ownerId, consumerId: 'slow', adapter: wrapSlowAdapter(inst.adapter, 400), role: 'primary', egressPolicy: DEFAULT_LOCAL_EGRESS_POLICY });
      await orch.catchUpConsumer(ownerId, 'slow', 10);
      const started = Date.now();
      const res = await orch.recallWithRouting(ownerId, { query: 'sqlite-fallback-token', limit: 5 }, auth, { budgetMs: 40 });
      assert.ok(Date.now() - started < 350);
      assert.equal(res.degraded, true);
      assert.equal(res.sidecarStatus, 'timeout');
      assert.ok(res.items.some((it) => it.text.includes('sqlite-fallback-token')));
    } finally { await inst.cleanup?.(); }
  }));

  return { ok: checks.every((c) => c.ok), checks };
}

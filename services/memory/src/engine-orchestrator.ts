import { scanChangeFeed, scanRebuildBatches } from './change-stream.js';
import { getDatasetInfo } from './dataset-lineage.js';
import { DEFAULT_LOCAL_EGRESS_POLICY, type EngineEgressPolicy, evaluateEgress } from './egress-policy.js';
import {
  type EngineConsumerRecord, type EngineConsumerRole, type EngineConsumerStatus,
  ensureEngineConsumerSchema, getEngineConsumer, listEngineConsumers,
  markStaleEpochConsumers, registerEngineConsumer, setConsumerRole, setConsumerStatus, updateConsumerCursor,
} from './engine-registry.js';
import { MemoryQueryEngine } from './query.js';
import { clampSidecarBudgetMs, DEFAULT_RECALL_SIDECAR_BUDGET_MS, runSidecarWithBudget } from './query-helpers.js';
import { type EngineCapabilities, type SidecarEngineAdapter, type SidecarIngestItem, SidecarTelemetryTracker } from './sidecar.js';
import type { MemoryCoreStore } from './store.js';
import { type AuthContext, MemoryError, type RecallRequest, type RecallResponse, type SidecarCandidate } from './types.js';

export interface RegisterEngineInput {
  ownerId: string; consumerId: string; adapter: SidecarEngineAdapter; role: EngineConsumerRole;
  engineVersion?: string; capabilities?: EngineCapabilities; egressPolicy?: EngineEgressPolicy;
}
export interface CatchUpResult {
  ok: boolean; reason?: string; processed: number; ingested: number;
  removed: number; denied: number; cursorSeq: number; hasMore: boolean; status: EngineConsumerStatus;
}
export interface RebuildConsumerResult {
  ok: boolean; datasetId: string; epoch: number; cursorSeq: number;
  rebuiltCount: number; deniedCount: number; status: EngineConsumerStatus;
}
export interface RoutedRecallResult extends RecallResponse {
  consumerId: string | null; engineBlockedReason: string | null;
  sidecarStatus?: string; sidecarLatencyMs?: number; reflectText?: string | null;
}
export interface ShadowCompareResult {
  primaryConsumerId: string | null; shadowConsumerId: string | null;
  primaryIds: string[]; shadowIds: string[]; overlapIds: string[]; overlapCount: number;
  primaryOnly: string[]; shadowOnly: string[]; primaryLatencyMs: number; shadowLatencyMs: number;
  primaryResponse: RoutedRecallResult; shadowResponse: RoutedRecallResult;
}

export class EngineOrchestrator {
  private readonly query: MemoryQueryEngine;
  private readonly adapters = new Map<string, SidecarEngineAdapter>();
  private readonly telemetry = new Map<string, SidecarTelemetryTracker>();

  constructor(private readonly store: MemoryCoreStore, query?: MemoryQueryEngine) {
    this.query = query ?? new MemoryQueryEngine(store);
    ensureEngineConsumerSchema(store.db);
  }

  private key(ownerId: string, consumerId: string): string { return `${ownerId}\0${consumerId}`; }
  private syncEpoch(ownerId: string) {
    const ds = getDatasetInfo(this.store.db);
    markStaleEpochConsumers(this.store.db, ownerId, ds.datasetId, ds.epoch);
    return ds;
  }
  private audit(ownerId: string, action: string, detail: Record<string, unknown>): void {
    this.store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(ownerId, action, JSON.stringify(detail), new Date().toISOString());
  }
  private requireConsumer(ownerId: string, consumerId: string): { rec: EngineConsumerRecord; adapter: SidecarEngineAdapter } {
    const rec = getEngineConsumer(this.store.db, ownerId, consumerId);
    const adapter = this.adapters.get(this.key(ownerId, consumerId));
    if (!rec || !adapter) {
      throw new MemoryError('CONSUMER_NOT_FOUND', `Engine consumer '${consumerId}' not registered for owner '${ownerId}'`, 404);
    }
    return { rec, adapter };
  }

  registerEngine(input: RegisterEngineInput): EngineConsumerRecord {
    this.store.ensureOwner(input.ownerId);
    const ds = this.syncEpoch(input.ownerId);
    const existing = getEngineConsumer(this.store.db, input.ownerId, input.consumerId);
    const k = this.key(input.ownerId, input.consumerId);
    this.adapters.set(k, input.adapter);
    if (!this.telemetry.has(k)) this.telemetry.set(k, new SidecarTelemetryTracker(true));
    const matchesEpoch = existing ? (existing.datasetId === ds.datasetId && existing.epoch === ds.epoch) : true;
    const status: EngineConsumerStatus = existing ? (matchesEpoch ? existing.status : 'needs_rebuild') : 'catching_up';
    return registerEngineConsumer(this.store.db, {
      ownerId: input.ownerId, consumerId: input.consumerId,
      datasetId: existing ? existing.datasetId : ds.datasetId,
      epoch: existing ? existing.epoch : ds.epoch,
      engineName: input.adapter.name, engineVersion: input.engineVersion,
      role: input.role, status, cursorSeq: existing ? existing.cursorSeq : 0,
      capabilities: input.capabilities ?? input.adapter.capabilities ?? {},
      egressPolicy: input.egressPolicy ?? input.adapter.egressPolicy ?? DEFAULT_LOCAL_EGRESS_POLICY,
    });
  }

  async catchUpConsumer(ownerId: string, consumerId: string, batchSize = 100): Promise<CatchUpResult> {
    const ds = this.syncEpoch(ownerId);
    const { rec, adapter } = this.requireConsumer(ownerId, consumerId);
    if (rec.datasetId !== ds.datasetId || rec.epoch !== ds.epoch || rec.status === 'needs_rebuild') {
      setConsumerStatus(this.store.db, ownerId, consumerId, 'needs_rebuild');
      return { ok: false, reason: 'epoch_mismatch', processed: 0, ingested: 0, removed: 0, denied: 0, cursorSeq: rec.cursorSeq, hasMore: false, status: 'needs_rebuild' };
    }
    if (rec.status === 'quarantined') {
      return { ok: false, reason: 'quarantined', processed: 0, ingested: 0, removed: 0, denied: 0, cursorSeq: rec.cursorSeq, hasMore: false, status: 'quarantined' };
    }
    const page = scanChangeFeed(this.store, ownerId, rec.cursorSeq, batchSize);
    let ingested = 0;
    let removed = 0;
    let denied = 0;
    for (const entry of page.entries) {
      if (entry.targetKind !== 'event' && entry.targetKind !== 'memory') continue;
      if (entry.deleted) {
        await adapter.remove(ownerId, entry.targetKind, entry.targetId, entry.revision ?? undefined);
        removed += 1;
        if (entry.operation === 'event_deleted' || entry.operation === 'memory_deleted') {
          const check = await adapter.verifyRemoval(ownerId, entry.targetKind, entry.targetId, entry.revision ?? undefined);
          if (!check.clean) {
            setConsumerStatus(this.store.db, ownerId, consumerId, 'quarantined');
            this.audit(ownerId, 'consumer_quarantined', { consumerId, targetKind: entry.targetKind, targetId: entry.targetId, residualIds: check.residualIds });
            return { ok: false, reason: 'quarantined_residual_observation', processed: ingested + removed + denied, ingested, removed, denied, cursorSeq: rec.cursorSeq, hasMore: true, status: 'quarantined' };
          }
        }
        continue;
      }
      if (!evaluateEgress(rec.egressPolicy, { sensitivity: entry.sensitivity, scope: entry.scope, deleted: false }).allowed) {
        try {
          await adapter.remove(ownerId, entry.targetKind, entry.targetId, entry.revision ?? undefined);
        } catch (err) {
          const e = err as { statusCode?: number; status?: number; code?: string; message?: string };
          if (e?.statusCode !== 404 && e?.status !== 404 && !/\b404\b|not[\s_-]?found/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`)) throw err;
        }
        denied += 1;
        continue;
      }
      if (entry.text === null) continue;
      const item: SidecarIngestItem = {
        targetKind: entry.targetKind, targetId: entry.targetId,
        ...(entry.revision !== null ? { revision: entry.revision } : {}),
        text: entry.text, occurredAt: entry.occurredAt,
        ...(entry.scope ? { workId: entry.scope } : {}),
        sensitivity: entry.sensitivity,
        metadata: {
          ...(entry.metadata ?? {}), sensitivity: entry.sensitivity,
          ...(entry.artifactIds.length > 0 ? { artifact_ids: entry.artifactIds } : {}),
          ...(entry.relations.length > 0 ? { relations: entry.relations } : {}),
          ...(entry.extensions ? { extensions: entry.extensions } : {}),
        },
      };
      await adapter.ingest(ownerId, item);
      ingested += 1;
    }
    const nextStatus: EngineConsumerStatus = page.hasMore ? 'catching_up' : 'ok';
    updateConsumerCursor(this.store.db, ownerId, consumerId, page.nextSeq, ds.datasetId, ds.epoch, nextStatus);
    return { ok: true, processed: page.entries.length, ingested, removed, denied, cursorSeq: page.nextSeq, hasMore: page.hasMore, status: nextStatus };
  }

  async rebuildConsumer(ownerId: string, consumerId: string, batchSize = 100): Promise<RebuildConsumerResult> {
    const { rec, adapter } = this.requireConsumer(ownerId, consumerId);
    const ds = getDatasetInfo(this.store.db);
    const snapshotSeq = this.store.currentSeq(ownerId);
    setConsumerStatus(this.store.db, ownerId, consumerId, 'catching_up');
    let rebuiltCount = 0;
    let deniedCount = 0;
    const filterBatch = (rawBatch: readonly SidecarIngestItem[]) => rawBatch.filter((it) => {
      const ok = evaluateEgress(rec.egressPolicy, { sensitivity: it.sensitivity, scope: it.workId ?? null, deleted: false }).allowed;
      if (!ok) deniedCount += 1;
      return ok;
    });
    if (adapter.clearBank) {
      await adapter.clearBank(ownerId);
      for (const rawBatch of scanRebuildBatches(this.store, ownerId, snapshotSeq, batchSize)) {
        const allowed = filterBatch(rawBatch);
        if (allowed.length === 0) continue;
        if (adapter.ingestBatch) rebuiltCount += (await adapter.ingestBatch(ownerId, allowed)).count;
        else for (const it of allowed) { await adapter.ingest(ownerId, it); rebuiltCount += 1; }
      }
    } else {
      const items: SidecarIngestItem[] = [];
      for (const rawBatch of scanRebuildBatches(this.store, ownerId, snapshotSeq, batchSize)) items.push(...filterBatch(rawBatch));
      rebuiltCount = (await adapter.rebuildBank(ownerId, items)).rebuiltCount;
    }
    updateConsumerCursor(this.store.db, ownerId, consumerId, snapshotSeq, ds.datasetId, ds.epoch, 'ok');
    return { ok: true, datasetId: ds.datasetId, epoch: ds.epoch, cursorSeq: snapshotSeq, rebuiltCount, deniedCount, status: 'ok' };
  }

  async recallWithRouting(
    ownerId: string,
    req: RecallRequest,
    auth: AuthContext,
    opts?: { consumerId?: string; budgetMs?: number; includeReflect?: boolean }
  ): Promise<RoutedRecallResult> {
    const ds = this.syncEpoch(ownerId);
    const consumers = listEngineConsumers(this.store.db, ownerId);
    const rec = opts?.consumerId
      ? consumers.find((c) => c.consumerId === opts.consumerId) ?? null
      : consumers.find((c) => c.role === 'primary') ?? null;
    if (!rec) return { ...this.query.recall(req, auth, [], { sidecarStatus: 'disabled' }), consumerId: null, engineBlockedReason: 'no_consumer', reflectText: null };
    const adapter = this.adapters.get(this.key(ownerId, rec.consumerId));
    if (!adapter) return { ...this.query.recall(req, auth, [], { sidecarFailed: true, sidecarStatus: 'error' }), consumerId: rec.consumerId, engineBlockedReason: 'adapter_missing', reflectText: null };
    if (rec.datasetId !== ds.datasetId || rec.epoch !== ds.epoch || rec.status === 'needs_rebuild') {
      setConsumerStatus(this.store.db, ownerId, rec.consumerId, 'needs_rebuild');
      return { ...this.query.recall(req, auth, [], { sidecarFailed: true, sidecarStatus: 'error' }), consumerId: rec.consumerId, engineBlockedReason: 'needs_rebuild', reflectText: null };
    }
    if (rec.status === 'quarantined' || rec.status === 'offline') {
      return { ...this.query.recall(req, auth, [], { sidecarFailed: true, sidecarStatus: rec.status === 'quarantined' ? 'quarantined' : 'error' }), consumerId: rec.consumerId, engineBlockedReason: rec.status, reflectText: null };
    }
    const budgetMs = clampSidecarBudgetMs(opts?.budgetMs, DEFAULT_RECALL_SIDECAR_BUDGET_MS);
    const tracker = this.telemetry.get(this.key(ownerId, rec.consumerId));
    const started = Date.now();
    const callRes = await runSidecarWithBudget<SidecarCandidate[]>(
      (o) => adapter.recall(ownerId, req.query, Math.max(10, (req.limit ?? 5) * 3), o), budgetMs, tracker
    );
    const recalled = this.query.recall(req, auth, callRes.ok && callRes.value ? callRes.value : [], {
      sidecarFailed: !callRes.ok, sidecarStatus: callRes.status, sidecarLatencyMs: callRes.latencyMs,
    });
    let reflectText: string | null = null;
    if (opts?.includeReflect && rec.capabilities.reflect === true && callRes.ok) {
      const remaining = budgetMs - (Date.now() - started);
      if (remaining > 0) {
        const refRes = await runSidecarWithBudget((o) => adapter.reflect(ownerId, req.query, req.maxChars ?? 2000, o), remaining, tracker);
        const allowedIds = new Set<string>([...recalled.items.map((i) => i.id), ...recalled.recentUnextractedEvents.map((i) => i.id)]);
        if (refRes.ok && refRes.value?.text && refRes.value.citedIds.length > 0 && refRes.value.citedIds.every((id) => allowedIds.has(id))) {
          reflectText = refRes.value.text;
        }
      }
    }
    return { ...recalled, consumerId: rec.consumerId, engineBlockedReason: null, reflectText };
  }

  async shadowCompare(
    ownerId: string,
    req: RecallRequest,
    auth: AuthContext,
    opts?: { shadowConsumerId?: string; budgetMs?: number }
  ): Promise<ShadowCompareResult> {
    const consumers = listEngineConsumers(this.store.db, ownerId);
    const primaryRec = consumers.find((c) => c.role === 'primary') ?? null;
    const shadowRec = opts?.shadowConsumerId
      ? consumers.find((c) => c.consumerId === opts.shadowConsumerId) ?? null
      : consumers.find((c) => c.role === 'shadow') ?? null;
    const pStart = Date.now();
    const sStart = Date.now();
    const [primaryResponse, shadowOrNull] = await Promise.all([
      this.recallWithRouting(ownerId, req, auth, { consumerId: primaryRec?.consumerId, budgetMs: opts?.budgetMs }),
      shadowRec
        ? this.recallWithRouting(ownerId, req, auth, { consumerId: shadowRec.consumerId, budgetMs: opts?.budgetMs })
        : Promise.resolve(null),
    ]);
    const shadowResponse: RoutedRecallResult = shadowOrNull ?? {
      items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
      committedSeq: primaryResponse.committedSeq, indexedThrough: primaryResponse.indexedThrough,
      extractedThrough: primaryResponse.extractedThrough, indexLagSeq: primaryResponse.indexLagSeq,
      tailScanned: false, engineStatus: primaryResponse.engineStatus, degraded: false,
      consumerId: null, engineBlockedReason: 'no_consumer', sidecarStatus: 'disabled', reflectText: null,
    };
    const primaryIds = primaryResponse.items.map((i) => i.id);
    const shadowIds = shadowResponse.items.map((i) => i.id);
    const pSet = new Set(primaryIds);
    const sSet = new Set(shadowIds);
    const overlapIds = primaryIds.filter((id) => sSet.has(id));
    return {
      primaryConsumerId: primaryRec?.consumerId ?? null, shadowConsumerId: shadowRec?.consumerId ?? null,
      primaryIds, shadowIds, overlapIds, overlapCount: overlapIds.length,
      primaryOnly: primaryIds.filter((id) => !sSet.has(id)),
      shadowOnly: shadowIds.filter((id) => !pSet.has(id)),
      primaryLatencyMs: primaryResponse.sidecarLatencyMs ?? (Date.now() - pStart),
      shadowLatencyMs: shadowOrNull ? (shadowOrNull.sidecarLatencyMs ?? (Date.now() - sStart)) : 0,
      primaryResponse, shadowResponse,
    };
  }

  cutoverPrimary(ownerId: string, newConsumerId: string) {
    const ds = this.syncEpoch(ownerId);
    return this.store.tx(() => {
      const target = getEngineConsumer(this.store.db, ownerId, newConsumerId);
      if (!target) throw new MemoryError('CONSUMER_NOT_FOUND', `Consumer '${newConsumerId}' not found`, 404);
      if (target.datasetId !== ds.datasetId || target.epoch !== ds.epoch) {
        throw new MemoryError('EPOCH_MISMATCH', `Consumer '${newConsumerId}' is not on current dataset/epoch`, 409);
      }
      if (target.status !== 'ok') {
        throw new MemoryError('CONSUMER_NOT_READY', `Consumer '${newConsumerId}' status is '${target.status}', expected 'ok'`, 409);
      }
      const prevPrimary = listEngineConsumers(this.store.db, ownerId).find((c) => c.role === 'primary' && c.consumerId !== newConsumerId) ?? null;
      if (prevPrimary) setConsumerRole(this.store.db, ownerId, prevPrimary.consumerId, 'rollback_ready');
      setConsumerRole(this.store.db, ownerId, newConsumerId, 'primary');
      this.audit(ownerId, 'engine_cutover', { previousPrimaryId: prevPrimary?.consumerId ?? null, newPrimaryId: newConsumerId, datasetId: ds.datasetId, epoch: ds.epoch });
      return { previousPrimaryId: prevPrimary?.consumerId ?? null, newPrimaryId: newConsumerId, datasetId: ds.datasetId, epoch: ds.epoch };
    });
  }

  rollbackPrimary(ownerId: string) {
    const ds = this.syncEpoch(ownerId);
    return this.store.tx(() => {
      const all = listEngineConsumers(this.store.db, ownerId);
      const currentPrimary = all.find((c) => c.role === 'primary') ?? null;
      const target = all.find((c) => c.role === 'rollback_ready') ?? null;
      if (!target) throw new MemoryError('NO_ROLLBACK_TARGET', 'No rollback_ready consumer available', 409);
      if (target.datasetId !== ds.datasetId || target.epoch !== ds.epoch || target.status !== 'ok') {
        throw new MemoryError('ROLLBACK_TARGET_UNHEALTHY', `Rollback target '${target.consumerId}' is not healthy on current epoch`, 409);
      }
      if (currentPrimary) setConsumerRole(this.store.db, ownerId, currentPrimary.consumerId, 'shadow');
      setConsumerRole(this.store.db, ownerId, target.consumerId, 'primary');
      this.audit(ownerId, 'engine_rollback', { previousPrimaryId: currentPrimary?.consumerId ?? null, restoredPrimaryId: target.consumerId, datasetId: ds.datasetId, epoch: ds.epoch });
      return { previousPrimaryId: currentPrimary?.consumerId ?? null, restoredPrimaryId: target.consumerId, datasetId: ds.datasetId, epoch: ds.epoch };
    });
  }
}

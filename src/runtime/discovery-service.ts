import type { DiscoveryCollectorPort, DiscoveryRepo } from '../contracts/discovery-repo.js';
import type {
  DiscoveryCollectBatch,
  DiscoveryDetail,
  DiscoveryFeedbackKind,
  DiscoveryFeedbackRecord,
  DiscoveryFeedbackScope,
  DiscoveryRecord,
  DiscoverySettings,
  DiscoverySourceConfig,
  DiscoverySourceCursorRecord,
  DiscoverySourceKind,
  DiscoveryStatus,
  ShareTargetInfo,
  UpsertDiscoveryResearchInput,
} from '../contracts/discovery-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type { MessageRepo, NotifierPort } from '../contracts/ports.js';
import type { DispatchTaskInput, DispatchTaskResult, TaskReceipt, TaskRecord } from '../contracts/types.js';
import { canonicalizeUrl, extractEntityKey } from '../domain/discovery/canonicalize.js';
import { computeExplorationMix, scoreDiscoveryCandidate } from '../domain/discovery/scoring.js';
import {
  dispatchAutoCreationHandoffs, handoffDiscoveryToCreation, onCreationTaskCompleted,
  reconcilePendingCreationDeliveries, reviewCreationDelivery, type CreationDeps, type CreationHandoffResult,
} from './discovery-creation.js';
import { dispatchAutoResearchRound, recoverFailedResearchTask, type AutoResearchResult } from './discovery-research.js';
import {
  applyDiscoveryFeedback, deliverDiscoveryShares, listVerifiedPrivateShareTargets,
  resolveChatDiscoveryContext, type ShareBatchResult, type ShareDeps,
} from './discovery-share.js';

export interface DiscoveryServiceDeps {
  repo: DiscoveryRepo;
  collectors: Partial<Record<DiscoverySourceKind, DiscoveryCollectorPort>>;
  getSettings: () => DiscoverySettings;
  messageRepo?: Pick<MessageRepo, 'append' | 'getById' | 'listRecent'>;
  eventBus?: Pick<EventBusPort, 'emit'>;
  notifier?: Pick<NotifierPort, 'namedTargets'>;
  enqueuePrivateNotice?: ShareDeps['enqueuePrivateNotice'];
  invalidateChatScope?: (scopeId: string) => void;
  dispatchResearchTask?: (input: DispatchTaskInput) => DispatchTaskResult;
  isSystemBusy?: () => boolean;
  getWorkstreamAutonomy?: (slug: string) => string | undefined;
  dispatchCreationTask?: CreationDeps['dispatchCreationTask'];
  hashArtifact?: (relPath: string) => string | null;
  inspectArtifact?: CreationDeps['inspectArtifact'];
}

export interface DiscoveryCollectSummary {
  sourceKey: string;
  source: DiscoverySourceKind;
  ok: boolean;
  insertedItems: number;
  deduplicatedItems: number;
  createdDiscoveries: number;
  mergedDiscoveries: number;
  gap?: string;
  error?: string;
}

export class DiscoveryService {
  private readonly activeKeys = new Set<string>();

  constructor(private readonly deps: DiscoveryServiceDeps) {}

  getSettings(): DiscoverySettings {
    return this.deps.getSettings();
  }

  listDiscoveries(query?: { status?: DiscoveryStatus; limit?: number }): DiscoveryRecord[] {
    return this.deps.repo.listDiscoveries(query);
  }

  getDiscovery(id: string): DiscoveryDetail | null {
    return this.deps.repo.getDiscovery(id);
  }

  listCursors(): DiscoverySourceCursorRecord[] {
    return this.deps.repo.listCursors();
  }

  getExplorationBudget(total: number) {
    return computeExplorationMix(total);
  }

  saveResearch(input: UpsertDiscoveryResearchInput): DiscoveryRecord | null {
    return this.deps.repo.upsertResearch(input);
  }

  recordFeedback(input: {
    discoveryId?: string;
    scope?: DiscoveryFeedbackScope;
    kind: DiscoveryFeedbackKind;
    note?: string;
    sourceKey?: string;
  }): { feedback: DiscoveryFeedbackRecord; discovery: DiscoveryRecord | null; taskId?: string } {
    return applyDiscoveryFeedback(this.shareDeps(), input);
  }

  listShareTargets(): ShareTargetInfo[] {
    return listVerifiedPrivateShareTargets(this.deps.notifier);
  }

  deliverSelectedShares(nowMs = Date.now()): Promise<ShareBatchResult> {
    return deliverDiscoveryShares(this.shareDeps(), nowMs);
  }

  resolveChatContext(userText: string): string | undefined {
    return resolveChatDiscoveryContext(this.shareDeps(), userText);
  }

  handoffToCreation(input: { discoveryId: string; targetSlug?: string; angleKey?: string; customAngle?: string; revisionReason?: string; clientKey?: string; triggeredBy?: 'user' | 'auto' }): CreationHandoffResult {
    return handoffDiscoveryToCreation(this.creationDeps(), input);
  }

  dispatchAutoResearchRound(nowMs = Date.now()): AutoResearchResult {
    return dispatchAutoResearchRound({
      repo: this.deps.repo, getSettings: this.deps.getSettings,
      dispatchResearchTask: this.deps.dispatchResearchTask, isSystemBusy: this.deps.isSystemBusy,
    }, nowMs);
  }

  dispatchAutoCreationHandoffs(): CreationHandoffResult[] {
    return dispatchAutoCreationHandoffs(this.creationDeps());
  }

  onTaskCompleted(receipt: TaskReceipt, rawOutput?: string, taskPayloadJson?: string): boolean {
    const recovered = recoverFailedResearchTask(this.deps.repo, receipt, taskPayloadJson);
    const created = onCreationTaskCompleted(this.creationDeps(), receipt, rawOutput);
    return recovered || created;
  }

  reviewCreationDelivery(input: { deliveryId: string; action: 'select' | 'revise' | 'reject'; reason?: string; expectedSha256?: string; clientKey?: string }) {
    return reviewCreationDelivery(this.creationDeps(), input);
  }

  reconcilePendingDeliveries(lookupTask: (taskId: string) => TaskRecord | null, readArtifact?: (path: string) => string | null): number {
    return reconcilePendingCreationDeliveries(this.creationDeps(), lookupTask, readArtifact);
  }

  private shareDeps(): ShareDeps {
    return {
      repo: this.deps.repo, getSettings: this.deps.getSettings, messageRepo: this.deps.messageRepo,
      eventBus: this.deps.eventBus, notifier: this.deps.notifier, enqueuePrivateNotice: this.deps.enqueuePrivateNotice,
      invalidateChatScope: this.deps.invalidateChatScope, dispatchResearchTask: this.deps.dispatchResearchTask,
      onMakeVideo: (discoveryId, note) => this.handoffToCreation({ discoveryId, customAngle: note, triggeredBy: 'user' }),
    };
  }

  private creationDeps(): CreationDeps {
    return {
      repo: this.deps.repo, getSettings: this.deps.getSettings,
      getWorkstreamAutonomy: this.deps.getWorkstreamAutonomy,
      dispatchCreationTask: this.deps.dispatchCreationTask,
      hashArtifact: this.deps.hashArtifact,
      inspectArtifact: this.deps.inspectArtifact,
    };
  }

  private nextIso(cfg: DiscoverySourceConfig, failures: number, ok: boolean, nowMs: number): string {
    const baseSec = Math.max(60, cfg.intervalSec ?? 3600);
    if (ok) return new Date(nowMs + baseSec * 1000).toISOString();
    const mult = Math.min(4, 2 ** Math.min(3, failures));
    return new Date(nowMs + baseSec * mult * 1000).toISOString();
  }

  async collectSource(cfg: DiscoverySourceConfig, nowMs = Date.now()): Promise<DiscoveryCollectSummary> {
    if (this.activeKeys.has(cfg.key)) {
      return { sourceKey: cfg.key, source: cfg.source, ok: true, insertedItems: 0, deduplicatedItems: 0, createdDiscoveries: 0, mergedDiscoveries: 0 };
    }
    const collector = this.deps.collectors[cfg.source];
    if (!collector) {
      return { sourceKey: cfg.key, source: cfg.source, ok: false, insertedItems: 0, deduplicatedItems: 0, createdDiscoveries: 0, mergedDiscoveries: 0, error: `Unsupported source: ${cfg.source}` };
    }
    this.activeKeys.add(cfg.key);
    try {
      const state = this.deps.repo.getCursor(cfg.key);
      const accountScope = cfg.accountScope || 'public';
      let batch: DiscoveryCollectBatch;
      try {
        batch = await collector.collect(cfg, state);
      } catch (err) {
        batch = { ok: false, items: [], error: err instanceof Error ? err.message : String(err) };
      }

      const checkedAt = new Date(nowMs).toISOString();
      const failures = batch.skipped ? (state?.consecutiveFailures ?? 0) : batch.ok ? 0 : (state?.consecutiveFailures ?? 0) + 1;
      const enriched = batch.items.map((item) => ({
        ...item,
        accountScope: item.accountScope || accountScope,
        canonicalUrl: item.canonicalUrl ?? canonicalizeUrl(item.url),
        entityKey: item.entityKey ?? extractEntityKey(item),
      }));

      const committed = this.deps.repo.commitSourceBatch({
        sourceKey: cfg.key, source: cfg.source, accountScope, enabled: cfg.enabled,
        configJson: JSON.stringify(cfg), ok: batch.ok, skipped: batch.skipped, checkedAt,
        nextRunAt: this.nextIso(cfg, failures, batch.ok, nowMs),
        cursor: batch.cursor, etag: batch.etag, gaps: batch.gaps,
        paginationJson: batch.paginationJson ?? null, gapReason: batch.gap ?? null,
        error: batch.error, items: enriched,
      });

      if (committed.affectedDiscoveryIds.length > 0) {
        const blockedSynth = (this.deps.repo.listBlockedSourceKeys?.() ?? []).map((sourceKey, idx) => ({
          id: `blk_${idx}`, scope: 'user' as const, kind: 'block_source' as const, value: 1, sourceKey, createdAt: checkedAt,
        }));
        const personalFeedback = [...this.deps.repo.listFeedback({ scope: 'user', limit: 200 }), ...this.deps.repo.listFeedback({ scope: 'kith', limit: 100 }), ...blockedSynth];
        for (const id of committed.affectedDiscoveryIds) {
          const detail = this.deps.repo.getDiscovery(id);
          if (!detail) continue;
          const score = scoreDiscoveryCandidate({
            discoveryId: id, sourceKey: cfg.key, sourceCount: detail.discovery.sourceCount,
            publishedAt: detail.items[0]?.publishedAt, topics: detail.discovery.topics,
            feedback: personalFeedback, nowMs,
          });
          this.deps.repo.upsertResearch({ discoveryId: id, score });
        }
      }

      return {
        sourceKey: cfg.key, source: cfg.source, ok: batch.ok,
        insertedItems: committed.insertedItems, deduplicatedItems: committed.deduplicatedItems,
        createdDiscoveries: committed.createdDiscoveries, mergedDiscoveries: committed.mergedDiscoveries,
        gap: batch.gap, error: batch.error,
      };
    } finally {
      this.activeKeys.delete(cfg.key);
    }
  }

  async collectDueSources(nowMs = Date.now(), target?: string | { sourceKey?: string; force?: boolean }): Promise<DiscoveryCollectSummary[]> {
    const onlySourceKey = typeof target === 'string' ? target : target?.sourceKey;
    const force = typeof target === 'object' && Boolean(target?.force);
    const settings = this.deps.getSettings();
    if (!force && !onlySourceKey && (!settings.enabled || settings.pauseCollect)) return [];
    const targets = onlySourceKey
      ? settings.sources.filter((s) => s.key === onlySourceKey)
      : settings.sources.filter((s) => {
          if (!s.enabled) return false;
          if (force) return true;
          const cursor = this.deps.repo.getCursor(s.key);
          return !cursor || Date.parse(cursor.nextRunAt) <= nowMs;
        });
    if (targets.length === 0) return [];
    const settled = await Promise.allSettled(targets.map((cfg) => this.collectSource(cfg, nowMs)));
    return settled.map((res, idx) =>
      res.status === 'fulfilled'
        ? res.value
        : {
            sourceKey: targets[idx].key, source: targets[idx].source, ok: false,
            insertedItems: 0, deduplicatedItems: 0, createdDiscoveries: 0, mergedDiscoveries: 0,
            error: res.reason instanceof Error ? res.reason.message : String(res.reason),
          },
    );
  }
}

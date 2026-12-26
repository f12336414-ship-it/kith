import type {
  LocalExecutionConstraint,
  LocalExecutionConstraintRepo,
  MemoryActiveConstraintDto,
  MemoryConstraintActionCategory,
  MemoryConstraintCheckInput,
  MemoryConstraintCheckResult,
} from '../../contracts/memory-constraints.js';
import {
  extractLineageFields,
  hasAnyLineage,
  lineagesDiffer,
  mergeLineage,
  type MemoryLineageFields,
} from '../../contracts/memory-lineage-types.js';
import {
  actionCategoriesFor,
  compareConstraints,
  constraintAppliesToScope,
  constraintMatchesCategories,
  localConstraintAppliesToScope,
  localConstraintMatchesAction,
} from './memory-constraint-matchers.js';

const HIGH_IMPACT_RULES = new Set([
  'publish', 'unlock', 'budget', 'deleteFile', 'outside', 'restricted', 'mail', 'reply', 'sandbox', 'install', 'memoryMutate',
]);
const HIGH_IMPACT_CATEGORIES = new Set<MemoryConstraintActionCategory>([
  'publish', 'external_write', 'mail', 'delete', 'sandbox', 'reply',
]);

export interface MemoryConstraintGuardOptions {
  fetchActive?: () => Promise<{ committedSeq: number; constraints: MemoryActiveConstraintDto[] } & MemoryLineageFields>;
  localConstraints?: Pick<LocalExecutionConstraintRepo, 'listActive'>;
  defaultRefreshTimeoutMs?: number;
}

function isHighImpactAction(input: MemoryConstraintCheckInput, categories: readonly MemoryConstraintActionCategory[]): boolean {
  return HIGH_IMPACT_RULES.has(input.rule) || categories.some((cat) => HIGH_IMPACT_CATEGORIES.has(cat));
}

function toLocalConstraintDto(row: LocalExecutionConstraint): MemoryActiveConstraintDto {
  const actionCategory = (['publish', 'draft', 'reply', 'mail', 'delete', 'sandbox', 'external_write', 'general']
    .includes(row.actionKey) ? row.actionKey : 'general') as MemoryConstraintActionCategory;
  return {
    constraintId: row.id,
    ownerId: 'local',
    sourceEventId: row.id,
    originWorkId: null,
    appliesTo: row.scopeKey,
    actionKey: row.actionKey,
    actionCategory,
    polarity: 'forbid',
    enforcement: row.effect === 'forbid' ? 'forbid' : 'require_approval',
    excludedScopes: [],
    summary: row.sourceText,
    status: 'active',
    version: 1,
    seq: 0,
    occurredAt: row.createdAt,
    recordedAt: row.createdAt,
  };
}

function makeFailClosedResult(
  id: string,
  summary: string,
  category: MemoryConstraintActionCategory,
  source: 'resyncing' | 'remote',
): MemoryConstraintCheckResult {
  const fallback: MemoryActiveConstraintDto = {
    constraintId: id,
    ownerId: '',
    sourceEventId: '',
    originWorkId: null,
    appliesTo: 'global',
    actionKey: id,
    actionCategory: category,
    polarity: 'forbid',
    enforcement: 'require_approval',
    excludedScopes: [],
    summary,
    status: 'active',
    version: 0,
    seq: 0,
    occurredAt: new Date(0).toISOString(),
    recordedAt: new Date(0).toISOString(),
  };
  return { decision: 'ask', constraint: fallback, reason: `[长期记忆约束] ${summary}`, source };
}

export class MemoryConstraintGuard {
  private constraints: MemoryActiveConstraintDto[] = [];
  private committedSeq = 0;
  private lineage: MemoryLineageFields = {};
  private staleLineage?: MemoryLineageFields;
  private initialized = false;
  private resyncing = false;
  private lastRefreshFailed = false;
  private resyncVersion = 0;
  private inflight: Promise<void> | null = null;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly opts: MemoryConstraintGuardOptions = {}) {
    this.defaultTimeoutMs = Math.max(50, opts.defaultRefreshTimeoutMs ?? 150);
  }

  markResyncing(newLineage?: MemoryLineageFields): void {
    const incoming = extractLineageFields(newLineage);
    this.staleLineage = hasAnyLineage(this.lineage) ? { ...this.lineage } : undefined;
    this.constraints = [];
    this.committedSeq = 0;
    if (hasAnyLineage(incoming)) this.lineage = incoming;
    this.resyncing = true;
    this.resyncVersion += 1;
    this.inflight = null;
  }

  isResyncing(): boolean {
    return this.resyncing;
  }

  getLineage(): MemoryLineageFields {
    return { ...this.lineage };
  }

  update(
    constraints: readonly MemoryActiveConstraintDto[],
    committedSeq = this.committedSeq,
    lineage?: MemoryLineageFields,
  ): void {
    const incoming = extractLineageFields(lineage);
    if (this.resyncing) {
      if (this.staleLineage && hasAnyLineage(incoming)
          && !lineagesDiffer(this.staleLineage, incoming)
          && lineagesDiffer(this.lineage, incoming)) {
        return;
      }
      this.constraints = constraints.filter((c) => c.status === 'active');
      this.committedSeq = committedSeq;
      this.lineage = mergeLineage(this.lineage, incoming);
      this.staleLineage = undefined;
      this.initialized = true;
      this.resyncing = false;
      this.lastRefreshFailed = false;
      return;
    }

    const lineageChanged = this.initialized && lineagesDiffer(this.lineage, incoming);
    if (lineageChanged) {
      this.constraints = constraints.filter((c) => c.status === 'active');
      this.committedSeq = committedSeq;
      this.lineage = { ...incoming };
      this.staleLineage = undefined;
      this.initialized = true;
      this.resyncing = false;
      this.lastRefreshFailed = false;
      this.resyncVersion += 1;
      return;
    }

    if (this.initialized && committedSeq < this.committedSeq) return;
    this.constraints = constraints.filter((c) => c.status === 'active');
    this.committedSeq = committedSeq;
    this.lineage = mergeLineage(this.lineage, incoming);
    this.initialized = true;
    this.lastRefreshFailed = false;
  }

  list(): MemoryActiveConstraintDto[] {
    return [...this.constraints];
  }

  getCommittedSeq(): number {
    return this.committedSeq;
  }

  async refresh(timeoutMs = this.defaultTimeoutMs): Promise<void> {
    if (!this.opts.fetchActive) return;
    if (this.inflight) return this.inflight;
    const startVersion = this.resyncVersion;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let work: Promise<void> | null = null;
    work = (async () => {
      try {
        const res = await Promise.race([
          this.opts.fetchActive!(),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (res && Array.isArray(res.constraints)) {
          const incoming = extractLineageFields(res);
          if (this.resyncVersion !== startVersion && (!hasAnyLineage(incoming) || lineagesDiffer(this.lineage, incoming))) {
            return;
          }
          this.update(res.constraints, res.committedSeq, incoming);
        } else {
          this.lastRefreshFailed = true;
        }
      } catch {
        this.lastRefreshFailed = true;
      } finally {
        if (timer) clearTimeout(timer);
        if (this.inflight === work) this.inflight = null;
      }
    })();
    this.inflight = work;
    return work;
  }

  private checkLocal(
    input: MemoryConstraintCheckInput,
    categories: readonly MemoryConstraintActionCategory[],
  ): MemoryConstraintCheckResult | null {
    const active = this.opts.localConstraints?.listActive() ?? [];
    if (active.length === 0) return null;
    const matching = active.filter((row) =>
      localConstraintAppliesToScope(row.scopeKey, input.scopeId, input.workId, input.platform)
      && localConstraintMatchesAction(row.actionKey, input.rule, categories, row.sourceText)
    );
    if (matching.length === 0) return null;
    const forbid = matching.find((row) => row.effect === 'forbid');
    const winner = forbid ?? matching[0];
    return {
      decision: winner.effect === 'forbid' ? 'deny' : 'ask',
      constraint: toLocalConstraintDto(winner),
      reason: `[本地执行策略] ${winner.sourceText}`,
      source: 'local',
    };
  }

  private checkRemote(
    input: MemoryConstraintCheckInput,
    categories: readonly MemoryConstraintActionCategory[],
  ): MemoryConstraintCheckResult | null {
    if (categories.length === 0 || this.constraints.length === 0) return null;
    const matching = this.constraints
      .filter((c) => constraintAppliesToScope(c, input.scopeId, input.workId, input.platform) && constraintMatchesCategories(c, categories))
      .sort(compareConstraints);
    if (matching.length === 0) return null;
    const winner = matching[0];
    if (winner.polarity === 'allow' || winner.enforcement === 'allow') return null;
    const decision = winner.enforcement === 'require_approval' ? 'ask' : 'deny';
    return {
      decision,
      constraint: winner,
      reason: `[长期记忆约束] ${winner.summary}`,
      source: 'remote',
    };
  }

  checkAction(input: MemoryConstraintCheckInput): MemoryConstraintCheckResult | null {
    const categories = actionCategoriesFor(input);
    const localHit = this.checkLocal(input, categories);
    if (localHit?.decision === 'deny') return localHit;

    if (this.resyncing) {
      if (localHit) return localHit;
      if (isHighImpactAction(input, categories)) {
        return makeFailClosedResult(
          'cst_lineage_resyncing',
          '记忆服务代次切换，正在重新同步最新约束快照，高风险操作需人工确认',
          categories[0] ?? 'general',
          'resyncing',
        );
      }
      return null;
    }

    if (!this.initialized && this.lastRefreshFailed && this.opts.fetchActive) {
      if (localHit) return localHit;
      if (isHighImpactAction(input, categories)) {
        return makeFailClosedResult(
          'cst_snapshot_unavailable',
          '尚未获取可信记忆约束快照，高风险操作需人工确认',
          categories[0] ?? 'general',
          'remote',
        );
      }
    }

    const remoteHit = this.checkRemote(input, categories);
    if (localHit) {
      return remoteHit?.decision === 'deny' ? remoteHit : localHit;
    }
    return remoteHit;
  }
}

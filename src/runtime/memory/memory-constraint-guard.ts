import type {
  MemoryActiveConstraintDto,
  MemoryConstraintActionCategory,
  MemoryConstraintCheckInput,
  MemoryConstraintCheckResult,
} from '../../contracts/memory-constraints.js';
import {
  actionCategoriesFor,
  compareConstraints,
  constraintAppliesToScope,
  constraintMatchesCategories,
} from './memory-constraint-matchers.js';

const HIGH_IMPACT_CATEGORIES = new Set<MemoryConstraintActionCategory>([
  'publish', 'external_write', 'mail', 'delete', 'sandbox',
]);

export interface MemoryConstraintGuardOptions {
  fetchActive?: () => Promise<{ committedSeq: number; constraints: MemoryActiveConstraintDto[] }>;
  defaultRefreshTimeoutMs?: number;
}

export class MemoryConstraintGuard {
  private constraints: MemoryActiveConstraintDto[] = [];
  private committedSeq = 0;
  private initialized = false;
  private lastRefreshFailed = false;
  private inflight: Promise<void> | null = null;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly opts: MemoryConstraintGuardOptions = {}) {
    this.defaultTimeoutMs = Math.max(50, opts.defaultRefreshTimeoutMs ?? 150);
  }

  update(constraints: readonly MemoryActiveConstraintDto[], committedSeq = this.committedSeq): void {
    if (this.initialized && committedSeq < this.committedSeq) return;
    this.constraints = constraints.filter((c) => c.status === 'active');
    this.committedSeq = committedSeq;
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      try {
        const res = await Promise.race([
          this.opts.fetchActive!(),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (res && Array.isArray(res.constraints)) {
          this.update(res.constraints, res.committedSeq);
        } else {
          this.lastRefreshFailed = true;
        }
      } catch {
        this.lastRefreshFailed = true;
        // Keep last verified snapshot on transient network errors.
      } finally {
        if (timer) clearTimeout(timer);
        this.inflight = null;
      }
    })();
    this.inflight = work;
    return work;
  }

  checkAction(input: MemoryConstraintCheckInput): MemoryConstraintCheckResult | null {
    const categories = actionCategoriesFor(input);
    if (categories.length === 0) return null;
    if (!this.initialized && this.lastRefreshFailed && this.opts.fetchActive) {
      if (categories.some((cat) => HIGH_IMPACT_CATEGORIES.has(cat))) {
        const fallback: MemoryActiveConstraintDto = {
          constraintId: 'cst_snapshot_unavailable',
          ownerId: '',
          sourceEventId: '',
          originWorkId: null,
          appliesTo: 'global',
          actionKey: 'snapshot_unavailable',
          actionCategory: categories[0],
          polarity: 'forbid',
          enforcement: 'require_approval',
          excludedScopes: [],
          summary: '尚未获取可信记忆约束快照，高风险操作需人工确认',
          status: 'active',
          version: 0,
          seq: 0,
          occurredAt: new Date(0).toISOString(),
          recordedAt: new Date(0).toISOString(),
        };
        return { decision: 'ask', constraint: fallback, reason: `[长期记忆约束] ${fallback.summary}` };
      }
    }
    if (this.constraints.length === 0) return null;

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
    };
  }
}

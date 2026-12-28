import { mailDirectiveEffect } from '../../domain/permissions/mail-directive.js';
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
  localConstraintAppliesToScope,
  localConstraintMatchesAction,
} from './memory-constraint-matchers.js';

export interface MemoryConstraintGuardOptions {
  fetchActive?: () => Promise<{ committedSeq: number; constraints: MemoryActiveConstraintDto[] } & MemoryLineageFields>;
  localConstraints?: Pick<LocalExecutionConstraintRepo, 'listActive'>;
  defaultRefreshTimeoutMs?: number;
}

function toLocalConstraintDto(row: LocalExecutionConstraint): MemoryActiveConstraintDto {
  const actionCategory = (['publish', 'draft', 'reply', 'mail', 'delete', 'sandbox', 'external_write', 'general']
    .includes(row.actionKey) ? row.actionKey : 'general') as MemoryConstraintActionCategory;
  return {
    constraintId: row.id,
    ownerId: 'local',
    sourceEventId: row.sourceMessageId ?? row.id,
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

/**
 * Execution authority is 100% local to Kith (`local_execution_constraints`).
 * Remote Memory constraints are tracked solely as diagnostic/sync metadata and
 * never influence execution verdicts (`checkAction`).
 */
export class MemoryConstraintGuard {
  private constraints: MemoryActiveConstraintDto[] = [];
  private committedSeq = 0;
  private lineage: MemoryLineageFields = {};
  private staleLineage?: MemoryLineageFields;
  private initialized = false;
  private resyncing = false;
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
      this.resyncVersion += 1;
      return;
    }

    if (this.initialized && committedSeq < this.committedSeq) return;
    this.constraints = constraints.filter((c) => c.status === 'active');
    this.committedSeq = committedSeq;
    this.lineage = mergeLineage(this.lineage, incoming);
    this.initialized = true;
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
        }
      } catch {
        // Diagnostic snapshot refresh failures never affect local execution authority.
      } finally {
        if (timer) clearTimeout(timer);
        if (this.inflight === work) this.inflight = null;
      }
    })();
    this.inflight = work;
    return work;
  }

  checkAction(input: MemoryConstraintCheckInput): MemoryConstraintCheckResult | null {
    const active = this.opts.localConstraints?.listActive() ?? [];
    if (active.length === 0) return null;
    const categories = actionCategoriesFor(input);
    const matching = active.filter((row) =>
      row.mailTarget ? input.rule === 'mail' && input.platform === 'email'
        && (row.scopeKey === 'global' || row.scopeKey === input.scopeId)
        && (!row.mailTarget.account || !input.account || row.mailTarget.account === input.account)
      : (row.actionKey === 'mail' && row.scopeKey.startsWith('ws:') && mailDirectiveEffect(row.sourceText)
          ? row.scopeKey === input.scopeId : localConstraintAppliesToScope(row.scopeKey, input.scopeId, input.workId, input.platform))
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
}

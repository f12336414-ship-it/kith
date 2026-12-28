import { randomUUID } from 'node:crypto';
import type {
  LocalExecutionConstraint,
  LocalExecutionConstraintInput,
  LocalExecutionConstraintRepo,
} from '../../contracts/memory-constraints.js';
import {
  parseLocalTighteningDirectives,
  type KnownWorkstreamHint,
} from '../../domain/permissions/local-tightening-parser.js';

export class InMemoryLocalConstraintRepo implements LocalExecutionConstraintRepo {
  private readonly rows = new Map<string, LocalExecutionConstraint>();

  upsert(input: LocalExecutionConstraintInput): LocalExecutionConstraint {
    const scopeKey = input.scopeKey.trim() || 'global';
    const actionKey = input.actionKey.trim() || 'general';
    const effect = input.effect === 'forbid' ? 'forbid' : 'ask';
    const sourceText = input.sourceText.trim();
    const createdAt = input.createdAt ?? new Date().toISOString();

    if (input.sourceMessageId) {
      const same = [...this.rows.values()].find(r => r.sourceMessageId === input.sourceMessageId && r.scopeKey === scopeKey
        && r.actionKey === actionKey && r.effect === effect && JSON.stringify(r.mailTarget) === JSON.stringify(input.mailTarget)
        && JSON.stringify(r.exactTarget) === JSON.stringify(input.exactTarget));
      if (same) return structuredClone(same);
    }
    if (!input.id) {
      for (const existing of this.rows.values()) {
        if (!existing.revokedAt && existing.scopeKey === scopeKey && existing.actionKey === actionKey
            && existing.effect === effect && existing.sourceText === sourceText
            && JSON.stringify(existing.mailTarget) === JSON.stringify(input.mailTarget)
            && JSON.stringify(existing.exactTarget) === JSON.stringify(input.exactTarget)) {
          return structuredClone(existing);
        }
      }
    }

    const id = input.id?.trim() || `lec_${randomUUID()}`;
    const prev = this.rows.get(id);
    const finalEffect = prev && !prev.revokedAt && prev.effect === 'forbid' ? 'forbid' : effect;
    const record: LocalExecutionConstraint = {
      id, scopeKey, actionKey, effect: finalEffect, sourceText, createdAt: prev?.createdAt ?? createdAt,
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      ...(input.mailTarget ? { mailTarget: { ...input.mailTarget } } : {}),
      ...(input.exactTarget ? { exactTarget: structuredClone(input.exactTarget) } : {}),
    };
    this.rows.set(id, record);
    return structuredClone(record);
  }

  listActive(): LocalExecutionConstraint[] {
    return [...this.rows.values()].filter((r) => !r.revokedAt).reverse().map((r) => structuredClone(r));
  }

  listAll(includeRevoked = true): LocalExecutionConstraint[] {
    if (!includeRevoked) return this.listActive();
    return [...this.rows.values()].reverse().map((r) => structuredClone(r));
  }

  revoke(id: string, revokedAt = new Date().toISOString()): boolean {
    const existing = this.rows.get(id);
    if (!existing || existing.revokedAt) return false;
    this.rows.set(id, { ...existing, revokedAt });
    return true;
  }
}

export interface LocalConstraintStoreOptions {
  listKnownWorkstreams?: () => readonly KnownWorkstreamHint[];
  onTightened?: (added: LocalExecutionConstraint[]) => void;
}

export class LocalConstraintStore {
  constructor(
    private readonly repo: LocalExecutionConstraintRepo,
    private readonly opts: LocalConstraintStoreOptions = {},
  ) {}

  captureFromVerifiedUserTurn(
    text: string,
    opts?: { scopeId?: string; createdAt?: string; sourceMessageId?: string },
  ): LocalExecutionConstraint[] {
    const parsed = parseLocalTighteningDirectives(text, {
      defaultScopeId: opts?.scopeId,
      knownWorkstreams: this.opts.listKnownWorkstreams?.(),
    });
    if (parsed.length === 0) return [];
    const added = parsed.map((item) => this.repo.upsert({
      scopeKey: item.scopeKey,
      actionKey: item.actionKey,
      effect: item.effect,
      sourceText: item.sourceText,
      sourceMessageId: opts?.sourceMessageId,
      createdAt: opts?.createdAt,
    }));
    if (added.length > 0) this.opts.onTightened?.(added);
    return added;
  }

  addConstraint(input: LocalExecutionConstraintInput): LocalExecutionConstraint {
    const created = this.repo.upsert(input);
    this.opts.onTightened?.([created]);
    return created;
  }

  /**
   * Explicit human confirmation / settings override only.
   * Never invoked automatically from natural-language chat or remote Memory sync.
   */
  revokeConstraint(id: string, revokedAt?: string): boolean {
    return this.repo.revoke(id, revokedAt);
  }

  listActive(): LocalExecutionConstraint[] {
    return this.repo.listActive();
  }

  listAll(includeRevoked = true): LocalExecutionConstraint[] {
    return this.repo.listAll(includeRevoked);
  }
}

import type { RuleId } from './permissions.js';

export type MemoryConstraintActionCategory =
  | 'publish'
  | 'draft'
  | 'reply'
  | 'mail'
  | 'delete'
  | 'sandbox'
  | 'external_write'
  | 'general';

export type MemoryConstraintEnforcement = 'forbid' | 'require_approval' | 'allow';

export interface MemoryActiveConstraintDto {
  constraintId: string;
  ownerId: string;
  sourceEventId: string;
  originWorkId: string | null;
  appliesTo: string;
  actionKey: string;
  actionCategory: MemoryConstraintActionCategory;
  polarity: 'forbid' | 'allow';
  enforcement: MemoryConstraintEnforcement;
  excludedScopes: string[];
  summary: string;
  status: 'active' | 'superseded' | 'withdrawn';
  version: number;
  seq: number;
  occurredAt: string;
  recordedAt: string;
}

export interface MemoryConstraintCheckInput {
  scopeId: string;
  workId?: string;
  rule: string;
  toolName: string;
  platform?: string;
  account?: string;
  unverifiedExternal?: boolean;
  rawInput?: unknown;
}

export interface MemoryConstraintCheckResult {
  decision: 'deny' | 'ask';
  constraint: MemoryActiveConstraintDto;
  reason: string;
  source?: 'local';
}

/** Exact structured-mail restriction. Absence means the original general policy scope grammar. */
export interface MailConstraintTarget { account?: string }

/** Deterministic migrated restrictions only; exclusions remove no baseline boundary and grant no authority. */
export interface ExactConstraintSelector { scopeId?: string; platform?: string; account?: string }
export interface ExactConstraintTarget {
  rule: RuleId;
  platform?: string;
  account?: string;
  excluded?: ExactConstraintSelector[];
}

export type LocalExecutionConstraintEffect = 'forbid' | 'ask';

export interface LocalExecutionConstraint {
  id: string;
  scopeKey: string;
  actionKey: string;
  effect: LocalExecutionConstraintEffect;
  sourceText: string;
  sourceMessageId?: string;
  mailTarget?: MailConstraintTarget;
  exactTarget?: ExactConstraintTarget;
  createdAt: string;
  revokedAt?: string;
}

export interface LocalExecutionConstraintInput {
  id?: string;
  scopeKey: string;
  actionKey: string;
  effect: LocalExecutionConstraintEffect;
  sourceText: string;
  sourceMessageId?: string;
  mailTarget?: MailConstraintTarget;
  exactTarget?: ExactConstraintTarget;
  createdAt?: string;
}

export interface LocalExecutionConstraintRepo {
  upsert(input: LocalExecutionConstraintInput): LocalExecutionConstraint;
  listActive(): LocalExecutionConstraint[];
  listAll(includeRevoked?: boolean): LocalExecutionConstraint[];
  revoke(id: string, revokedAt?: string): boolean;
}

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
  rawInput?: unknown;
}

export interface MemoryConstraintCheckResult {
  decision: 'deny' | 'ask';
  constraint: MemoryActiveConstraintDto;
  reason: string;
}

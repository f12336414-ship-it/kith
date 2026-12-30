export type ExternalActionStatus = 'reserved' | 'uncertain' | 'confirmed' | 'failed_safe';

export interface ExternalActionRecord {
  id: string;
  taskId?: string;
  attemptId?: string;
  scopeId: string;
  platform: string;
  account: string;
  actionType: string;
  contentHash: string;
  title?: string;
  targetHint?: string;
  targetKey?: string;
  publishIntentId?: string;
  evidenceSource?: string;
  status: ExternalActionStatus;
  /** Only controlled SMTP actions expose their dispatch boundary; legacy generic statuses stay compatible. */
  dispatchPhase?: 'reserved' | 'sending' | 'confirmed' | 'unknown' | 'failed_safe';
  externalId?: string;
  externalUrl?: string;
  note?: string;
  createdAt: string;
  updatedAt: string;
}

export const TRUSTED_EVIDENCE_SOURCES = ['adapter', 'verified_readonly', 'user_reconcile'] as const;

export function isTrustedEvidenceSource(source?: string): boolean {
  return typeof source === 'string' && (TRUSTED_EVIDENCE_SOURCES as readonly string[]).includes(source);
}

/** Strict external-result evidence; reported URLs/claims alone cannot prove completion or safe retry. */
export function isTrustedVerificationEvidence(action: Pick<ExternalActionRecord, 'status' | 'evidenceSource'>): boolean {
  return (action.status === 'confirmed' || action.status === 'failed_safe')
    && isTrustedEvidenceSource(action.evidenceSource);
}

/** Any external action except a trusted-source failed_safe keeps deduplication blocking active. */
export function isBlockingExternalAction(action: Pick<ExternalActionRecord, 'status' | 'evidenceSource'>): boolean {
  return !(action.status === 'failed_safe' && isTrustedEvidenceSource(action.evidenceSource));
}

/** External actions without trusted confirmed/failed_safe verification remain unverified. */
export function isUnverifiedExternalAction(action: Pick<ExternalActionRecord, 'status' | 'evidenceSource'>): boolean {
  return !isTrustedVerificationEvidence(action);
}

/** Immutable operation identity must belong to the exact durable attempt and scope. */
export function isBoundExternalAction(owner:{id:string;scopeId?:string}|null,action:Pick<ExternalActionRecord,'id'|'taskId'|'scopeId'|'platform'|'account'|'actionType'|'contentHash'>):boolean {
  return !!owner?.scopeId && !!action && action.taskId===owner.id && action.scopeId===owner.scopeId
    && [action.id,action.platform,action.account,action.actionType,action.contentHash].every(v=>typeof v==='string' && !!v.trim());
}

export interface ExternalActionReserveInput {
  platform: string;
  account: string;
  actionType: string;
  content: string;
  title?: string;
  mediaKeys?: string[];
  targetHint?: string;
  targetKey?: string;
  publishIntentId?: string;
  taskId?: string;
  attemptId?: string;
  scopeId?: string;
}

export interface ExternalActionReserveResult {
  allowed: boolean;
  actionId?: string;
  status: ExternalActionStatus;
  existing?: ExternalActionRecord;
  reason?: string;
}

export interface ExternalActionFinishInput {
  actionId: string;
  status: 'confirmed' | 'uncertain' | 'failed_safe';
  externalId?: string;
  externalUrl?: string;
  note?: string;
}

export interface ExternalActionListQuery {
  taskId?: string;
  scopeId?: string;
  platform?: string;
  account?: string;
  status?: ExternalActionStatus;
  statuses?: ExternalActionStatus[];
  limit?: number;
}

export interface ExternalActionRepo {
  reserve(entry: Omit<ExternalActionRecord, 'status' | 'externalId' | 'externalUrl' | 'note' | 'createdAt' | 'updatedAt'>, recordInTx?: (actionId: string) => void): ExternalActionReserveResult;
  finish(
    input: ExternalActionFinishInput,
    owner: { taskId: string; scopeId: string },
    expected: 'reserved' | 'uncertain',
    evidenceSource?: string
  ): ExternalActionRecord | null;
  getById(actionId: string): ExternalActionRecord | null;
  listRecent(query?: ExternalActionListQuery): ExternalActionRecord[];
  listByTask?(taskId: string): ExternalActionRecord[];
  listUnverifiedByScope?(scopeId: string): ExternalActionRecord[];
  markTaskReservedUncertain(taskId: string, note: string): ExternalActionRecord[];
  markAllReservedUncertain(note: string): ExternalActionRecord[];
}

export type TaskVerificationStatus = 'pending' | 'confirmed' | 'failed_safe';
export type TaskVerificationEvidenceSource = 'runtime' | 'adapter' | 'verified_readonly' | 'user_reconcile';

export interface TaskVerificationRecord {
  taskId: string;
  operationKey: string;
  scopeId: string;
  status: TaskVerificationStatus;
  evidenceSource: TaskVerificationEvidenceSource;
  evidenceRef?: string;
  verifiedBy?: string;
  note?: string;
  verifiedAt?: string;
  updatedAt: string;
}

export interface TaskVerificationRepo {
  upsert(record: Omit<TaskVerificationRecord, 'updatedAt'>): TaskVerificationRecord;
  listByTask(taskId: string): TaskVerificationRecord[];
  listPendingByScope(scopeId: string): TaskVerificationRecord[];
}

export type ExternalActionStatus = 'reserved' | 'uncertain' | 'confirmed' | 'failed_safe';

export interface ExternalActionRecord {
  id: string;
  taskId?: string;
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
  externalId?: string;
  externalUrl?: string;
  note?: string;
  createdAt: string;
  updatedAt: string;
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
  reserve(entry: Omit<ExternalActionRecord, 'status' | 'externalId' | 'externalUrl' | 'note' | 'createdAt' | 'updatedAt'>): ExternalActionReserveResult;
  finish(
    input: ExternalActionFinishInput,
    owner: { taskId: string; scopeId: string },
    expected: 'reserved' | 'uncertain',
    evidenceSource?: string
  ): ExternalActionRecord | null;
  getById(actionId: string): ExternalActionRecord | null;
  listRecent(query?: ExternalActionListQuery): ExternalActionRecord[];
  listByTask?(taskId: string): ExternalActionRecord[];
  markTaskReservedUncertain(taskId: string, note: string): ExternalActionRecord[];
  markAllReservedUncertain(note: string): ExternalActionRecord[];
}

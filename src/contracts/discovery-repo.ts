import type {
  CommitDiscoveryBatchInput,
  CommitDiscoveryBatchResult,
  CommitCreationTaskInput,
  DiscoveryCollectBatch,
  DiscoveryCreationDecision,
  DiscoveryDeliveryRecord,
  DiscoveryDestinationKind,
  DiscoveryDetail,
  DiscoveryFeedbackKind,
  DiscoveryFeedbackRecord,
  DiscoveryFeedbackScope,
  DiscoveryRecord,
  DiscoveryRoundRecord,
  DiscoverySourceConfig,
  DiscoverySourceCursorRecord,
  DiscoverySourceKind,
  DiscoveryStatus,
  ReserveDeliveryInput,
  UpdateDeliveryPatch,
  UpsertDiscoveryResearchInput,
} from './discovery-types.js';

export interface DiscoveryRepo {
  commitSourceBatch(input: CommitDiscoveryBatchInput): CommitDiscoveryBatchResult;
  listDiscoveries(query?: { status?: DiscoveryStatus; limit?: number }): DiscoveryRecord[];
  getDiscovery(id: string): DiscoveryDetail | null;
  upsertResearch(input: UpsertDiscoveryResearchInput): DiscoveryRecord | null;
  recordFeedback(input: { discoveryId?: string; scope: DiscoveryFeedbackScope; kind: DiscoveryFeedbackKind; value?: number; note?: string; sourceKey?: string; createdAt?: string }): DiscoveryFeedbackRecord;
  listFeedback(opts?: { scope?: string; limit?: number }): DiscoveryFeedbackRecord[];
  getCursor(sourceKey: string): DiscoverySourceCursorRecord | null;
  listCursors(): DiscoverySourceCursorRecord[];
  upsertCursor(input: { sourceKey: string; source: DiscoverySourceKind; accountScope: string; enabled?: boolean; nextRunAt: string; configJson?: string }): DiscoverySourceCursorRecord;
  reserveDelivery(input: ReserveDeliveryInput): { record: DiscoveryDeliveryRecord; deduplicated: boolean };
  getDelivery(id: string): DiscoveryDeliveryRecord | null;
  findDeliveryByTaskId(taskId: string): DiscoveryDeliveryRecord | null;
  updateDelivery(id: string, patch: UpdateDeliveryPatch): DiscoveryDeliveryRecord | null;
  deleteDelivery(id: string): void;
  listDeliveries(opts?: { discoveryId?: string; destinationKind?: DiscoveryDestinationKind; sinceIso?: string; limit?: number }): DiscoveryDeliveryRecord[];
  countSharesSince(sinceIso: string): number;
  findDiscoveryByMessageId(messageId: string): DiscoveryDetail | null;
  listRoundsByDay?(dayKey: string): DiscoveryRoundRecord[];
  upsertRound?(round: DiscoveryRoundRecord): DiscoveryRoundRecord;
  listBlockedSourceKeys?(): string[];
  listShareCandidateIds?(opts?: { minScore?: number; limit?: number }): string[];
  listCreationCandidateIds?(opts: { targetSlug: string; minScore?: number; limit?: number }): string[];
  releaseExpiredResearch?(nowIso: string): number;
  transitionDeliveryDecision?(
    id: string,
    expectedDecision: DiscoveryCreationDecision | null,
    patch: UpdateDeliveryPatch,
  ): DiscoveryDeliveryRecord | null;
  findDeliveryByClientKey?(clientKey: string): DiscoveryDeliveryRecord | null;
  findDeliveryByMessageId?(messageId: string): DiscoveryDeliveryRecord | null;
  commitCreationTask?(input: CommitCreationTaskInput): { delivery: DiscoveryDeliveryRecord; deduplicated: boolean };
}

export interface DiscoveryCollectorPort {
  readonly source: DiscoverySourceKind;
  collect(config: DiscoverySourceConfig, state: DiscoverySourceCursorRecord | null): Promise<DiscoveryCollectBatch>;
}

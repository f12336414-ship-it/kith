export type DiscoverySourceKind = 'github' | 'hackernews' | 'rss' | 'x' | 'forum';

export type DiscoveryStatus =
  | 'candidate'
  | 'researching'
  | 'ready'
  | 'shared'
  | 'archived'
  | 'dismissed';

export type DiscoveryDestinationKind = 'main_chat' | 'private_im' | 'workstream_creation';
export type DiscoveryCreationDecision = 'awaiting_review' | 'selected' | 'revision_requested' | 'rejected';

export type DiscoveryFeedbackScope = 'user' | 'kith' | 'audience:douyin' | 'audience:x' | (string & {});

export type DiscoveryFeedbackKind =
  | 'more'
  | 'less'
  | 'bookmark'
  | 'dismiss'
  | 'block_source'
  | 'dig_deeper'
  | 'make_video'
  | 'followup';

export interface DiscoverySourceConfig {
  key: string;
  source: DiscoverySourceKind;
  enabled: boolean;
  accountScope?: string;
  query?: string;
  url?: string;
  intervalSec?: number;
  maxItems?: number;
}

export interface DiscoverySettings {
  enabled: boolean;
  maxRoundsPerDay: number;
  maxRoundMinutes: number;
  maxScreenItemsPerRound: number;
  maxDeepReadPerRound: number;
  maxSharesPerDay: number;
  quietHoursStart: string;
  quietHoursEnd: string;
  timezone?: string;
  paidApisEnabled: boolean;
  pauseCollect: boolean;
  pauseShare: boolean;
  pauseCreate: boolean;
  pausePublish: boolean;
  privateShareTarget?: string;
  defaultCreationWorkstream?: string;
  sources: DiscoverySourceConfig[];
}

export const DEFAULT_DISCOVERY_SETTINGS: DiscoverySettings = {
  enabled: false, maxRoundsPerDay: 4, maxRoundMinutes: 10, maxScreenItemsPerRound: 30,
  maxDeepReadPerRound: 3, maxSharesPerDay: 3, quietHoursStart: '22:00', quietHoursEnd: '08:00',
  timezone: 'Asia/Shanghai', paidApisEnabled: false, pauseCollect: false, pauseShare: false,
  pauseCreate: false, pausePublish: true, defaultCreationWorkstream: 'douyin-ops', sources: [],
};

export interface DiscoverySourceItemInput {
  source: DiscoverySourceKind;
  accountScope: string;
  rawItemId: string;
  url?: string;
  canonicalUrl?: string;
  entityKey?: string;
  outboundUrls?: string[];
  title: string;
  author?: string;
  summary: string;
  topics?: string[];
  publishedAt?: string;
  substantiveUpdate?: boolean;
  rawPayload?: unknown;
}

export interface DiscoverySourceItemRecord {
  id: string;
  source: DiscoverySourceKind;
  accountScope: string;
  rawItemId: string;
  canonicalUrl?: string;
  entityKey: string;
  title: string;
  author?: string;
  summary: string;
  publishedAt?: string;
  fetchedAt: string;
  rawJson: string;
  discoveryId: string;
  status: 'active' | 'ignored';
}

export interface DiscoveryRecord {
  id: string;
  entityKey: string;
  title: string;
  summary: string;
  facts: string[];
  claims: string[];
  kithTake?: string;
  openQuestions: string[];
  topics: string[];
  sourceCount: number;
  revision: number;
  score: number;
  status: DiscoveryStatus;
  shareEligible: boolean;
  creationEligible: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DiscoveryDeliveryRecord {
  id: string;
  discoveryId: string;
  revision: number;
  destinationKind: DiscoveryDestinationKind;
  destinationTarget: string;
  angleKey?: string;
  status: 'pending' | 'accepted' | 'read' | 'failed';
  messageId?: string;
  taskId?: string;
  externalId?: string;
  previewPath?: string;
  previewSha256?: string;
  decisionStatus?: DiscoveryCreationDecision;
  decisionReason?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DiscoveryFeedbackRecord {
  id: string;
  discoveryId?: string;
  scope: DiscoveryFeedbackScope;
  kind: DiscoveryFeedbackKind;
  value: number;
  note?: string;
  sourceKey?: string;
  createdAt: string;
}

export interface DiscoveryDetail {
  discovery: DiscoveryRecord;
  items: DiscoverySourceItemRecord[];
  deliveries: DiscoveryDeliveryRecord[];
  feedback: DiscoveryFeedbackRecord[];
}

export interface DiscoverySourceCursorRecord {
  sourceKey: string;
  source: DiscoverySourceKind;
  accountScope: string;
  enabled: boolean;
  cursor?: string;
  etag?: string;
  configJson?: string;
  consecutiveFailures: number;
  lastCheckedAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  nextRunAt: string;
  updatedAt: string;
}

export interface DiscoveryCollectBatch {
  ok: boolean;
  items: DiscoverySourceItemInput[];
  cursor?: string;
  etag?: string;
  gap?: string;
  error?: string;
}

export interface CommitDiscoveryBatchInput {
  sourceKey: string;
  source: DiscoverySourceKind;
  accountScope: string;
  enabled?: boolean;
  configJson?: string;
  ok: boolean;
  checkedAt: string;
  nextRunAt: string;
  cursor?: string;
  etag?: string;
  error?: string;
  items: DiscoverySourceItemInput[];
}

export interface CommitDiscoveryBatchResult {
  cursor: DiscoverySourceCursorRecord;
  insertedItems: number;
  deduplicatedItems: number;
  createdDiscoveries: number;
  mergedDiscoveries: number;
  affectedDiscoveryIds: string[];
}

export interface UpsertDiscoveryResearchInput {
  discoveryId: string;
  title?: string;
  summary?: string;
  facts?: string[];
  claims?: string[];
  kithTake?: string;
  openQuestions?: string[];
  topics?: string[];
  score?: number;
  status?: DiscoveryStatus;
  shareEligible?: boolean;
  creationEligible?: boolean;
  bumpRevision?: boolean;
}

export interface ReserveDeliveryInput {
  discoveryId: string;
  revision: number;
  destinationKind: DiscoveryDestinationKind;
  destinationTarget: string;
  angleKey?: string;
  messageId?: string;
  taskId?: string;
}

export interface UpdateDeliveryPatch {
  status: DiscoveryDeliveryRecord['status'];
  messageId?: string;
  taskId?: string;
  externalId?: string;
  previewPath?: string;
  previewSha256?: string;
  decisionStatus?: DiscoveryCreationDecision;
  decisionReason?: string;
  error?: string;
}

export interface ShareTargetInfo {
  id: string;
  label: string;
}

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
}

export interface DiscoveryCollectorPort {
  readonly source: DiscoverySourceKind;
  collect(config: DiscoverySourceConfig, state: DiscoverySourceCursorRecord | null): Promise<DiscoveryCollectBatch>;
}

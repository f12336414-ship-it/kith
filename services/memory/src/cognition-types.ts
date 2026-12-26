import type { MemoryBasis } from './types.js';

export type ClauseModality = 'committed' | 'hypothetical' | 'question' | 'quoted' | 'rejected' | 'tentative';

export type MemoryCandidateKind = 'rule' | 'schedule' | 'decision' | 'preference' | 'fact' | 'viewpoint' | 'goal';

export interface CognitionMetadata {
  targetObject?: string;
  rationale?: string;
  evidenceQuote?: string;
  modality?: ClauseModality;
  replacesMention?: string;
  verificationStatus?: 'verified' | 'shadow' | 'rejected';
}

export type CognitionMode = 'rule_only' | 'shadow' | 'verified_apply';

export type DigestCategory = 'viewpoint_evolution' | 'decision_ledger' | 'project_evolution' | 'long_term_goals';

export interface ExtractedMemoryCandidate {
  kind: MemoryCandidateKind;
  subjectKey: string;
  subject: string;
  value: string;
  appliesTo: string;
  basis: MemoryBasis;
  generatorVersion: string;
  validFrom: string;
  artifactIds?: string[];
  operation?: 'upsert' | 'withdraw';
  metadata?: CognitionMetadata;
  trustedReceipt?: boolean;
  proposalStatus?: 'shadow' | 'rejected';
  proposalReason?: string;
}

export interface DigestRecord {
  digestId: string;
  ownerId: string;
  category: DigestCategory;
  scopeKey: string;
  title: string;
  summary: string;
  memoryIds: string[];
  sourceEventIds: string[];
  updatedAt: string;
}

export interface ConsolidationReport {
  ownerId: string;
  digestsUpserted: number;
  byCategory: Record<DigestCategory, number>;
  digestIds: string[];
  updatedAt: string;
}

export interface CognitionProposalRecord {
  proposalId: string;
  ownerId: string;
  sourceEventId: string;
  kind: string;
  subjectKey: string;
  subject: string;
  value: string;
  appliesTo: string;
  basis: MemoryBasis;
  generatorVersion: string;
  status: 'shadow' | 'shadow_conflict' | 'rejected';
  reason: string | null;
  conflictMemoryId: string | null;
  metadata: CognitionMetadata | null;
  recordedAt: string;
}

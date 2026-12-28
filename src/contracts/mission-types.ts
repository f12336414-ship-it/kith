import type { TaskRecord } from './types.js';
import type { WorkstreamRecord } from './workstream-types.js';

export type MissionWorkerType = 'workstream' | 'temp';
export type MissionStatus = 'active' | 'paused' | 'done' | 'failed' | 'cancelled';
export type MissionNodeStatus = 'pending' | 'running' | 'needs_review' | 'done' | 'failed' | 'cancelled' | 'skipped';

export const DEFAULT_MISSION_ACCEPTANCE_CRITERIA = ['提交本步骤产物/结果，并如实说明未验收事项'] as const;
export const DEFAULT_MAX_MISSION_NODES = 8;
export const DEFAULT_MAX_NODE_RETRIES = 2;
export const MAX_ACTIVE_WORKSTREAMS_FOR_PROMOTION = 8;

export interface MissionNodeInput {
  nodeKey: string;
  title: string;
  objective: string;
  acceptanceCriteria?: string[];
  workerType: MissionWorkerType;
  targetSlug?: string;
  tempRole?: string;
  dependsOn?: string[];
  maxRetries?: number;
}

export interface CreateMissionInput {
  title: string;
  goal: string;
  originScopeId?: string;
  maxRetries?: number;
  steps: MissionNodeInput[];
}

export interface SummonTempWorkerInput {
  title: string;
  tempRole: string;
  objective: string;
}

export interface PromoteTempRoleInput {
  roleSlug: string;
  title: string;
  targetSlug?: string;
  goal: string;
  nextStep?: string;
  cadence?: string;
  platforms?: string[];
  sop?: string;
}

export interface MissionNodeRecord {
  id: string;
  missionId: string;
  nodeKey: string;
  title: string;
  objective: string;
  acceptanceCriteria: string[];
  workerType: MissionWorkerType;
  targetSlug?: string;
  tempRole?: string;
  dependsOn: string[];
  status: MissionNodeStatus;
  taskId?: string;
  attempt: number;
  maxRetries: number;
  outputSummary?: string;
  outputArtifacts: string[];
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface MissionRecord {
  id: string;
  title: string;
  goal: string;
  originScopeId: string;
  status: MissionStatus;
  maxNodes: number;
  maxRetries: number;
  summary?: string;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  nodeCount?: number;
  doneCount?: number;
  runningCount?: number;
  failedCount?: number;
  reviewCount?: number;
}

export interface MissionDetailRecord {
  mission: MissionRecord;
  nodes: MissionNodeRecord[];
}

export interface TempRoleStatsRecord {
  roleSlug: string;
  latestTitle: string;
  runs: number;
  wins: number;
  fails: number;
  latestSummary?: string;
  promotedSlug?: string;
  lastRunAt: string;
  suggestedPromotion: boolean;
}

export interface TempRoleRunEntry {
  id: string;
  roleSlug: string;
  roleTitle: string;
  missionId: string;
  nodeId: string;
  taskId: string;
  status: 'done' | 'failed';
  summary?: string;
  artifacts: string[];
  createdAt: string;
}

export interface MissionRepo {
  createMissionWithNodes(mission: MissionRecord, nodes: readonly MissionNodeRecord[]): void;
  bindNodeTaskInTx(nodeId: string, attempt: number, task: TaskRecord): MissionNodeRecord | null;
  bindExistingNodeTask(nodeId: string, attempt: number, taskId: string): MissionNodeRecord | null;
  markNodeDispatchFailed(nodeId: string, errorMessage: string, finishedAt?: string): MissionNodeRecord | null;
  settleNodeAttempt(input: {
    nodeId: string;
    expectedTaskId?: string;
    expectedState?: 'running' | 'needs_review';
    status: MissionNodeStatus;
    outputSummary?: string;
    outputArtifacts?: string[];
    errorMessage?: string;
    finishedAt?: string;
    tempRoleRecord?: TempRoleRunEntry;
  }): MissionNodeRecord | null;
  listMissions(limit?: number): MissionRecord[];
  listActiveMissions(): MissionRecord[];
  getMissionDetail(missionId: string): MissionDetailRecord | null;
  findNodeByTaskId(taskId: string): MissionNodeRecord | null;
  updateMissionStatus(
    missionId: string,
    status: MissionStatus,
    patch?: { summary?: string; failureReason?: string; finishedAt?: string }
  ): MissionRecord | null;
  retryNodeAtomic(
    missionId: string,
    nodeId: string,
    errorMessage?: string,
    allowRunning?: boolean
  ): { mission: MissionRecord; node: MissionNodeRecord; previousTaskId?: string } | null;
  cancelPendingNodes(missionId: string, reason?: string): number;
  cancelMissionAtomic(
    missionId: string,
    reason?: string
  ): { mission: MissionRecord; transitioned: boolean; runningTaskIds: string[] } | null;
  listTempRoleStats(): TempRoleStatsRecord[];
  markTempRolePromoted(roleSlug: string, promotedSlug: string): void;
}

export interface PromoteTempRoleResult {
  ok: boolean;
  workstream: WorkstreamRecord;
  lessonId?: string;
  notice: string;
}

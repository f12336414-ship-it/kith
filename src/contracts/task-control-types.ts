import type { MemoryDelegationLineage } from './memory-delegation-types.js';

export type ControlAutonomy = 'full' | 'draft' | 'manual';

export interface SchedulerControlState {
  state: 'running' | 'stopped';
  stopGeneration: number;
  actor?: string;
  reason?: string;
  updatedAt: string;
}

export interface SchedulerControlRepo {
  getControlState(): SchedulerControlState;
  stopAll(actor?: string, reason?: string): SchedulerControlState;
  resumeAll(actor?: string): SchedulerControlState;
}

export type TaskTrustedOrigin =
  | 'user_web'
  | 'user_workstream'
  | 'user_im'
  | 'user_chat'
  | 'workstream_schedule'
  | 'event_router'
  | 'discovery'
  | 'mission'
  | 'recovery'
  | 'subtask'
  | 'system';

export interface TaskCapabilityCeiling {
  autonomy: ControlAutonomy;
  previewOnly?: boolean;
  readOnly?: boolean;
  denyPlatformWrites?: boolean;
  allowDiscoveryReadOnly?: boolean;
  ephemeralWorker?: boolean;
  allowedWriteRoots?: string[];
  origin: TaskTrustedOrigin;
  parentTaskId?: string;
  missionId?: string;
  missionNodeId?: string;
  tempRole?: string;
  delegationDepth?: number;
  userInitiated?: boolean;
  workstreamControlRevision?: number;
  memoryLineage?: MemoryDelegationLineage;
}

export interface TaskTrustedContext<TTask = unknown> {
  origin: TaskTrustedOrigin;
  originMessageId?: string;
  parentTaskId?: string;
  previewOnly?: boolean;
  readOnly?: boolean;
  denyPlatformWrites?: boolean;
  allowDiscoveryReadOnly?: boolean;
  ephemeralWorker?: boolean;
  allowedWriteRoots?: string[];
  missionId?: string;
  missionNodeId?: string;
  tempRole?: string;
  delegationDepth?: number;
  userInitiated?: boolean;
  memoryLineage?: MemoryDelegationLineage;
  persistTask?: (task: TTask) => void;
}

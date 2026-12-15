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
  | 'recovery'
  | 'subtask'
  | 'system';

export interface TaskCapabilityCeiling {
  autonomy: ControlAutonomy;
  previewOnly?: boolean;
  readOnly?: boolean;
  denyPlatformWrites?: boolean;
  allowDiscoveryReadOnly?: boolean;
  allowedWriteRoots?: string[];
  origin: TaskTrustedOrigin;
  parentTaskId?: string;
  workstreamControlRevision?: number;
}

export interface TaskTrustedContext<TTask = unknown> {
  origin: TaskTrustedOrigin;
  parentTaskId?: string;
  previewOnly?: boolean;
  readOnly?: boolean;
  denyPlatformWrites?: boolean;
  allowDiscoveryReadOnly?: boolean;
  allowedWriteRoots?: string[];
  persistTask?: (task: TTask) => void;
}

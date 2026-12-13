import type { TaskRecord } from './types.js';
import type { SkillSummary } from './runtime-types.js';

export type WorkstreamStatus = 'active' | 'paused' | 'done' | 'archived';
export type WorkstreamAutonomy = 'full' | 'draft' | 'manual';
export type WorkstreamPhase = 'ready' | 'running' | 'waiting_event' | 'waiting_user' | 'circuit_open' | 'done';

export interface WorkstreamArtifact {
  name: string;
  relPath: string;
  kind: 'doc' | 'image' | 'file';
  sizeBytes: number;
  updatedAt: string;
}

export interface WorkstreamRecord {
  revision: string;
  slug: string;
  title: string;
  status: WorkstreamStatus;
  autonomy: WorkstreamAutonomy;
  phase: WorkstreamPhase;
  waitFor?: string;
  waitReason?: string;
  monitor?: string;
  monitorIntervalSec?: number;
  monitorNetwork?: boolean;
  maxTurnsPerBurst: number;
  platforms: string[];
  browserProfile?: string;
  cadence: string;
  focus: string;
  progress: string[];
  nextStep: string;
  artifactDir?: string;
  skillIds: string[];
  keywords: string[];
  rawContent: string;
  updatedAt: string;
  activeRunCount: number;
  failedRunCount: number;
  totalRunCount: number;
  recentRuns: TaskRecord[];
  artifacts: WorkstreamArtifact[];
  skills: SkillSummary[];
  nextWakeup: { topicKey: string; wakeAtIso: string; note: string } | null;
  latestActivity?: WorkstreamActivityItem;
  chatMessageCount?: number;
}

export type WorkstreamActivityKind = 'monitor' | 'trigger' | 'tool' | 'task_status' | 'receipt' | 'chat';

export interface WorkstreamActivityItem {
  id: string;
  slug: string;
  kind: WorkstreamActivityKind;
  summary: string;
  detail?: string;
  taskId?: string;
  status?: 'ok' | 'running' | 'warn' | 'error';
  at: string;
}

export interface WorkstreamDetailRecord {
  workstream: WorkstreamRecord;
  scopeId: string;
  chatMessages: Array<{ id: string; role: 'user' | 'assistant' | 'system'; content: string; artifactPath?: string; createdAt: string }>;
  scopeSummary?: string;
  scopeSummaryUpdatedAt?: string;
  activity: WorkstreamActivityItem[];
  lastMonitor?: WorkstreamActivityItem | null;
}

interface WorkstreamSettings {
  wakeAt?: string | null;
  autonomy?: WorkstreamAutonomy;
  platforms?: string[];
  browserProfile?: string;
  cadence?: string;
  artifactDir?: string;
  monitor?: string;
  monitorIntervalSec?: number;
  monitorNetwork?: boolean;
  maxTurnsPerBurst?: number;
}

export interface CreateWorkstreamInput extends WorkstreamSettings {
  title: string;
  slug?: string;
  goal?: string;
  nextStep?: string;
}

export interface UpdateWorkstreamInput extends WorkstreamSettings {
  revision?: string;
  title?: string;
  status?: WorkstreamStatus;
  waitFor?: string;
  waitReason?: string;
  content?: string;
}

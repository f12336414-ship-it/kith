import type { ProactiveWakeupInput } from './runtime-types.js';
import type {
  DispatchTaskInput,
  DispatchTaskResult,
  LessonRecord,
  LessonUpsertInput,
  TaskRecord,
  UsageRecord,
} from './types.js';

export interface InternalToolSpec {
  name: string;
  description: string;
  lane: 'both' | 'chat' | 'task';
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface ProjectMemoryEntry {
  filename: string;
  slug: string;
  content: string;
}

export interface ProjectMemoryPort {
  readCore(): string;
  listLessons(scope?: string): LessonRecord[];
  upsertLesson(input: LessonUpsertInput): LessonRecord;
  listProjects(): string[];
  projectExists(name: string): boolean;
  readProject(name: string): string;
  writeProject(name: string, content: string): string;
  listProjectEntries(): ProjectMemoryEntry[];
}

export interface TaskQueryPort {
  dispatchTask(input: DispatchTaskInput): Promise<DispatchTaskResult>;
  inspectTask(taskId: string): TaskRecord | null;
  listTasks(limit?: number): TaskRecord[];
  listActiveTasks(): TaskRecord[];
}

export interface ProactiveQueryPort {
  getWakeWhen(topicKey: string): string | undefined;
  scheduleWakeup(input: ProactiveWakeupInput): void;
  clearWakeWhen(topicKey: string): void;
}

export interface PromptBundle {
  identity: string;
  workflows: string;
}

export interface PromptLoaderPort {
  init(): void;
  load(): PromptBundle;
}

export interface BillingRecorderPort {
  recordUsage(input: Omit<UsageRecord, 'id' | 'createdAt'>): UsageRecord;
}

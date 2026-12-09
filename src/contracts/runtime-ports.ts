import type { ProactiveItem, ProactiveStateRecord, ProactiveWakeupInput } from './runtime-types.js';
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
  updatedAt: string;
}

export interface ProjectMemoryPort {
  readCore(): string;
  listLessons(scope?: string): LessonRecord[];
  upsertLesson(input: LessonUpsertInput): LessonRecord;
  listProjects(): string[];
  projectExists(name: string): boolean;
  readProject(name: string): string;
  writeProject(name: string, content: string): void;
  listProjectEntries(): ProjectMemoryEntry[];
}

export interface TaskQueryPort {
  dispatchTask(input: DispatchTaskInput): DispatchTaskResult;
  inspectTask(taskId: string): TaskRecord | null;
  listTasks(limit?: number): TaskRecord[];
  listActiveTasks(): TaskRecord[];
}

export interface ProactiveQueryPort {
  listState(): { items: ProactiveItem[]; topics: ProactiveStateRecord[] };
  scheduleWakeup(input: ProactiveWakeupInput): void;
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

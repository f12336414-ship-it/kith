import type { InternalToolName } from './permissions.js';
import type { AcpPreset, ConnectionQuotaSnapshot, ModelChoice, ModelConnection } from './model-types.js';
import type {
  EvolutionRunRecord,
  LoginRequestInput,
  LoginResolveResult,
  ProactiveItem,
  ProactiveStateRecord,
  ProactiveWakeupInput,
} from './runtime-types.js';
import type {
  AuthProfileInfo,
  AuthStatusInfo,
  InstalledToolsSnapshot,
  KithSettings,
  OAuthSessionInfo,
} from './settings-types.js';
import type { TaskTrustedContext } from './task-control-types.js';
import type {
  BillingMode,
  DispatchTaskInput,
  DispatchTaskResult,
  LessonFeedbackInput,
  LessonRecord,
  LessonUpsertInput,
  MemorySearchHit,
  TaskRecord,
  UsageRecord,
} from './types.js';

export interface ToolParamField {
  type: 'string' | 'number' | 'boolean' | 'enum' | 'record' | 'string_array' | 'record_array';
  description?: string;
  optional?: boolean;
  min?: number;
  max?: number;
  integer?: boolean;
  values?: readonly string[];
}

export interface ToolExecutionContext {
  taskSignal?: AbortSignal;
  signal?: AbortSignal;
  lane: 'chat' | 'task';
  taskId?: string;
  attemptId?: string;
}

export type DefineToolFn = (
  name: InternalToolName,
  description: string,
  parameters: Record<string, ToolParamField>,
  handler: (parsed: Record<string, unknown>, context?: ToolExecutionContext) => Promise<unknown>
) => InternalToolSpec;

export interface InternalToolSpec {
  name: string;
  description: string;
  lane: 'both' | 'chat' | 'task';
  parameters: Record<string, ToolParamField>;
  execute: (args: Record<string, unknown>, context?: ToolExecutionContext) => Promise<unknown>;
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
  getLessonById?(id: string): LessonRecord | null;
  upsertLesson(input: LessonUpsertInput): LessonRecord;
  recordLessonFeedback?(input: LessonFeedbackInput): LessonRecord | null;
  listProjects(): string[];
  projectExists(name: string): boolean;
  readProject(name: string): string;
  writeProject(name: string, content: string): void;
  getProjectEntry(name: string): ProjectMemoryEntry | null;
  listProjectEntries(): ProjectMemoryEntry[];
}

export interface TaskQueryPort {
  inspectTask(taskId: string): TaskRecord | null;
  listTasks(limit?: number): TaskRecord[];
  listActiveTasks(): TaskRecord[];
}

export interface ProactivePort {
  listState(): { items: ProactiveItem[]; topics: ProactiveStateRecord[] };
  scheduleWakeup(input: ProactiveWakeupInput): void;
  cancelWakeup(topicKey: string): void;
  recordDirectNotice(topicKey: string, title: string, body: string, urgency: 'normal' | 'urgent', dedupeKey?: string): ProactiveItem;
}

export interface PromptBundle {
  identity: string;
  workflows: string;
}

export interface PromptLoaderPort {
  init(): void;
  load(): PromptBundle;
}

export interface RecordUsageInput {
  lane: 'chat' | 'task' | 'proactive';
  taskId?: string;
  connectionId?: string;
  engine: string;
  model?: string;
  billingMode: BillingMode;
  inputTokens?: number;
  outputTokens?: number;
  turns?: number;
  toolCalls?: number;
  durationMs: number;
  costUsd?: number;
}

export interface BillingRecorderPort {
  record(input: RecordUsageInput): UsageRecord;
}

export interface MemoryToolPort extends ProjectMemoryPort {
  search(query: string, limit?: number, scopeId?: string): { memories: MemorySearchHit[]; lessons: LessonRecord[] };
  writeCore(content: string, reason?: string): void;
  appendInbox(note: string, reason?: string): void;
}

export interface TaskDispatchPort {
  dispatchTask(input: DispatchTaskInput, once?: ModelChoice, trusted?: TaskTrustedContext<TaskRecord>): DispatchTaskResult;
}

export interface TaskCancellation {
  cancelled: boolean;
  task: TaskRecord | null;
  cleanupPending?: boolean;
  needsCheckCount?: number;
}

export interface EvolutionToolPort {
  applyL1Skill(name: string, description: string, scope: string, content: string): EvolutionRunRecord;
  validateAndRegisterL2Tool(
    toolName: string,
    scriptFilename: string,
    scriptContent: string,
    testCommand: string,
    signal?: AbortSignal
  ): Promise<EvolutionRunRecord>;
}

export interface LoginPromptPort {
  request(input: LoginRequestInput): Promise<LoginResolveResult>;
}

export interface OAuthPort {
  resolveProfileHome(preset: string, profileId?: string): string;
  listProfiles(preset: AcpPreset): AuthProfileInfo[];
  startFlow(input: { preset: AcpPreset; label?: string; proxyUrl?: string }): Promise<OAuthSessionInfo>;
  getFlow(flowId: string): OAuthSessionInfo | null;
  submitCode(flowId: string, rawCode: string): Promise<OAuthSessionInfo>;
  cancelFlow(flowId: string): { cancelled: boolean };
  deleteProfile(preset: AcpPreset, profileId: string): boolean;
}

export interface AuthInspectorPort {
  inspectAuthStatus(settings: KithSettings, activeProfileHome?: string): AuthStatusInfo;
  probeUpstreamNetwork(proxyUrl?: string): Promise<{ ok: boolean; latencyMs: number; detail: string; actionHint?: string }>;
}

export interface LocalToolsPort {
  inspect(forceRefresh?: boolean): Promise<InstalledToolsSnapshot>;
  invalidate(): void;
  formatSummary(): string;
}

export type ConnectionQuotaProbe = (
  connection: ModelConnection,
  opts: { apiKey?: string; profileHome?: string; proxyUrl?: string }
) => Promise<Omit<ConnectionQuotaSnapshot, 'connectionId' | 'kind' | 'localUsage' | 'cooldownUntil'>>;

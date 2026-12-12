import type {
  EvolutionRunRecord,
  LoginRequestInput,
  LoginResolveResult,
  ProactiveItem,
  ProactiveStateRecord,
  ProactiveWakeupInput,
} from './runtime-types.js';
import type {
  AcpPreset,
  AuthProfileInfo,
  AuthStatusInfo,
  InstalledToolsSnapshot,
  KithSettings,
  OAuthSessionInfo,
} from './settings-types.js';
import type {
  BillingMode,
  DispatchTaskInput,
  DispatchTaskResult,
  LessonRecord,
  LessonUpsertInput,
  MemorySearchHit,
  TaskRecord,
  UsageRecord,
} from './types.js';

export interface ToolParamField {
  type: 'string' | 'number' | 'boolean' | 'enum' | 'record' | 'string_array';
  description?: string;
  optional?: boolean;
  min?: number;
  max?: number;
  integer?: boolean;
  values?: readonly string[];
}

export interface ToolExecutionContext {
  signal?: AbortSignal;
  lane: 'chat' | 'task';
  taskId?: string;
}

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
  upsertLesson(input: LessonUpsertInput): LessonRecord;
  listProjects(): string[];
  projectExists(name: string): boolean;
  readProject(name: string): string;
  writeProject(name: string, content: string): void;
  getProjectEntry(name: string): ProjectMemoryEntry | null;
  listProjectEntries(): ProjectMemoryEntry[];
}

export interface TaskQueryPort {
  dispatchTask(input: DispatchTaskInput): DispatchTaskResult;
  inspectTask(taskId: string): TaskRecord | null;
  listTasksByIds(ids: string[]): TaskRecord[];
  listTasks(limit?: number): TaskRecord[];
  listActiveTasks(): TaskRecord[];
}

export interface ProactiveQueryPort {
  listState(): { items: ProactiveItem[]; topics: ProactiveStateRecord[] };
  scheduleWakeup(input: ProactiveWakeupInput): void;
  recordDirectNotice?(topicKey: string, title: string, body: string, urgency: 'normal' | 'urgent'): ProactiveItem;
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
  search(query: string, limit?: number): { memories: MemorySearchHit[]; lessons: LessonRecord[] };
  writeCore(content: string, reason?: string): void;
  appendInbox(note: string, reason?: string): void;
}

export interface TaskControlPort extends TaskQueryPort {
  cancelTask(taskId: string): { cancelled: boolean; task: TaskRecord | null };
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
  listProfiles(preset: AcpPreset, activeProfileId?: string): AuthProfileInfo[];
  startFlow(input: { preset: AcpPreset; label?: string; profileId?: string; proxyUrl?: string }): Promise<OAuthSessionInfo>;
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

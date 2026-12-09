import type {
  AcpMcpServerConfig,
  ChatMessage,
  DispatchTaskInput,
  DispatchTaskResult,
  EffortTier,
  LessonRecord,
  LessonUpsertInput,
  MemorySearchHit,
  PermissionDecision,
  PermissionRequest,
  TaskRecord,
  TaskStatus,
  UsageRecord,
  UsageSummary,
} from './types.js';
import type {
  ApprovalRecord,
  ApprovalStatus,
  ArchiveResult,
  EvolutionRunRecord,
  ExternalMcpConfig,
  LockAcquireResult,
  LoginRequestInput,
  LoginResolveResult,
  ProactiveStateRecord,
  ResourceLockRecord,
  SkillDocument,
  SkillSummary,
} from './runtime-types.js';
import type {
  ConnectionTestResult,
  DetectedCliInfo,
  KithSettings,
  MaskedSecretInfo,
  RadarConfig,
} from './settings-types.js';

export type { BrowserLauncherPort, WebChannelHandlers } from './web-ports.js';

export interface AgentSessionOptions {
  cwd: string;
  mcpServers: AcpMcpServerConfig[];
  onPermission: (req: PermissionRequest) => Promise<PermissionDecision>;
}

export interface AgentPromptCallbacks {
  onTextDelta?: (delta: string) => void;
  onThoughtDelta?: (delta: string) => void;
  onToolUpdate?: (toolCallId: string, title: string, status: string) => void;
}

export interface AgentPromptResult {
  text: string;
  stopReason: string;
  toolCalls: number;
  durationMs: number;
  ttftMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  model?: string;
}

export interface TraceStep {
  stage: string;
  label: string;
  status: 'done' | 'error';
  startedAt: string;
  endedAt: string;
  durationMs: number;
  detail?: string;
  meta?: Record<string, unknown>;
}

export interface TurnTracePayload {
  traceId: string;
  sessionId: string;
  lane: 'chat' | 'task';
  engine: string;
  model?: string;
  input: string;
  output: string;
  thoughts?: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  ttftMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  toolCalls: Array<{ id: string; title: string; status: string; timestamp: string }>;
  steps: TraceStep[];
  error?: string;
}

export interface ObservabilityPort {
  getTraceUrl(traceId: string): string | undefined;
  recordTurnTrace(trace: TurnTracePayload): Promise<{ exported: boolean; error?: string }>;
  testConnection(): Promise<ConnectionTestResult>;
  createAutoLoginRedirect?(requestHost?: string, targetPath?: string): Promise<{ location: string; setCookies: string[] }>;
}

export interface AgentSessionHandle {
  readonly sessionId: string;
  setEffort?(tier: EffortTier): Promise<string | undefined>;
  prompt(text: string, callbacks?: AgentPromptCallbacks): Promise<AgentPromptResult>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export interface AgentEnginePort {
  readonly name: string;
  createSession(options: AgentSessionOptions): Promise<AgentSessionHandle>;
  testConnection?(): Promise<ConnectionTestResult>;
  dispose(): Promise<void>;
}

export interface SandboxExecRequest {
  workDir: string;
  command: string;
  timeoutMs?: number;
  allowNetwork?: boolean;
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface SandboxPort {
  readonly name: string;
  exec(req: SandboxExecRequest): Promise<SandboxExecResult>;
}

export interface InternalToolHandlers {
  memorySearch(query: string, limit?: number): Promise<{ memories: MemorySearchHit[]; lessons: LessonRecord[] }>;
  memorySave(input: {
    target: 'core' | 'inbox' | 'lesson' | 'project';
    content: string;
    scope?: string;
    summary?: string;
    reason?: string;
    projectName?: string;
  }): Promise<{ ok: boolean; detail: string }>;
  dispatchTask(input: DispatchTaskInput): Promise<DispatchTaskResult>;
  inspectTask(taskId: string): Promise<TaskRecord | null>;
  cancelTask(taskId: string): Promise<{ cancelled: boolean; task: TaskRecord | null }>;
  sandboxExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult>;
  skillRead?: (skillId: string) => Promise<SkillDocument | null>;
  skillSave?: (input: { name: string; description: string; scope: string; content: string }) => Promise<EvolutionRunRecord>;
  registerL2Tool?: (input: {
    toolName: string;
    scriptFilename: string;
    scriptContent: string;
    testCommand: string;
  }) => Promise<EvolutionRunRecord>;
  scheduleWakeup?: (input: {
    topicKey: string;
    note: string;
    wakeAtIso: string;
  }) => Promise<{ ok: boolean; topicKey: string; wakeAtIso: string }>;
  requestLogin?: (input: LoginRequestInput) => Promise<LoginResolveResult>;
}

export interface CapabilityServerPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  getMcpServerConfig(): AcpMcpServerConfig;
}

export interface SkillLoaderPort {
  listSkills(): SkillSummary[];
  readSkill(id: string): SkillDocument | null;
}

export interface ExternalMcpPort {
  getServersForLane(lane: 'chat' | 'task', tags?: string[]): AcpMcpServerConfig[];
  listConfigs(): ExternalMcpConfig[];
  saveConfigs(servers: ExternalMcpConfig[]): void;
}

export interface SecretsPort {
  get(key: string): string | undefined;
  pick(keys: string[]): Record<string, string>;
  set(key: string, value: string): void;
  remove(key: string): void;
  listMasked(keys: string[]): MaskedSecretInfo[];
}

export interface SettingsPort {
  get(): KithSettings;
  update(patch: Partial<KithSettings>): KithSettings;
  detectAcpClis(): DetectedCliInfo[];
}

export interface NotifierPort {
  notify(title: string, body: string, urgency?: 'normal' | 'urgent'): Promise<void>;
}

export interface SignalWatcherPort {
  start(): void;
  reload(config: RadarConfig): void;
  stop(): void;
}

export interface BackupPort {
  exportWorkspaceArchive(): Promise<{ filename: string; buffer: Buffer }>;
}

export interface MessageRepo {
  append(message: ChatMessage): void;
  listRecent(limit: number): ChatMessage[];
}

export interface TaskRepo {
  create(task: TaskRecord): void;
  getById(id: string): TaskRecord | null;
  findByActiveIdempotencyKey(key: string): TaskRecord | null;
  list(limit?: number): TaskRecord[];
  listActive(): TaskRecord[];
  updateStatus(id: string, status: TaskStatus, receiptJson?: string): void;
  updateCheckpoint(id: string, checkpointJson: string): void;
}

export interface ApprovalRepo {
  create(record: ApprovalRecord): void;
  getById(id: string): ApprovalRecord | null;
  listPending(): ApprovalRecord[];
  listAll(limit?: number): ApprovalRecord[];
  resolve(id: string, status: ApprovalStatus, reason?: string): ApprovalRecord | null;
}

export interface ResourceLockRepo {
  acquireBatch(taskId: string, sortedKeys: string[], ttlMs: number): LockAcquireResult;
  renewTaskLocks(taskId: string, ttlMs: number): number;
  releaseTaskLocks(taskId: string): number;
  listActive(): ResourceLockRecord[];
  purgeExpired(): number;
}

export interface ProactiveRepo {
  recordSignalIfNew(signalKey: string, source: string, cursorValue?: string): boolean;
  addSalience(topicKey: string, delta: number): number;
  getTopicState(topicKey: string): ProactiveStateRecord | null;
  listTopics(): ProactiveStateRecord[];
  setWakeWhen(topicKey: string, note: string, wakeAtIso: string): void;
  listDueWakeups(nowIso: string): Array<{ topicKey: string; note: string; wakeAtIso: string }>;
  clearWakeWhen(topicKey: string): void;
}

export interface EvolutionRepo {
  create(run: EvolutionRunRecord): void;
  getById(id: string): EvolutionRunRecord | null;
  list(limit?: number): EvolutionRunRecord[];
  update(id: string, patch: Partial<Pick<EvolutionRunRecord, 'status' | 'checksPassed' | 'stableCommit' | 'diffSummary'>>): EvolutionRunRecord | null;
}

export interface MemoryIndexRepo {
  upsertDocument(path: string, title: string, content: string): void;
  removeDocument(path: string): void;
  searchDocuments(query: string, limit: number): MemorySearchHit[];
  upsertLesson(input: LessonUpsertInput): LessonRecord;
  listLessons(scope?: string): LessonRecord[];
  markLessonSuperseded(id: string, supersededBy: string): void;
  deleteLesson(id: string): boolean;
}

export interface UsageRepo {
  record(entry: UsageRecord): void;
  summary(): UsageSummary;
}

export interface MaintenancePort {
  runMaintenance(): { checkpointed: boolean; vacuumed: boolean; optimized: boolean };
  offloadArtifact(taskOrSessionId: string, filename: string, content: string): string;
  readArtifact(relPath: string): string | null;
  getDbStats(): { dbSizeBytes: number; messageCount: number; taskCount: number; lessonCount: number };
}

export interface ArchivePort {
  archiveOlderThan(retentionDays: number, now?: Date): ArchiveResult;
}

export interface ChannelPort {
  start(): Promise<void>;
  stop(): Promise<void>;
}

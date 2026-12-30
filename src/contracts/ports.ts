import type { ModelConnection, ModelPin } from './model-types.js';
import type { AcpMcpServerConfig, ChatAttachmentInput, DispatchTaskInput, DispatchTaskResult, EffortTier, LessonFeedbackInput, LessonRecord, MemorySaveToolInput, MemorySearchHit, PermissionDecision, PermissionRequest, PlatformStep, TaskRecord } from './types.js';
import type { EvolutionRunRecord, ExternalMcpConfig, LoginRequestInput, LoginResolveResult, SkillDocument, SkillSummary } from './runtime-types.js';
import type { ConnectionTestResult, DetectedCliInfo, KithSettings, MaskedSecretInfo, RadarConfig } from './settings-types.js';
import type { ContextExpandInput, ContextExpandResult, ContextSearchHit, ContextSearchInput } from './context-types.js';
import type { EmailAccountSummary, EmailListInput, EmailMessageDetail, EmailMessageSummary, EmailReadInput, EmailSendInput, EmailSendResult } from './email-types.js';
import type { ExternalActionFinishInput, ExternalActionListQuery, ExternalActionRecord, ExternalActionReserveInput, ExternalActionReserveResult } from './external-action-types.js';
import type { TaskCancellation, ToolExecutionContext } from './runtime-ports.js';
export type { BrowserLauncherPort, BrowserSessionCoordinatorPort, HumanBrowserLease, ObservabilityUiPort } from './web-ports.js';
import type { MemoryProxyToolHandlers } from './memory-service-ports.js';
import type { SiteCredentialCheckReport } from './site-credential-types.js';
export * from './site-credential-types.js';
export * from './context-types.js';
export * from './email-types.js';
export * from './external-action-types.js';
export * from './memory-service-ports.js';
export * from './monitoring-types.js';
export * from './discovery-types.js';
export * from './discovery-repo.js';
export * from './mission-types.js';
export * from './runtime-ports.js';
export * from './repo-ports.js';
export * from './task-lifecycle.js';
export * from './action-intent.js';
export * from './csdn-mandates.js';

export interface AgentSessionOptions {
  scopeId?: string;
  pin?: ModelPin;
  signal?: AbortSignal;
  lane?: 'chat' | 'task';
  taskId?: string;
  attemptId?: string;
  cwd: string;
  mcpServers: AcpMcpServerConfig[];
  /** Task Lane least-privilege credential env only (never passed to Chat Lane). */
  extraEnv?: Readonly<Record<string, string>>;
  /** Host-side final liveness check before a permissioned external tool starts. */
  isExecutionActive?: () => boolean;
  onPermission: (req: PermissionRequest, signal?: AbortSignal) => Promise<PermissionDecision>;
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
  name?: string;
  scopeId?: string;
  userId?: string;
  lane: 'chat' | 'task';
  engine: string;
  model?: string;
  input: string;
  promptInput?: string;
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
  metadata?: Record<string, unknown>;
  error?: string;
}

export interface ObservabilityPort {
  getTraceUrl(traceId: string): string | undefined;
  recordTurnTrace(trace: TurnTracePayload): Promise<{ exported: boolean; error?: string }>;
  testConnection(): Promise<ConnectionTestResult>;
}

export interface AgentSessionHandle {
  readonly engine?: string;
  readonly pin?: ModelPin;
  readonly metadata?: { models: string[]; httpMcp: boolean; currentModel?: string };
  readonly sessionId: string;
  setEffort?(tier: EffortTier): Promise<string | undefined>;
  prompt(text: string, callbacks?: AgentPromptCallbacks, attachments?: readonly ChatAttachmentInput[], promptOpts?: { historyText?: string }): Promise<AgentPromptResult>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export type ModelEngineFactory = (target: ModelConnection, model: string, proxy?: string, testKey?: string) => AgentEnginePort;

export interface AgentEnginePort {
  sessionKey?(scopeId: string): string;
  readonly name: string;
  createSession(options: AgentSessionOptions): Promise<AgentSessionHandle>;
  testConnection?(): Promise<ConnectionTestResult>;
  dispose(): Promise<void>;
}

import type { SandboxRuntimeProfile } from './sandbox-settings.js';
export interface SandboxMount {
  hostDir: string;
  containerDir: string;
}

export interface SandboxExecRequest {
  workspaceRoot?: string;
  signal?: AbortSignal;
  workDir: string;
  command: string;
  timeoutMs?: number;
  allowNetwork?: boolean;
  runtime?: SandboxRuntimeProfile;
  image?: string;
  readOnlyMounts?: SandboxMount[];
  env?: Record<string, string>;
  scopeId?: string;
  monitorPlatform?: string;
  monitorScript?: { path: string; sha256: string; runner: 'node' | 'python3' | 'sh'; content: string };
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  missingRuntimeHint?: string;
}

export interface SandboxProvisionResult {
  ok: boolean;
  profile: SandboxRuntimeProfile;
  image: string;
  alreadyPresent: boolean;
  verifiedVersions: Record<string, string>;
  activatedAsDefault: boolean;
  detail: string;
}

export interface SandboxPort {
  readonly name: string;
  exec(req: SandboxExecRequest): Promise<SandboxExecResult>;
  provision?(profile: SandboxRuntimeProfile, opts?: { signal?: AbortSignal; setAsDefault?: boolean }): Promise<SandboxProvisionResult>;
}

export interface InternalToolHandlers extends MemoryProxyToolHandlers {
  platformStep?: (input: PlatformStep, context?: ToolExecutionContext) => Promise<{ ok: boolean }>;
  memorySearch(query: string, limit?: number, context?: ToolExecutionContext): Promise<{ memories: MemorySearchHit[]; lessons: LessonRecord[] }>;
  memorySave(input: MemorySaveToolInput, context?: ToolExecutionContext): Promise<{ ok: boolean; detail: string }>;
  lessonFeedback?: (
    input: LessonFeedbackInput,
    context?: ToolExecutionContext
  ) => Promise<{ ok: boolean; lesson?: LessonRecord; detail: string }>;
  dispatchTask(input: DispatchTaskInput, context?: ToolExecutionContext): Promise<DispatchTaskResult>;
  inspectTask(taskId: string, context?: ToolExecutionContext): Promise<TaskRecord | null>;
  cancelTask(taskId: string, context?: ToolExecutionContext): Promise<TaskCancellation>;
  sandboxExec?: (req: SandboxExecRequest, context?: ToolExecutionContext) => Promise<SandboxExecResult>;
  sandboxProvision?: (input: { profile: SandboxRuntimeProfile; setAsDefault?: boolean }, context?: ToolExecutionContext) => Promise<SandboxProvisionResult>;
  skillRead?: (skillId: string) => Promise<SkillDocument | null>;
  skillSave?: (input: { name: string; description: string; scope: string; content: string }) => Promise<EvolutionRunRecord>;
  registerL2Tool?: (input: {
    toolName: string;
    scriptFilename: string;
    scriptContent: string;
    testCommand: string;
  }, context?: ToolExecutionContext) => Promise<EvolutionRunRecord>;
  scheduleWakeup?: (input: {
    topicKey: string;
    note: string;
    wakeAtIso: string;
  }, context?: ToolExecutionContext) => Promise<{ ok: boolean; topicKey: string; wakeAtIso: string }>;
  requestLogin?: (input: LoginRequestInput, context?: ToolExecutionContext) => Promise<LoginResolveResult>;
  siteCredentialCheck?: (input: { site?: string }, context?: ToolExecutionContext) => Promise<SiteCredentialCheckReport>;
  emailListAccounts?: () => Promise<{ accounts: EmailAccountSummary[] }>;
  emailListMessages?: (input: EmailListInput) => Promise<{
    account: EmailAccountSummary;
    folder: string;
    total: number;
    messages: EmailMessageSummary[];
  }>;
  emailReadMessage?: (input: EmailReadInput) => Promise<{
    account: EmailAccountSummary;
    message: EmailMessageDetail;
  }>;
  emailSend?: (input: EmailSendInput, context?: ToolExecutionContext) => Promise<EmailSendResult>;
  csdnPublish?: (input: import('./csdn-mandates.js').CsdnActionInput, context?: ToolExecutionContext) => Promise<import('./csdn-mandates.js').CsdnPublishResult>;
  contextSearch?: (input: ContextSearchInput, context?: ToolExecutionContext) => Promise<{
    scopeId: string;
    scannedBounded: boolean;
    hits: ContextSearchHit[];
  }>;
  contextExpand?: (input: ContextExpandInput, context?: ToolExecutionContext) => Promise<ContextExpandResult>;
  actionReserve?: (input: ExternalActionReserveInput, context?: ToolExecutionContext) => Promise<ExternalActionReserveResult>;
  actionFinish?: (input: ExternalActionFinishInput, context?: ToolExecutionContext) => Promise<{ updated: boolean; action: ExternalActionRecord | null }>;
  actionReconcile?: InternalToolHandlers['actionFinish'];
  actionList?: (query: ExternalActionListQuery, context?: ToolExecutionContext) => Promise<{ actions: ExternalActionRecord[] }>;
  monitorListPlans?: (input: { slug?: string }) => Promise<{ plans: import('./monitoring-types.js').MonitorPlanRecord[] }>;
  monitorSavePlan?: (input: import('./monitoring-types.js').UpsertMonitorPlanInput, context?: ToolExecutionContext) => Promise<{ ok: boolean; plan: import('./monitoring-types.js').MonitorPlanRecord }>;
  monitorListSubscriptions?: (input: { targetSlug?: string }) => Promise<{ subscriptions: import('./monitoring-types.js').EventSubscriptionRecord[] }>;
  monitorSaveSubscription?: (input: import('./monitoring-types.js').UpsertSubscriptionInput, context?: ToolExecutionContext) => Promise<{ ok: boolean; subscription: import('./monitoring-types.js').EventSubscriptionRecord }>;
  notifyUser?: (input: { title: string; body: string; urgency?: 'normal' | 'urgent' }, context?: ToolExecutionContext) => Promise<{ ok: boolean; noticeId?: string; detail: string }>;
  discoveryList?: (input: { status?: import('./discovery-types.js').DiscoveryStatus; limit?: number }) => Promise<{ items: import('./discovery-types.js').DiscoveryRecord[] }>;
  discoveryDetail?: (input: { discoveryId: string }) => Promise<import('./discovery-types.js').DiscoveryDetail | null>;
  discoverySave?: (input: import('./discovery-types.js').UpsertDiscoveryResearchInput, context?: ToolExecutionContext) => Promise<{ ok: boolean; discovery: import('./discovery-types.js').DiscoveryRecord | null }>;
  discoveryFeedback?: (input: { discoveryId?: string; kind: import('./discovery-types.js').DiscoveryFeedbackKind; note?: string; sourceKey?: string; scope?: import('./discovery-types.js').DiscoveryFeedbackScope }, context?: ToolExecutionContext) => Promise<{ ok: boolean; feedback: import('./discovery-types.js').DiscoveryFeedbackRecord }>;
  missionCreate?: (input: import('./mission-types.js').CreateMissionInput, context?: ToolExecutionContext) => Promise<import('./mission-types.js').MissionDetailRecord>;
  missionStatus?: (input: { missionId?: string; limit?: number }) => Promise<import('./mission-types.js').MissionDetailRecord | { missions: import('./mission-types.js').MissionRecord[]; tempRoles: import('./mission-types.js').TempRoleStatsRecord[] } | null>;
  missionCancel?: (input: { missionId: string; reason?: string }, context?: ToolExecutionContext) => Promise<{ ok: boolean; mission: import('./mission-types.js').MissionRecord | null }>;
  summonTempWorker?: (input: import('./mission-types.js').SummonTempWorkerInput, context?: ToolExecutionContext) => Promise<{ ok: boolean; taskId: string; parentTaskId: string; deliverableDir: string }>;
  createWorkstream?: (input: Pick<import('./workstream-types.js').CreateWorkstreamInput,
    'title' | 'slug' | 'goal' | 'nextStep' | 'platforms' | 'cadence' | 'wakeAt' | 'autonomy'>, context?: ToolExecutionContext) => Promise<unknown>;
  promoteTempRole?: (input: import('./mission-types.js').PromoteTempRoleInput, context?: ToolExecutionContext) => Promise<import('./mission-types.js').PromoteTempRoleResult>;
}

export interface CapabilityServerPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  getMcpServerConfig(lane?: 'chat' | 'task', scope?: { taskId?: string; attemptId?: string }): AcpMcpServerConfig;
  releaseTaskToken?(taskId: string, attemptId?: string): void;
}

export interface SkillLoaderPort {
  listSkills(): SkillSummary[];
  readSkill(id: string): SkillDocument | null;
}

export interface ExternalMcpPort {
  getServersForLane(lane: 'chat' | 'task', tags?: string[], configs?: ExternalMcpConfig[]): AcpMcpServerConfig[];
  listConfigs(): ExternalMcpConfig[];
  isTrustedReadOnlyBrowser?(server: AcpMcpServerConfig): boolean;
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
  destination?(): string | undefined;
  recipientFingerprint?(): string | undefined;
  isVerifiedPersonalTarget?(): boolean;
  targets?(): Map<string, NotifierPort>;
  namedTargets?(): Map<string, NotifierPort>;
  notify(title: string, body: string, urgency?: 'normal' | 'urgent'): Promise<void | 'skipped' | 'uncertain' | 'failed'>;
}

export interface SignalWatcherPort {
  start(): void;
  reload(config: RadarConfig): void;
  stop(): void;
}

export interface BackupPort {
  exportWorkspaceArchive(): Promise<{ filename: string; buffer: Buffer }>;
}

export interface ChannelPort {
  start(): Promise<void>;
  stop(): Promise<void>;
}

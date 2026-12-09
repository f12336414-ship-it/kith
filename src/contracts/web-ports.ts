import type {
  ApprovalRecord,
  ArchiveResult,
  BrowserLaunchResult,
  CreateWorkstreamInput,
  EvolutionRunRecord,
  ExternalMcpConfig,
  LoginCompleteInput,
  LoginRequestInput,
  LoginRequestRecord,
  LoginResolveResult,
  ProactiveItem,
  ProactiveSignalInput,
  ProactiveStateRecord,
  ResourceLockRecord,
  SkillDocument,
  SkillSummary,
  UpdateWorkstreamInput,
  WorkstreamRecord,
} from './runtime-types.js';
import type {
  AcpPreset,
  AuthProfileInfo,
  AuthStatusInfo,
  AuthorizeInput,
  ConnectionTestResult,
  DetectedCliInfo,
  DoctorReport,
  ImQrLoginState,
  KithSettings,
  MaskedSecretInfo,
  MemoryHistoryEntry,
  OAuthSessionInfo,
  QqBotStatus,
  WeixinStatus,
} from './settings-types.js';
import type {
  ChatMessage,
  DispatchTaskInput,
  DispatchTaskResult,
  LessonRecord,
  MemorySearchHit,
  TaskRecord,
  UsageSummary,
} from './types.js';

export interface BrowserLauncherPort {
  readonly cdpUrl: string;
  isRunning(): Promise<boolean>;
  openUrl(url: string): Promise<BrowserLaunchResult>;
}

export interface WebChannelHandlers {
  getHistory(limit?: number): ChatMessage[];
  sendMessage(text: string): Promise<{ messageId: string }>;
  stopActive(): Promise<{ stopped: boolean }>;
  emergencyStopAll(): Promise<{ stoppedChat: boolean; cancelledTasks: number }>;
  listTasks(limit?: number): TaskRecord[];
  dispatchTask(input: DispatchTaskInput): Promise<DispatchTaskResult>;
  cancelTask(taskId: string): Promise<{ cancelled: boolean; task: TaskRecord | null }>;
  readArtifact(relPath: string): string | null;
  readArtifactBinary?(relPath: string): { contentType: string; data: Buffer } | null;
  listWorkstreams?(): WorkstreamRecord[];
  createWorkstream?(input: CreateWorkstreamInput): WorkstreamRecord;
  updateWorkstream?(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null;
  triggerWorkstream?(slug: string, note?: string): { accepted: boolean; reason?: string; task?: TaskRecord };
  ingestWorkstreamEvent?(slug: string, input: { eventId?: string; summary: string; payload?: unknown }): { accepted: boolean; deduplicated?: boolean; reason?: string; task?: TaskRecord };
  listApprovals(): ApprovalRecord[];
  resolveApproval(id: string, decision: 'approved' | 'denied', reason?: string): Promise<ApprovalRecord | null>;
  getCoreMemory(): string;
  saveCoreMemory(content: string, reason?: string): void;
  getInboxMemory(): string;
  listProjects(): string[];
  readProject(name: string): string;
  writeProject(name: string, content: string): void;
  searchMemory(query: string, limit?: number): Promise<{ memories: MemorySearchHit[]; lessons: LessonRecord[] }>;
  listLessons(scope?: string): LessonRecord[];
  deleteLesson(id: string): boolean;
  forgetTopic(topic: string): Promise<{ removedCount: number }>;
  listMemoryHistory(limit?: number): MemoryHistoryEntry[];
  getMemoryDiff(hash: string): string;
  revertMemoryCommit(hash: string): boolean;
  listSkills(): SkillSummary[];
  readSkill(id: string): SkillDocument | null;
  listProactive(): { items: ProactiveItem[]; topics: ProactiveStateRecord[] };
  ingestSignal(signal: ProactiveSignalInput): Promise<{ accepted: boolean; delivered: boolean; item?: ProactiveItem }>;
  ackProactive(topicKey: string, outcome: 'acked' | 'ignored'): void;
  listEvolutionRuns(): EvolutionRunRecord[];
  createL1Skill(name: string, description: string, scope: string, content: string): Promise<EvolutionRunRecord>;
  approveL3Run(runId: string): Promise<EvolutionRunRecord>;
  rejectL3Run(runId: string): Promise<EvolutionRunRecord>;
  getUsageSummary(): UsageSummary;
  runMaintenance(): { checkpointed: boolean; vacuumed: boolean; optimized: boolean };
  runArchive(retentionDays?: number): ArchiveResult;
  getSettings(): KithSettings;
  updateSettings(patch: Partial<KithSettings>): Promise<KithSettings>;
  detectClis(): DetectedCliInfo[];
  getAuthStatus(): AuthStatusInfo;
  authorizeAndTest(input: AuthorizeInput): Promise<{
    settings: KithSettings;
    authStatus: AuthStatusInfo;
    clis: DetectedCliInfo[];
    secrets: MaskedSecretInfo[];
    test: ConnectionTestResult;
  }>;
  listAuthProfiles(preset?: AcpPreset): AuthProfileInfo[];
  startOAuthFlow(input: { preset: AcpPreset; label?: string; profileId?: string; proxyUrl?: string }): Promise<OAuthSessionInfo>;
  getOAuthFlow(flowId: string): OAuthSessionInfo | null;
  submitOAuthCode(flowId: string, code: string): Promise<OAuthSessionInfo>;
  cancelOAuthFlow(flowId: string): { cancelled: boolean };
  selectAuthProfile(preset: AcpPreset, profileId: string): Promise<{
    settings: KithSettings;
    authStatus: AuthStatusInfo;
    profiles: AuthProfileInfo[];
  }>;
  deleteAuthProfile(preset: AcpPreset, profileId: string): { deleted: boolean; profiles: AuthProfileInfo[] };
  probeNetwork(proxyUrl?: string): Promise<{ ok: boolean; latencyMs: number; detail: string; actionHint?: string }>;
  testObservability(): Promise<ConnectionTestResult>;
  openObservabilityUrl?(requestHost?: string, targetPath?: string): Promise<{ location: string; setCookies: string[] }>;
  listLoginRequests?(): LoginRequestRecord[];
  createLoginRequest?(input: LoginRequestInput): Promise<LoginResolveResult>;
  relaunchLoginBrowser?(id: string): Promise<LoginRequestRecord | null>;
  completeLoginRequest?(id: string, input: LoginCompleteInput): Promise<LoginResolveResult | null>;
  cancelLoginRequest?(id: string): LoginRequestRecord | null;
  listMaskedSecrets(): MaskedSecretInfo[];
  setSecret(key: string, value: string): Promise<void>;
  removeSecret(key: string): Promise<void>;
  testEngineConnection(target?: 'chat' | 'task'): Promise<ConnectionTestResult>;
  getQqBotStatus?(): QqBotStatus;
  testQqBot?(): Promise<ConnectionTestResult>;
  handleQqWebhook?(
    rawBody: string,
    headers: { signature?: string; timestamp?: string }
  ): Promise<{ statusCode: number; body: unknown }>;
  startQqQrBind?(): Promise<ImQrLoginState>;
  getQqQrBind?(): ImQrLoginState;
  cancelQqQrBind?(): { cancelled: boolean };
  disconnectQqBot?(): Promise<{ disconnected: boolean }>;
  getWeixinStatus?(): WeixinStatus;
  startWeixinQr?(): Promise<ImQrLoginState>;
  getWeixinQr?(): ImQrLoginState;
  submitWeixinVerifyCode?(code: string): ImQrLoginState;
  cancelWeixinQr?(): { cancelled: boolean };
  disconnectWeixin?(): Promise<{ disconnected: boolean }>;
  listExternalMcps(): ExternalMcpConfig[];
  saveExternalMcps(servers: ExternalMcpConfig[]): void;
  runDoctor(): Promise<DoctorReport>;
  exportBackup(): Promise<{ filename: string; buffer: Buffer }>;
  getStatus(): { engine: string; activeSessionId: string | null; busy: boolean; activeLocks: ResourceLockRecord[] };
}

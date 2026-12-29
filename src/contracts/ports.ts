import type { ModelConnection, ModelPin } from './model-types.js';
import type { AcpMcpServerConfig, ChatAttachmentInput, EffortTier, PermissionDecision, PermissionRequest } from './types.js';
import type { ExternalMcpConfig } from './runtime-types.js';
import type { ConnectionTestResult, DetectedCliInfo, KithSettings, MaskedSecretInfo } from './settings-types.js';

export type { BrowserLauncherPort } from './web-ports.js';
export type { InternalToolSpec, OAuthPort, ToolParamField } from './runtime-ports.js';

export interface AgentSessionOptions {
  scopeId?: string;
  pin?: ModelPin;
  signal?: AbortSignal;
  lane?: 'chat' | 'task';
  taskId?: string;
  cwd: string;
  mcpServers: AcpMcpServerConfig[];
  extraEnv?: Readonly<Record<string, string>>;
  isExecutionActive?: () => boolean;
  onPermission: (req: PermissionRequest, signal?: AbortSignal) => Promise<PermissionDecision>;
}

export interface AgentPromptCallbacks {
  onTextDelta?: (delta: string) => void;
  onThoughtDelta?: (delta: string) => void;
  onToolUpdate?: (
    toolCallId: string,
    title: string,
    status: string,
    origin?: 'open' | 'update',
    toolName?: string
  ) => void;
  onForeignSessionUpdate?: () => void;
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

export interface AgentSessionHandle {
  readonly engine?: string;
  readonly pin?: ModelPin;
  readonly metadata?: { models: string[]; httpMcp: boolean; currentModel?: string };
  readonly sessionId: string;
  setEffort?(tier: EffortTier): Promise<string | undefined>;
  prompt(
    text: string,
    callbacks?: AgentPromptCallbacks,
    attachments?: readonly ChatAttachmentInput[],
    promptOpts?: { historyText?: string }
  ): Promise<AgentPromptResult>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export type ModelEngineFactory = (
  target: ModelConnection,
  model: string,
  proxy?: string,
  testKey?: string
) => AgentEnginePort;

export interface AgentEnginePort {
  sessionKey?(scopeId: string): string;
  readonly name: string;
  createSession(options: AgentSessionOptions): Promise<AgentSessionHandle>;
  testConnection?(): Promise<ConnectionTestResult>;
  dispose(): Promise<void>;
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

export interface ChannelPort {
  start(): Promise<void>;
  stop(): Promise<void>;
}

import type { EmailAccountConfig, EmailProviderId } from './email-types.js';
export type { EmailAccountConfig, EmailProviderId };

export type EngineMode = 'acp' | 'model-provider';
export type AcpPreset = 'agy' | 'gemini' | 'codex' | 'claude' | 'opencode' | 'custom';
export type ModelProviderKind = 'google' | 'openai' | 'anthropic' | 'openai-compatible';

export interface AcpSettings {
  preset: AcpPreset;
  model?: string;
  customCommand?: string;
  customArgs?: string[];
  authMethod?: string;
  profileId?: string;
}

export interface ModelProviderSettings {
  provider: ModelProviderKind;
  model: string;
  baseUrl?: string;
  apiKeySecretName: string;
  temperature?: number;
}

export interface SandboxSettings {
  enabled: boolean;
  distro: string;
  image: string;
  defaultTimeoutMs: number;
  cpus: string;
  memory: string;
  pidsLimit: number;
}

export interface NetworkSettings {
  proxyUrl: string;
}

export interface RadarDirWatch {
  id: string;
  path: string;
  topicKey: string;
  kind?: string;
  enabled: boolean;
}

export interface RadarFeedWatch {
  id: string;
  url: string;
  topicKey: string;
  enabled: boolean;
}

export interface RadarConfig {
  pollIntervalMs: number;
  watchDirs: RadarDirWatch[];
  feeds: RadarFeedWatch[];
}

export type QqBotMode = 'websocket' | 'webhook';

export interface QqBotConfig {
  enabled: boolean;
  mode: QqBotMode;
  appId: string;
  appSecretName: string;
  sandbox: boolean;
  allowedOpenIds: string[];
  allowGroupAt: boolean;
  notifyEnabled: boolean;
}

export interface QqBotStatus {
  enabled: boolean;
  configured: boolean;
  mode: QqBotMode;
  sandbox: boolean;
  connected: boolean;
  pairedCount?: number;
  webhookPath: string;
  lastError?: string;
  lastEventAt?: string;
  lastBlockedOpenId?: string;
  lastBlockedAt?: string;
}

export interface WeixinConfig {
  enabled: boolean;
  baseUrl: string;
  botId: string;
  tokenSecretName: string;
  allowedUserIds: string[];
  notifyEnabled: boolean;
}

export interface WeixinStatus {
  enabled: boolean;
  configured: boolean;
  connected: boolean;
  botId: string;
  allowedCount: number;
  lastError?: string;
  lastEventAt?: string;
}

export type ImQrLoginStatus =
  | 'idle'
  | 'pending'
  | 'scanned'
  | 'need_verifycode'
  | 'confirmed'
  | 'expired'
  | 'error';

export interface ImQrLoginState {
  provider: 'qqbot' | 'weixin';
  sessionId: string;
  status: ImQrLoginStatus;
  qrDataUrl?: string;
  connectUrl?: string;
  message: string;
  botId?: string;
  verifyPrompt?: string;
}

export interface ImConfig {
  feishuEnabled: boolean;
  feishuWebhookSecretName: string;
  telegramEnabled: boolean;
  telegramBotTokenSecretName: string;
  telegramChatId: string;
  qqBot?: QqBotConfig;
  weixin?: WeixinConfig;
}

export interface ObservabilitySettings {
  langfuseEnabled: boolean;
  langfuseBaseUrl: string;
  langfusePublicKeySecretName: string;
  langfuseSecretKeySecretName: string;
}

export type SiteAuthMode = 'browser' | 'token';
export type PersonaTonePreset = 'default' | 'patrick' | 'worker' | 'concise' | 'warm' | 'custom';

export interface PersonaSettings {
  assistantName: string;
  userName: string;
  tonePreset: PersonaTonePreset;
  stylePrompt: string;
}

export interface SiteBinding {
  id: string;
  name: string;
  url: string;
  authMode: SiteAuthMode;
  secretPrefix: string;
  lastVerifiedAt?: string;
  note?: string;
}

export interface KithSettings {
  chatEngine: EngineMode;
  taskEngine: EngineMode;
  acp: AcpSettings;
  modelProvider: ModelProviderSettings;
  sandbox: SandboxSettings;
  network: NetworkSettings;
  radar: RadarConfig;
  im: ImConfig;
  observability: ObservabilitySettings;
  sites?: SiteBinding[];
  emails?: EmailAccountConfig[];
  persona?: PersonaSettings;
}

export interface LocalCliAuthInfo {
  loggedIn: boolean;
  account?: string;
  loginCmd: string;
}

export interface AuthStatusInfo {
  authorized: boolean;
  mode: EngineMode;
  method: string;
  summary: string;
  account?: string;
  localCliAuth: Record<string, LocalCliAuthInfo>;
  actionHint?: string;
}

export interface AuthorizeInput {
  chatEngine?: EngineMode;
  taskEngine?: EngineMode;
  acp?: Partial<AcpSettings>;
  modelProvider?: Partial<ModelProviderSettings>;
  network?: Partial<NetworkSettings>;
  observability?: Partial<ObservabilitySettings>;
  apiKey?: { key: string; value: string };
}

export interface AuthProfileInfo {
  id: string;
  preset: AcpPreset;
  label: string;
  account?: string;
  loggedIn: boolean;
  isSystem: boolean;
  active: boolean;
  updatedAt?: string;
}

export interface OAuthSessionInfo {
  flowId: string;
  preset: AcpPreset;
  profileId: string;
  label: string;
  status: 'starting' | 'waiting_code' | 'exchanging' | 'succeeded' | 'failed' | 'cancelled';
  authUrl?: string;
  detail?: string;
  account?: string;
}

export interface MaskedSecretInfo {
  key: string;
  configured: boolean;
  masked: string;
}

export interface DetectedCliInfo {
  name: string;
  available: boolean;
  path?: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  engine: string;
  latencyMs: number;
  detail: string;
  actionHint?: string;
}

export interface DoctorCheckItem {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  actionHint?: string;
}

export interface DoctorReport {
  checkedAt: string;
  overallOk: boolean;
  checks: DoctorCheckItem[];
  dbStats: {
    dbSizeBytes: number;
    messageCount: number;
    taskCount: number;
    lessonCount: number;
  };
}

export interface MemoryHistoryEntry {
  hash: string;
  date: string;
  message: string;
}

export interface InstalledCliToolInfo {
  name: string;
  path: string;
  source: 'user-bin' | 'system';
  version?: string;
  detail?: string;
  category: string;
}

export interface InstalledToolsSnapshot {
  scannedAt: string;
  cliTools: InstalledCliToolInfo[];
  workspaceTools: Array<{ name: string; path: string; kind: 'dir' | 'file' }>;
  skills: Array<{ id: string; name: string; scope?: string; description?: string }>;
}

export type AcpPreset = 'agy' | 'gemini' | 'codex' | 'claude' | 'opencode' | 'custom';
export type ModelProviderKind = 'google' | 'openai' | 'anthropic' | 'openai-compatible';

export interface AcpSettings {
  preset: AcpPreset;
  model?: string;
  customCommand?: string;
  customArgs?: string[];
  authMethod?: string;
  apiKeyEnv?: string;
  profileId?: string;
}

export interface ModelProviderSettings {
  provider: ModelProviderKind;
  model: string;
  baseUrl?: string;
  apiKeySecretName?: string;
  temperature?: number;
}

export interface ModelChoice {
  connectionId: string;
  model: string;
}

export interface ModelPin extends ModelChoice {
  name: string;
  version: number;
  source: 'default' | 'workstream' | 'once' | 'worker';
  requiresBrowser?: boolean;
  builtInOnly?: boolean;
  browserProfile?: string;
}

export interface ModelAssignment {
  chat?: ModelChoice;
  task?: ModelChoice;
  chatFallbacks?: ModelChoice[];
  taskFallbacks?: ModelChoice[];
}

export type ModelConnection = {
  id: string;
  name: string;
  version: number;
  maxTasks: number;
  models: string[];
  verifiedAt: string;
  httpMcp: boolean;
  secretName?: string;
} & (
  | { kind: 'acp'; acp: Omit<AcpSettings, 'model'> }
  | { kind: 'api'; provider: ModelProviderKind; baseUrl?: string; temperature?: number }
);

export interface ModelCatalog {
  revision: number;
  connections: ModelConnection[];
  defaults: ModelAssignment;
  workstreams: Record<string, ModelAssignment>;
}

export function isLocalModelUrl(baseUrl?: string): boolean {
  return !!baseUrl && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname);
}

export interface QuotaBucketInfo {
  id: string;
  label: string;
  window: '5h' | 'weekly' | 'other';
  remainingPct: number;
  resetAt?: string;
}

export interface QuotaGroupInfo {
  name: string;
  buckets: QuotaBucketInfo[];
}

export interface ApiBalanceInfo {
  source: 'upstream' | 'local';
  currency: string;
  remaining?: number;
  limit?: number;
  used?: number;
  todayUsd?: number;
  note?: string;
}

export interface ConnectionUsageStats {
  calls: number;
  todayCalls: number;
  inputTokens: number;
  outputTokens: number;
  todayCostUsd: number;
  totalCostUsd: number;
}

export interface ConnectionQuotaSnapshot {
  connectionId: string;
  kind: 'acp' | 'api';
  status: 'ok' | 'unsupported' | 'error';
  fetchedAt: string;
  detail?: string;
  groups?: QuotaGroupInfo[];
  balance?: ApiBalanceInfo;
  localUsage?: ConnectionUsageStats;
  cooldownUntil?: string;
}

/** Goal may retain old connection metadata without sending credentials to an unsafe historical URL. */
export function safeGoalApiEndpoint(c:Pick<ModelProviderSettings,'provider'|'baseUrl'>):boolean{
  if(!['google','openai','anthropic','openai-compatible'].includes(c.provider))return false;
  if(c.baseUrl===undefined||c.baseUrl==='')return c.provider!=='openai-compatible';
  if(typeof c.baseUrl!=='string'||c.baseUrl.length>2048)return false;
  try{
    const url=new URL(c.baseUrl);
    return !url.username&&!url.password&&!url.search&&!url.hash&&(url.protocol==='https:'||url.protocol==='http:'&&isLocalModelUrl(c.baseUrl));
  }catch{return false;}
}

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
  source: 'default' | 'workstream' | 'once';
  requiresBrowser?: boolean;
  builtInOnly?: boolean;
  browserProfile?: string;
}

export interface ModelAssignment {
  chat?: ModelChoice;
  task?: ModelChoice;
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

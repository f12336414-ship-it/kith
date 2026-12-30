import { getCliProvider } from '../contracts/cli-providers.js';
import type {
  AuthInspectorPort,
  OAuthPort,
  SecretsPort,
  SettingsPort,
} from '../contracts/ports.js';
import type { AcpPreset } from '../contracts/model-types.js';

const KNOWN_SECRET_KEYS = [
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_API_KEY',
  'FEISHU_WEBHOOK_URL',
  'TELEGRAM_BOT_TOKEN',
  'LANGFUSE_PUBLIC_KEY',
  'LANGFUSE_SECRET_KEY',
  'LANGFUSE_UI_EMAIL',
  'LANGFUSE_UI_PASSWORD',
];

export interface AuthServiceDeps {
  settings: SettingsPort;
  secrets: SecretsPort;
  oauth: OAuthPort;
  inspector: AuthInspectorPort;
  onSecretChanged?: (key: string) => void;
}

export class AuthService {
  constructor(private readonly deps: AuthServiceDeps) {}

  private secretKeysFor(cur = this.deps.settings.get()): string[] {
    const emailKeys = (cur.emails ?? []).map((e) => e.secretKey).filter(Boolean);
    return [...KNOWN_SECRET_KEYS, ...emailKeys];
  }

  getAuthStatus() {
    const cur = this.deps.settings.get();
    const connection = cur.models.connections.find(c => c.id === cur.models.defaults.chat?.connectionId);
    const home = connection?.kind === 'acp' ? this.deps.oauth.resolveProfileHome(connection.acp.preset, connection.acp.profileId) : undefined;
    return this.deps.inspector.inspectAuthStatus(cur, home);
  }

  listAuthProfiles(preset: AcpPreset) {
    if (!getCliProvider(preset)) throw new Error('未知客户端');
    return this.deps.oauth.listProfiles(preset);
  }

  async deleteAuthProfile(preset: AcpPreset, profileId: string) {
    const used = this.deps.settings.get().models.connections.some(c =>
      c.kind === 'acp' && c.acp.preset === preset && c.acp.profileId === profileId);
    if (used || !getCliProvider(preset)) throw new Error('请先解除该档案的模型连接');
    const deleted = this.deps.oauth.deleteProfile(preset, profileId);
    return { deleted, profiles: this.listAuthProfiles(preset) };
  }

  probeNetwork(proxyUrl?: string) {
    return this.deps.inspector.probeUpstreamNetwork(proxyUrl ?? this.deps.settings.get().network.proxyUrl);
  }

  listMaskedSecrets() {
    return this.deps.secrets.listMasked(this.secretKeysFor());
  }

  async setSecret(key: string, value: string): Promise<void> {
    this.deps.secrets.set(key, value);
    this.deps.onSecretChanged?.(key);
  }

  async removeSecret(key: string): Promise<void> {
    this.deps.secrets.remove(key);
    this.deps.onSecretChanged?.(key);
  }

  startOAuthFlow(input: { preset: AcpPreset; label?: string; proxyUrl?: string }) {
    return this.deps.oauth.startFlow(input);
  }

  getOAuthFlow(flowId: string) {
    return this.deps.oauth.getFlow(flowId);
  }

  submitOAuthCode(flowId: string, code: string) {
    return this.deps.oauth.submitCode(flowId, code);
  }

  cancelOAuthFlow(flowId: string) {
    return this.deps.oauth.cancelFlow(flowId);
  }
}

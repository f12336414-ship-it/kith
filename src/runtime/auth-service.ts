import { getCliProvider } from '../contracts/cli-providers.js';
import type {
  AuthInspectorPort,
  OAuthPort,
  SecretsPort,
  SettingsPort,
} from '../contracts/ports.js';
import type {
  AcpPreset,
  AuthorizeInput,
  ConnectionTestResult,
} from '../contracts/settings-types.js';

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
  onSessionReset: (reason: string) => Promise<void>;
  onWarmUp: () => void;
  testChatConnection: () => Promise<ConnectionTestResult>;
  onSecretChanged?: (key: string) => void;
}

export class AuthService {
  constructor(private readonly deps: AuthServiceDeps) {}

  private secretKeysFor(cur = this.deps.settings.get()): string[] {
    const emailKeys = (cur.emails ?? []).map((e) => e.secretKey).filter(Boolean);
    return [...KNOWN_SECRET_KEYS, cur.modelProvider.apiKeySecretName, ...emailKeys];
  }

  getAuthStatus() {
    const cur = this.deps.settings.get();
    const home = this.deps.oauth.resolveProfileHome(cur.acp.preset, cur.acp.profileId);
    return this.deps.inspector.inspectAuthStatus(cur, home);
  }

  async authorizeAndTest(input: AuthorizeInput) {
    if (input.apiKey?.key?.trim() && input.apiKey?.value?.trim()) {
      this.deps.secrets.set(input.apiKey.key.trim(), input.apiKey.value.trim());
    }
    const cur = this.deps.settings.get();
    const updated = this.deps.settings.update({
      chatEngine: input.chatEngine ?? cur.chatEngine,
      taskEngine: input.taskEngine ?? cur.taskEngine,
      acp: input.acp ? { ...cur.acp, ...input.acp } : cur.acp,
      modelProvider: input.modelProvider ? { ...cur.modelProvider, ...input.modelProvider } : cur.modelProvider,
      network: input.network ? { ...cur.network, ...input.network } : cur.network,
      observability: input.observability ? { ...cur.observability, ...input.observability } : cur.observability,
    });
    await this.deps.onSessionReset('authorized');
    const test = await this.deps.testChatConnection();
    if (test.ok) this.deps.onWarmUp();
    const home = this.deps.oauth.resolveProfileHome(updated.acp.preset, updated.acp.profileId);
    return {
      settings: updated,
      authStatus: this.deps.inspector.inspectAuthStatus(updated, home),
      clis: this.deps.settings.detectAcpClis(),
      secrets: this.deps.secrets.listMasked(this.secretKeysFor(updated)),
      test,
    };
  }

  listAuthProfiles(preset?: AcpPreset) {
    const cur = this.deps.settings.get();
    const target = preset ?? cur.acp.preset;
    const activeId = cur.acp.preset === target ? cur.acp.profileId : 'default';
    return this.deps.oauth.listProfiles(target, activeId);
  }

  async selectAuthProfile(preset: AcpPreset, profileId: string) {
    const cur = this.deps.settings.get();
    const authMethod = getCliProvider(preset)?.oauthAuthMethod ?? '';
    const updated = this.deps.settings.update({
      chatEngine: 'acp',
      acp: { ...cur.acp, preset, profileId, authMethod },
    });
    await this.deps.onSessionReset('profile switched');
    this.deps.onWarmUp();
    const home = this.deps.oauth.resolveProfileHome(preset, profileId);
    return {
      settings: updated,
      authStatus: this.deps.inspector.inspectAuthStatus(updated, home),
      profiles: this.deps.oauth.listProfiles(preset, profileId),
    };
  }

  async deleteAuthProfile(preset: AcpPreset, profileId: string) {
    const cur = this.deps.settings.get();
    const wasActive = cur.acp.preset === preset && cur.acp.profileId === profileId;
    const deleted = this.deps.oauth.deleteProfile(preset, profileId);
    if (deleted && wasActive) {
      await this.deps.onSessionReset('active profile deleted');
    }
    const activeId = this.deps.settings.get().acp.preset === preset ? this.deps.settings.get().acp.profileId : 'default';
    return { deleted, profiles: this.deps.oauth.listProfiles(preset, activeId) };
  }

  probeNetwork(proxyUrl?: string) {
    return this.deps.inspector.probeUpstreamNetwork(proxyUrl ?? this.deps.settings.get().network.proxyUrl);
  }

  listMaskedSecrets() {
    return this.deps.secrets.listMasked(this.secretKeysFor());
  }

  async setSecret(key: string, value: string): Promise<void> {
    this.deps.secrets.set(key, value);
    await this.deps.onSessionReset('secret updated');
    this.deps.onSecretChanged?.(key);
  }

  async removeSecret(key: string): Promise<void> {
    this.deps.secrets.remove(key);
    await this.deps.onSessionReset('secret removed');
    this.deps.onSecretChanged?.(key);
  }

  startOAuthFlow(input: { preset: AcpPreset; label?: string; profileId?: string; proxyUrl?: string }) {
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

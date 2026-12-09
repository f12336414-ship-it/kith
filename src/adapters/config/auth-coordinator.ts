import type { SecretsPort, SettingsPort } from '../../contracts/ports.js';
import type { AcpPreset, AuthorizeInput, ConnectionTestResult } from '../../contracts/settings-types.js';
import { inspectAuthStatus, probeUpstreamNetwork } from './auth-inspector.js';
import { OAuthManager } from './oauth-manager.js';

export const KNOWN_SECRET_KEYS = [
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
  'QQBOT_APP_SECRET',
  'WEIXIN_BOT_TOKEN',
];

export interface AuthCoordinatorDeps {
  settings: SettingsPort;
  secrets: SecretsPort;
  oauthManager: OAuthManager;
  onSessionReset: (reason: string, warmUp?: boolean) => Promise<void>;
  testChatConnection: () => Promise<ConnectionTestResult>;
}

export class AuthCoordinator {
  constructor(private readonly deps: AuthCoordinatorDeps) {}

  private secretKeysFor(cur = this.deps.settings.get()): string[] {
    return [...KNOWN_SECRET_KEYS, cur.modelProvider.apiKeySecretName];
  }

  getAuthStatus() {
    const cur = this.deps.settings.get();
    const home = this.deps.oauthManager.resolveProfileHome(cur.acp.preset, cur.acp.profileId);
    return inspectAuthStatus(cur, this.deps.secrets, undefined, home);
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
    await this.deps.onSessionReset('authorized', false);
    const test = await this.deps.testChatConnection();
    if (test.ok) await this.deps.onSessionReset('authorized-warm', true);
    const home = this.deps.oauthManager.resolveProfileHome(updated.acp.preset, updated.acp.profileId);
    return {
      settings: updated,
      authStatus: inspectAuthStatus(updated, this.deps.secrets, undefined, home),
      clis: this.deps.settings.detectAcpClis(),
      secrets: this.deps.secrets.listMasked(this.secretKeysFor(updated)),
      test,
    };
  }

  listAuthProfiles(preset?: AcpPreset) {
    const cur = this.deps.settings.get();
    const target = preset ?? cur.acp.preset;
    const activeId = cur.acp.preset === target ? cur.acp.profileId : 'default';
    return this.deps.oauthManager.listProfiles(target, activeId);
  }

  async selectAuthProfile(preset: AcpPreset, profileId: string) {
    const cur = this.deps.settings.get();
    const updated = this.deps.settings.update({
      chatEngine: 'acp',
      acp: { ...cur.acp, preset, profileId, authMethod: preset === 'gemini' ? 'oauth-personal' : '' },
    });
    await this.deps.onSessionReset('profile switched', true);
    const home = this.deps.oauthManager.resolveProfileHome(preset, profileId);
    return {
      settings: updated,
      authStatus: inspectAuthStatus(updated, this.deps.secrets, undefined, home),
      profiles: this.deps.oauthManager.listProfiles(preset, profileId),
    };
  }

  deleteAuthProfile(preset: AcpPreset, profileId: string) {
    const deleted = this.deps.oauthManager.deleteProfile(preset, profileId);
    const cur = this.deps.settings.get();
    const activeId = cur.acp.preset === preset ? cur.acp.profileId : 'default';
    return { deleted, profiles: this.deps.oauthManager.listProfiles(preset, activeId) };
  }

  probeNetwork(proxyUrl?: string) {
    return probeUpstreamNetwork(proxyUrl ?? this.deps.settings.get().network.proxyUrl);
  }

  listMaskedSecrets() {
    return this.deps.secrets.listMasked(this.secretKeysFor());
  }

  async setSecret(key: string, value: string): Promise<void> {
    this.deps.secrets.set(key, value);
    await this.deps.onSessionReset('secret updated', false);
  }

  async removeSecret(key: string): Promise<void> {
    this.deps.secrets.remove(key);
    await this.deps.onSessionReset('secret removed', false);
  }

  getWebHandlers() {
    return {
      detectClis: () => this.deps.settings.detectAcpClis(),
      getAuthStatus: () => this.getAuthStatus(),
      authorizeAndTest: (input: Parameters<AuthCoordinator['authorizeAndTest']>[0]) => this.authorizeAndTest(input),
      listAuthProfiles: (preset?: AcpPreset) => this.listAuthProfiles(preset),
      startOAuthFlow: (input: Parameters<OAuthManager['startFlow']>[0]) => this.deps.oauthManager.startFlow(input),
      getOAuthFlow: (flowId: string) => this.deps.oauthManager.getFlow(flowId),
      submitOAuthCode: (flowId: string, code: string) => this.deps.oauthManager.submitCode(flowId, code),
      cancelOAuthFlow: (flowId: string) => this.deps.oauthManager.cancelFlow(flowId),
      selectAuthProfile: (preset: AcpPreset, profileId: string) => this.selectAuthProfile(preset, profileId),
      deleteAuthProfile: (preset: AcpPreset, profileId: string) => this.deleteAuthProfile(preset, profileId),
      probeNetwork: (proxyUrl?: string) => this.probeNetwork(proxyUrl),
      listMaskedSecrets: () => this.listMaskedSecrets(),
      setSecret: (k: string, v: string) => this.setSecret(k, v),
      removeSecret: (k: string) => this.removeSecret(k),
    };
  }
}

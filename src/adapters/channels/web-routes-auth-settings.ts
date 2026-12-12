import { isDeepStrictEqual } from 'node:util';
import type { ExternalMcpPort, LocalToolsPort, SettingsPort } from '../../contracts/ports.js';
import type { SiteBrowserVerifyReport } from '../../contracts/web-ports.js';
import type { ExternalMcpConfig } from '../../contracts/runtime-types.js';
import type {
  AcpPreset,
  AuthProfileInfo,
  AuthStatusInfo,
  AuthorizeInput,
  ConnectionTestResult,
  DetectedCliInfo,
  KithSettings,
  MaskedSecretInfo,
  OAuthSessionInfo,
} from '../../contracts/settings-types.js';
import { SandboxConfigError } from '../../contracts/sandbox-settings.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface AuthRouteService {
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
  deleteAuthProfile(preset: AcpPreset, profileId: string): Promise<{ deleted: boolean; profiles: AuthProfileInfo[] }>;
  probeNetwork(proxyUrl?: string): Promise<{ ok: boolean; latencyMs: number; detail: string; actionHint?: string }>;
  listMaskedSecrets(): MaskedSecretInfo[];
  setSecret(key: string, value: string): Promise<void>;
  removeSecret(key: string): Promise<void>;
}

export interface AuthSettingsRoutesDeps {
  settings: SettingsPort;
  updateSettings(patch: Partial<KithSettings>): Promise<KithSettings>;
  auth: AuthRouteService;
  testEngineConnection(target?: 'chat' | 'task'): Promise<ConnectionTestResult>;
  externalMcps: ExternalMcpPort;
  localTools?: LocalToolsPort;
  onMcpsSaved?: () => void;
  verifyBrowserSites?: (ensureBrowser?: boolean) => Promise<SiteBrowserVerifyReport>;
}

function validateAcpPatch(acp: unknown): void {
  if (!acp || typeof acp !== 'object' || Array.isArray(acp)) return;
  const obj = acp as Record<string, unknown>;
  if (typeof obj.customCommand === 'string' && /[\0\r\n]/.test(obj.customCommand)) {
    throw new HttpError(400, 'Invalid customCommand.');
  }
}

export function createAuthSettingsRoutes(deps: AuthSettingsRoutesDeps): WebRouteModule {
  return {
    name: 'auth-settings',
    async handle({ method, url, readJson, sendJson }) {
      const p = url.pathname;
      if (method === 'GET' && p === '/api/settings') {
        const s = deps.settings.get();
        sendJson(200, {
          settings: s,
          clis: deps.settings.detectAcpClis(),
          authStatus: deps.auth.getAuthStatus(),
          profiles: deps.auth.listAuthProfiles(s.acp.preset),
        });
        return true;
      }
      if (method === 'PUT' && p === '/api/settings') {
        const { emails, ...body } = await readJson();
        if (emails !== undefined && !isDeepStrictEqual(emails, deps.settings.get().emails ?? [])) {
          throw new HttpError(400, '请通过邮箱管理接口变更账号。');
        }
        validateAcpPatch(body.acp);
        try {
          sendJson(200, { settings: await deps.updateSettings(body as Partial<KithSettings>) });
        } catch (error) {
          if (error instanceof SandboxConfigError) throw new HttpError(400, error.message);
          throw error;
        }
        return true;
      }
      if (method === 'POST' && p === '/api/auth/authorize') {
        const body = await readJson();
        validateAcpPatch(body.acp);
        sendJson(200, await deps.auth.authorizeAndTest(body as AuthorizeInput));
        return true;
      }
      if (method === 'GET' && p === '/api/auth/profiles') {
        const preset = (url.searchParams.get('preset') || deps.settings.get().acp.preset) as AcpPreset;
        sendJson(200, { profiles: deps.auth.listAuthProfiles(preset) });
        return true;
      }
      if (method === 'POST' && p === '/api/auth/profiles/select') {
        const body = await readJson();
        const preset = String(body.preset ?? deps.settings.get().acp.preset) as AcpPreset;
        const profileId = String(body.profileId ?? 'default');
        sendJson(200, await deps.auth.selectAuthProfile(preset, profileId));
        return true;
      }
      if (method === 'DELETE' && /^\/api\/auth\/profiles\/[^/]+\/[^/]+$/.test(p)) {
        const parts = p.split('/');
        sendJson(200, await deps.auth.deleteAuthProfile(decodePathParam(parts[4]) as AcpPreset, decodePathParam(parts[5])));
        return true;
      }
      if (method === 'POST' && p === '/api/auth/oauth/start') {
        const body = await readJson();
        const preset = String(body.preset ?? 'gemini') as AcpPreset;
        const flow = await deps.auth.startOAuthFlow({
          preset,
          label: typeof body.label === 'string' ? body.label : undefined,
          profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
          proxyUrl: typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined,
        });
        sendJson(200, { flow });
        return true;
      }
      if (method === 'GET' && /^\/api\/auth\/oauth\/[^/]+$/.test(p)) {
        const flow = deps.auth.getOAuthFlow(decodePathParam(p.split('/')[4]));
        if (!flow) sendJson(404, { error: 'OAuth flow not found' });
        else sendJson(200, { flow });
        return true;
      }
      if (method === 'POST' && /^\/api\/auth\/oauth\/[^/]+\/code$/.test(p)) {
        const body = await readJson();
        const flow = await deps.auth.submitOAuthCode(decodePathParam(p.split('/')[4]), String(body.code ?? ''));
        sendJson(200, { flow });
        return true;
      }
      if (method === 'POST' && /^\/api\/auth\/oauth\/[^/]+\/cancel$/.test(p)) {
        sendJson(200, deps.auth.cancelOAuthFlow(decodePathParam(p.split('/')[4])));
        return true;
      }
      if (method === 'POST' && p === '/api/network/probe') {
        const body = await readJson();
        const proxyUrl = typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined;
        sendJson(200, await deps.auth.probeNetwork(proxyUrl));
        return true;
      }
      if (method === 'GET' && p === '/api/secrets') {
        sendJson(200, { secrets: deps.auth.listMaskedSecrets() });
        return true;
      }
      if (method === 'PUT' && p === '/api/secrets') {
        const body = await readJson();
        await deps.auth.setSecret(String(body.key ?? ''), String(body.value ?? ''));
        sendJson(200, { ok: true, secrets: deps.auth.listMaskedSecrets() });
        return true;
      }
      if (method === 'DELETE' && /^\/api\/secrets\/[^/]+$/.test(p)) {
        await deps.auth.removeSecret(decodePathParam(p.split('/')[3]));
        sendJson(200, { ok: true, secrets: deps.auth.listMaskedSecrets() });
        return true;
      }
      if (method === 'POST' && p === '/api/engine/test') {
        const body = await readJson();
        const target = body.target === 'task' ? 'task' : 'chat';
        sendJson(200, await deps.testEngineConnection(target));
        return true;
      }
      if (method === 'GET' && p === '/api/mcps') {
        sendJson(200, { servers: deps.externalMcps.listConfigs() });
        return true;
      }
      if (method === 'GET' && p === '/api/tools') {
        const refresh = url.searchParams.get('refresh') === '1';
        sendJson(200, deps.localTools
          ? await deps.localTools.inspect(refresh)
          : { scannedAt: new Date().toISOString(), cliTools: [], workspaceTools: [], skills: [] });
        return true;
      }
      if (method === 'PUT' && p === '/api/mcps') {
        const body = await readJson();
        const servers = Array.isArray(body.servers) ? (body.servers as ExternalMcpConfig[]) : [];
        deps.externalMcps.saveConfigs(servers);
        deps.onMcpsSaved?.();
        sendJson(200, { ok: true, servers: deps.externalMcps.listConfigs() });
        return true;
      }
      if (method === 'POST' && p === '/api/sites/verify-browser') {
        if (!deps.verifyBrowserSites) {
          sendJson(501, { error: 'Browser site verification unavailable' });
          return true;
        }
        const body = await readJson();
        const ensureBrowser = body.ensureBrowser !== false;
        const report = await deps.verifyBrowserSites(ensureBrowser);
        sendJson(200, { ...report, settings: deps.settings.get() });
        return true;
      }
      return false;
    },
  };
}

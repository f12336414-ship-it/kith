import {configuredProxyUrl} from '../../contracts/configured-proxy.js';
import { assertMcpNamespaces, McpNamespaceError } from '../../contracts/mcp-names.js';
import { ApprovalConfigError } from '../../contracts/permissions.js';
import type { AcpPreset } from '../../contracts/model-types.js';
import { isDeepStrictEqual } from 'node:util';
import type { ExternalMcpPort, LocalToolsPort, SettingsPort } from '../../contracts/ports.js';
import type { SiteBrowserVerifyReport } from '../../contracts/web-ports.js';
import type { ExternalMcpConfig } from '../../contracts/runtime-types.js';
import type {
  AuthProfileInfo,
  AuthStatusInfo,
  KithSettings,
  MaskedSecretInfo,
  OAuthSessionInfo,
} from '../../contracts/settings-types.js';
import { SandboxConfigError } from '../../contracts/sandbox-settings.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface AuthRouteService {
  getAuthStatus(): AuthStatusInfo;
  listAuthProfiles(preset: AcpPreset): AuthProfileInfo[];
  startOAuthFlow(input: { preset: AcpPreset; label?: string; proxyUrl?: string }): Promise<OAuthSessionInfo>;
  getOAuthFlow(flowId: string): OAuthSessionInfo | null;
  submitOAuthCode(flowId: string, code: string): Promise<OAuthSessionInfo>;
  cancelOAuthFlow(flowId: string): { cancelled: boolean };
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
  externalMcps: ExternalMcpPort;
  localTools?: LocalToolsPort;
  onMcpsSaved?: () => void;
  verifyBrowserSites?: (ensureBrowser?: boolean) => Promise<SiteBrowserVerifyReport>;
}

const proxyMask='[已隐藏]';
function publicSettings(s:KithSettings):KithSettings{
  let proxyUrl=s.network?.proxyUrl??'';
  if(proxyUrl){
    try{const u=configuredProxyUrl(proxyUrl);if(u.username||u.password)proxyUrl=proxyMask;}
    catch{proxyUrl=proxyMask;}
  }
  return {...s,network:{...s.network,proxyUrl}};
}
function safeProxyInput(raw:unknown,stored:string){
  if(raw===proxyMask)return stored;
  if(typeof raw!=='string')throw new HttpError(400,'代理地址格式无效');
  if(!raw.trim())return '';
  try{return configuredProxyUrl(raw.trim()).href;}
  catch{throw new HttpError(400,'代理地址无效或暂不支持');}
}

export function createAuthSettingsRoutes(deps: AuthSettingsRoutesDeps): WebRouteModule {
  return {
    name: 'auth-settings',
    async handle({ method, url, readJson, sendJson, ownerSessionKey }) {
      const p = url.pathname;
      if((p==='/api/settings'||p==='/api/sites/verify-browser'||p==='/api/network/probe'||p.startsWith('/api/auth/'))&&!ownerSessionKey)throw new HttpError(403,'设置和授权需要已配对的用户会话。');
      const requireMailSecretOwner = (key: string) => {
        const k = key.trim().toUpperCase();
        if (!ownerSessionKey && (k.startsWith('EMAIL_') || deps.settings.get().emails?.some(a => a.secretKey.toUpperCase() === k))) {
          throw new HttpError(403, '更改邮箱绑定使用的密钥需要已配对的用户会话。');
        }
      };
      if (method === 'GET' && p === '/api/settings') {
        const s = deps.settings.get();
        sendJson(200, {
          settings: publicSettings(s),
          clis: deps.settings.detectAcpClis(),
          authStatus: deps.auth.getAuthStatus(),
        });
        return true;
      }
      if (method === 'PUT' && p === '/api/settings') {
        const { emails, models, approvals, ...body } = await readJson();
        if (approvals !== undefined) throw new HttpError(400, '旧审批规则已经退役，请使用目标与授权。');
        if (!ownerSessionKey && Object.hasOwn(body, 'approvalNotices') && !isDeepStrictEqual(body.approvalNotices, deps.settings.get().approvalNotices)) {
          throw new HttpError(403, '修改审批提醒需要已配对的用户会话。');
        }
        if (emails !== undefined && !isDeepStrictEqual(emails, deps.settings.get().emails ?? [])) {
          throw new HttpError(400, '请通过邮箱管理接口变更账号。');
        }
        if (models !== undefined && !isDeepStrictEqual(models, deps.settings.get().models)) {
          throw new HttpError(400, '请通过模型与连接页面修改分配。');
        }
        if(body.network!==undefined){
          if(!body.network||typeof body.network!=='object'||Array.isArray(body.network)||Object.keys(body.network).some(k=>k!=='proxyUrl'))throw new HttpError(400,'网络配置无效');
          body.network={proxyUrl:safeProxyInput((body.network as Record<string,unknown>).proxyUrl,deps.settings.get().network.proxyUrl)};
        }
        try {
          sendJson(200, { settings: publicSettings(await deps.updateSettings(body as Partial<KithSettings>)) });
        } catch (error) {
          if (error instanceof SandboxConfigError || error instanceof ApprovalConfigError) throw new HttpError(400, error.message);
          throw error;
        }
        return true;
      }
      if (method === 'GET' && p === '/api/auth/profiles') {
        const preset = url.searchParams.get('preset') as AcpPreset;
        sendJson(200, { profiles: deps.auth.listAuthProfiles(preset) });
        return true;
      }
      if (method === 'DELETE' && /^\/api\/auth\/profiles\/[^/]+\/[^/]+$/.test(p)) {
        const parts = p.split('/');
        sendJson(200, await deps.auth.deleteAuthProfile(decodePathParam(parts[4]) as AcpPreset, decodePathParam(parts[5])));
        return true;
      }
      if (method === 'POST' && p === '/api/auth/oauth/start') {
        const body = await readJson();
        const preset = String(body.preset ?? '') as AcpPreset;
        const flow = await deps.auth.startOAuthFlow({
          preset,
          label: typeof body.label === 'string' ? body.label : undefined,
          proxyUrl: typeof body.proxyUrl === 'string' ? safeProxyInput(body.proxyUrl,deps.settings.get().network.proxyUrl) : undefined,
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
        const proxyUrl = typeof body.proxyUrl === 'string' ? safeProxyInput(body.proxyUrl,deps.settings.get().network.proxyUrl) : undefined;
        sendJson(200, await deps.auth.probeNetwork(proxyUrl));
        return true;
      }
      if (method === 'GET' && p === '/api/secrets') {
        sendJson(200, { secrets: deps.auth.listMaskedSecrets() });
        return true;
      }
      if (method === 'PUT' && p === '/api/secrets') {
        const body = await readJson();
        const key = String(body.key ?? '');
        requireMailSecretOwner(key);
        await deps.auth.setSecret(key, String(body.value ?? ''));
        sendJson(200, { ok: true, secrets: deps.auth.listMaskedSecrets() });
        return true;
      }
      if (method === 'DELETE' && /^\/api\/secrets\/[^/]+$/.test(p)) {
        const key = decodePathParam(p.split('/')[3]);
        requireMailSecretOwner(key);
        await deps.auth.removeSecret(key);
        sendJson(200, { ok: true, secrets: deps.auth.listMaskedSecrets() });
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
        if (!ownerSessionKey) throw new HttpError(403, '修改或安装外部工具配置需要已配对的用户会话。');
        const body = await readJson();
        const servers = Array.isArray(body.servers) ? (body.servers as ExternalMcpConfig[]) : [];
        try {
          assertMcpNamespaces(servers);
          deps.externalMcps.saveConfigs(servers);
        } catch (error) {
          if (error instanceof McpNamespaceError) throw new HttpError(400, error.message);
          throw error;
        }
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
        sendJson(200, { ...report, settings: publicSettings(deps.settings.get()) });
        return true;
      }
      return false;
    },
  };
}

import { ApprovalConfigError, DEFAULT_APPROVALS, RULES, type ApprovalPolicy, type RuleTarget } from '../../contracts/permissions.js';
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
  settings: SettingsPort & {
    validateApprovalDraft(policy: unknown, target: unknown): { policy: ApprovalPolicy; selection: RuleTarget };
  };
  previewPolicy?: (draft: ApprovalPolicy, selection: RuleTarget, saved: ApprovalPolicy) => unknown;
  updateSettings(patch: Partial<KithSettings>): Promise<KithSettings>;
  auth: AuthRouteService;
  externalMcps: ExternalMcpPort;
  localTools?: LocalToolsPort;
  onMcpsSaved?: () => void;
  verifyBrowserSites?: (ensureBrowser?: boolean) => Promise<SiteBrowserVerifyReport>;
}

// Mail policy remains a ceiling on already-issued grants. Changing that ceiling is
// a user action even if a caller possesses a general-purpose administration token.
function mailCeilings(p: ApprovalPolicy) {
  const scopes = Object.entries(p.scopes).filter(([, r]) => r.mail).map(([scope, r]) => [scope, r.mail]).sort();
  const targets = (p.targets ?? []).filter(r => r.rules?.mail)
    .map(r => [r.scopeId, r.platform ?? '', r.account ?? '', r.rules?.mail]);
  return { global: p.defaults.mail, scopes, targets };
}

export function createAuthSettingsRoutes(deps: AuthSettingsRoutesDeps): WebRouteModule {
  return {
    name: 'auth-settings',
    async handle({ method, url, readJson, sendJson, ownerSessionKey }) {
      const p = url.pathname;
      const requireMailSecretOwner = (key: string) => {
        const k = key.trim().toUpperCase();
        if (!ownerSessionKey && (k.startsWith('EMAIL_') || deps.settings.get().emails?.some(a => a.secretKey.toUpperCase() === k))) {
          throw new HttpError(403, '更改邮箱绑定使用的密钥需要已配对的用户会话。');
        }
      };
      if (p === '/api/approval-policy' && method === 'GET') {
        sendJson(200, { policy: deps.settings.get().approvals ?? DEFAULT_APPROVALS, rules: RULES });
        return true;
      }
      if (p === '/api/approval-policy/preview' && method === 'POST' && deps.previewPolicy) {
        const body = await readJson();
        const saved = deps.settings.get().approvals ?? DEFAULT_APPROVALS;
        if (!isDeepStrictEqual(body.previous, saved)) throw new HttpError(409, '审批策略已更新，请重新加载。');
        try {
          const draft = deps.settings.validateApprovalDraft(body.policy, body.selection);
          sendJson(200, deps.previewPolicy(draft.policy, draft.selection, saved));
        } catch (error) {
          if (error instanceof ApprovalConfigError) throw new HttpError(400, error.message);
          throw error;
        }
        return true;
      }
      if (p === '/api/approval-policy' && method === 'PUT') {
        const { previous, policy } = await readJson();
        if (!isDeepStrictEqual(previous, deps.settings.get().approvals ?? DEFAULT_APPROVALS)) {
          throw new HttpError(409, '审批策略已更新，请重新加载后再保存。');
        }
        if (!policy) throw new HttpError(400, '缺少审批策略');
        try {
          const validated = deps.settings.validateApprovalDraft(policy, { scopeId: 'main' }).policy;
          if (!ownerSessionKey && !isDeepStrictEqual(mailCeilings(validated), mailCeilings(deps.settings.get().approvals ?? DEFAULT_APPROVALS))) {
            throw new HttpError(403, '变更旧邮件策略上限需要已配对的用户会话。');
          }
          const updated = deps.settings.update({ approvals: validated });
          sendJson(200, { policy: updated.approvals });
        } catch (error) {
          if (error instanceof ApprovalConfigError) throw new HttpError(400, error.message);
          throw error;
        }
        return true;
      }
      if (method === 'GET' && p === '/api/settings') {
        const s = deps.settings.get();
        sendJson(200, {
          settings: s,
          clis: deps.settings.detectAcpClis(),
          authStatus: deps.auth.getAuthStatus(),
        });
        return true;
      }
      if (method === 'PUT' && p === '/api/settings') {
        const { emails, models, approvals, ...body } = await readJson();
        if (approvals !== undefined && !isDeepStrictEqual(approvals, deps.settings.get().approvals)) {
          throw new HttpError(400, '请通过审批权限页面修改策略。');
        }
        if (emails !== undefined && !isDeepStrictEqual(emails, deps.settings.get().emails ?? [])) {
          throw new HttpError(400, '请通过邮箱管理接口变更账号。');
        }
        if (models !== undefined && !isDeepStrictEqual(models, deps.settings.get().models)) {
          throw new HttpError(400, '请通过模型与连接页面修改分配。');
        }
        try {
          sendJson(200, { settings: await deps.updateSettings(body as Partial<KithSettings>) });
        } catch (error) {
          if (error instanceof SandboxConfigError) throw new HttpError(400, error.message);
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

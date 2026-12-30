import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getCliProvider } from '../contracts/cli-providers.js';
import { isLocalModelUrl, isGoalAcpApiProvider, type ModelCatalog, type ModelConnection } from '../contracts/model-types.js';
import type { OAuthPort, SecretsPort } from '../contracts/ports.js';
import { redactSecrets } from '../kernel/dlp.js';

const clean = (limit: number) => z.string().trim().min(1).max(limit)
  .refine(v => !/[\x00-\x1f]/.test(v) && v === redactSecrets(v));
const id = clean(64);
const name = clean(48);
const model = clean(160).or(z.literal(''));
const revision = z.number().int().nonnegative();
const maxTasks = z.number().int().min(1).max(4);
const choice = z.strictObject({ connectionId: id, model });
const profileId = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);
const key = z.string().trim().min(1).max(8192).regex(/^[^\r\n\0]+$/).optional();
const apiKeyEnv = clean(48).optional();
const common = { revision, name, maxTasks, model, key };

export const probeRequest = z.union([
  z.strictObject({ revision, id, model, key, apiKeyEnv, profileId: profileId.optional() }),
  z.strictObject({
    ...common, kind: z.literal('api'), provider: z.enum(['google', 'openai', 'anthropic', 'openai-compatible']),
    baseUrl: clean(512).optional(), temperature: z.number().min(0).max(2).optional(), requiredTransport:z.literal('acp-api').optional(),
  }),
  z.strictObject({
    ...common, kind: z.literal('acp'), preset: clean(32), apiKeyEnv, profileId: profileId.optional(),
    customCommand: clean(512).optional(), customArgs: z.array(clean(512)).max(32).optional(),
  }),
]);
export const saveRequest = z.strictObject({ token: z.uuid() });
export const nativeConnectionRequest = z.strictObject({
  revision,
  preset: z.literal('agy'),
  name,
  maxTasks,
  models: z.array(clean(160)).min(1).max(32),
});
export const editRequest = z.strictObject({ revision, id, name, maxTasks, models: z.array(clean(160)).min(1).max(32).optional() });
export const deleteRequest = z.strictObject({ revision, id });
const fallbacks = z.array(choice).max(5).optional();
export const routeRequest = z.strictObject({
  revision,
  defaults: z.strictObject({ chat: choice, task: choice, chatFallbacks: fallbacks, taskFallbacks: fallbacks, autoFallbackOnQuota: z.boolean().optional() }),
  workstreams: z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    z.strictObject({ chat: choice.optional(), task: choice.optional(), chatFallbacks: fallbacks, taskFallbacks: fallbacks })),
});

// Goal retains historical assignments even when their old choice no longer resolves.
// Only a newly changed choice enters the strict shared choice schema; an omitted lane is untouched.
export const goalRouteRequest=z.strictObject({
  revision:routeRequest.shape.revision,
  defaults:z.strictObject({chat:z.unknown().optional(),task:z.unknown().optional(),chatFallbacks:z.unknown().optional(),taskFallbacks:z.unknown().optional(),autoFallbackOnQuota:z.boolean().optional()}),
  workstreams:z.record(z.string(),z.unknown()),
});

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new Error('请核对连接名称、模型 ID、分配与并发数（1–4）');
  return result.data;
}

function endpoint(raw: string) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('接口地址无效'); }
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalModelUrl(raw))) ||
    url.username || url.password || url.search || url.hash) throw new Error('远程接口需要 HTTPS，地址不能包含凭据、参数或片段');
  return url.href.replace(/\/+$/, '');
}

export function assertUnique(catalog: ModelCatalog, item: ModelConnection) {
  if (catalog.connections.some(c => c.id !== item.id && c.name.toLowerCase() === item.name.toLowerCase())) {
    throw new Error('连接名称已存在，请换个名称');
  }
}

type Candidate = z.infer<typeof probeRequest>;
export type ModelKeys = Pick<SecretsPort, 'get' | 'set' | 'remove'>;

export function buildCandidate(input: Candidate, catalog: ModelCatalog, oauth: OAuthPort, keys: ModelKeys) {
  const keyEnv = 'apiKeyEnv' in input ? input.apiKeyEnv : undefined;
  if (keyEnv && !input.key) throw new Error('指定密钥用途需重新验证密钥');
  const secretName = input.key ? 'KITH_MODEL_' + randomUUID().replaceAll('-', '').toUpperCase() : undefined;
  const base = { id: randomUUID(), version: 1, models: [], verifiedAt: '', httpMcp: false, ...(secretName && { secretName }) };
  let item: ModelConnection;
  if ('id' in input) {
    const old = catalog.connections.find(c => c.id === input.id);
    if (!old) throw new Error('找不到待验证的连接');
    item = structuredClone(old);
    if ((input.profileId || keyEnv) && (item.kind !== 'acp' || item.acp.preset === 'custom')) throw new Error('此连接不支持切换登录档案');
    if (secretName || input.profileId) {
      item.version++;
      if (secretName) item.secretName = secretName;
      else delete item.secretName;
      item.models = [];
    }
  } else if (input.kind === 'api') {
    const { provider, temperature, name, maxTasks } = input;
    if ((provider === 'openai-compatible') !== Boolean(input.baseUrl)) throw new Error('仅兼容接口需要自定义地址');
    const baseUrl = input.baseUrl && endpoint(input.baseUrl);
    item = { ...base, kind: 'api', name, maxTasks, provider };
    if (baseUrl) item.baseUrl = baseUrl;
    if (temperature !== undefined) item.temperature = temperature;
    if(input.requiredTransport){
      if(!isGoalAcpApiProvider(provider))throw Error('ACP API 中继仅支持 OpenAI 兼容接口');
      item.requiredTransport=input.requiredTransport;
    }
  } else {
    const { preset, customCommand, customArgs, name, maxTasks } = input;
    const provider = getCliProvider(preset);
    if (!provider && preset !== 'custom') throw new Error('未知 ACP 客户端');
    if (preset === 'custom' && (!customCommand || input.key || input.profileId)) throw new Error('自定义客户端需要命令，仅支持本机登录');
    if (provider && (customCommand || customArgs)) throw new Error('预设客户端禁止覆盖启动命令');
    item = { ...base, kind: 'acp', name, maxTasks, acp: provider ? { preset: provider.id } : { preset: 'custom', customCommand, customArgs: customArgs ?? ['--acp'] } };
  }
  assertUnique(catalog, item);
  const others = catalog.connections.filter(c => c.id !== item.id);
  if (item.kind === 'api') {
    if (!input.model) throw new Error('API 需要指定模型 ID');
    if (!item.secretName && !isLocalModelUrl(item.baseUrl)) throw new Error('请输入 API Key');
    if (!item.secretName && others.some(c => c.kind === 'api' && c.baseUrl === item.baseUrl && !c.secretName)) {
      throw new Error('该本地服务已绑定，请在原连接添加模型');
    }
  } else {
    const { acp } = item;
    const selectedProfile = 'profileId' in input ? input.profileId : undefined;
    const provider = getCliProvider(acp.preset);
    if (input.key) {
      if (!provider?.apiKeySecrets.length || selectedProfile) throw new Error('请选择一种支持的认证方式');
      acp.apiKeyEnv = keyEnv ?? acp.apiKeyEnv ?? provider.apiKeySecrets[0];
      if (!provider.apiKeySecrets.includes(acp.apiKeyEnv)) throw new Error('不支持该密钥用途');
      acp.profileId = 'key_' + randomUUID();
      acp.authMethod = provider.onlyApiKeyAuthMethod ?? '';
    } else if (!item.secretName && provider) {
      if (provider.keyOnly) throw new Error('旧版 Gemini CLI 个人 OAuth 已停用，请使用密钥或 Antigravity');
      acp.profileId = selectedProfile ?? acp.profileId ?? 'default';
      acp.authMethod = '';
      delete acp.apiKeyEnv;
      const profiles = oauth.listProfiles(provider.id);
      const profile = profiles.find(p => p.id === acp.profileId);
      if (!profile || (!profile.isSystem && !profile.loggedIn)) throw new Error('该登录档案已失效，请重新授权');
      const same = profiles.filter(p => p.id === profile.id || (profile.account && p.account === profile.account));
      if (others.some(c => c.kind === 'acp' && c.acp.preset === acp.preset && same.some(p => p.id === c.acp.profileId))) {
        throw new Error('该账号已绑定，请在原连接中添加模型');
      }
    }
    if (!provider && others.some(c => c.kind === 'acp' && c.acp.customCommand === acp.customCommand)) throw new Error('该客户端已绑定');
  }
  if (input.key && others.some(c => c.secretName && keys.get(c.secretName) === input.key)) {
    throw new Error('该密钥已绑定，请在原连接中添加模型');
  }
  return item;
}

export function findConnectionReferences(catalog: ModelCatalog, connectionId: string): Array<{ scope: string; slot: string; model: string }> {
  const refs: Array<{ scope: string; slot: string; model: string }> = [];
  const scan = (scope: string, pair: ModelCatalog['defaults']) => {
    for (const slot of ['chat', 'task'] as const) {
      const c = pair[slot];
      if (c?.connectionId === connectionId) refs.push({ scope, slot, model: c.model });
    }
    for (const slot of ['chatFallbacks', 'taskFallbacks'] as const) {
      for (const fb of pair[slot] ?? []) {
        if (fb.connectionId === connectionId) refs.push({ scope, slot, model: fb.model });
      }
    }
  };
  scan('defaults', catalog.defaults);
  for (const [slug, pair] of Object.entries(catalog.workstreams)) scan(`ws:${slug}`, pair);
  return refs;
}

import { browserForProfile } from './tasks/task-resources.js';
import { browserTag } from './workstreams/platform-catalog.js';
import { randomUUID } from 'node:crypto';
import { CLI_PROVIDERS } from '../contracts/cli-providers.js';
import { parseWorkstreamScopeSlug, workstreamScopeId } from '../contracts/context-types.js';
import type { ConnectionQuotaSnapshot, ModelCatalog, ModelChoice, ModelConnection, ModelPin } from '../contracts/model-types.js';
import type { ConnectionQuotaProbe, ExternalMcpPort, ModelEngineFactory, OAuthPort, SettingsPort, TaskRepo, UsageRepo } from '../contracts/ports.js';
import type { WorkstreamRepo } from '../contracts/repo-ports.js';
import { browserServers, resolveFallbacks, resolveModel, taskPin } from './model-routing.js';
import { ModelCooldownTracker } from './model-failover.js';
import { EMPTY_CONNECTION_USAGE, ModelQuotaCache } from './model-quota-cache.js';
import { inferWorkstreamMcpTags } from './workstreams/workstream-protocol.js';
import {
  assertUnique, buildCandidate, deleteRequest, editRequest, findConnectionReferences, parse, probeRequest, routeRequest, saveRequest, type ModelKeys,
} from './model-validation.js';

interface Dependencies {
  settings: SettingsPort;
  keys: ModelKeys;
  factory: ModelEngineFactory;
  oauth: OAuthPort;
  mcps: ExternalMcpPort;
  tasks: Pick<TaskRepo, 'listActive'>;
  workstreams: Pick<WorkstreamRepo, 'list' | 'getBySlug'>;
  usage?: Pick<UsageRepo, 'summaryByConnection'>;
  quotaProbe?: ConnectionQuotaProbe;
  onChange: () => void;
  goalAcpApiBridgeConfigured?:()=>boolean;
}

interface Verified {
  item: ModelConnection;
  revision: number;
  proxy: string;
  key?: string;
  timer: NodeJS.Timeout;
}

export class ModelService {
  private readonly verified = new Map<string, Verified>();
  private readonly failures = new Map<string, string>();
  private readonly cooldowns = new ModelCooldownTracker();
  private readonly quotaCache: ModelQuotaCache;
  constructor(private readonly deps: Dependencies) {
    this.quotaCache = new ModelQuotaCache(deps.quotaProbe);
  }
  private load(revision: number) {
    const { models } = this.deps.settings.get();
    if (models.revision !== revision) throw new Error('配置已更新，请刷新后重试');
    return models;
  }
  private commit(models: ModelCatalog) {
    models.revision++;
    this.deps.settings.update({ models });
    return { revision: models.revision };
  }
  private workstreams() {
    return this.deps.workstreams.list().map(ws => ({
      slug: ws.slug, title: ws.title, status: ws.status, browserProfile: ws.browserProfile,
      requiresBrowser: inferWorkstreamMcpTags(ws).some(browserTag),
    }));
  }
  private active(id: string) {
    return this.deps.tasks.listActive().filter(t => taskPin(t)?.connectionId === id);
  }
  private profile(c: ModelConnection) {
    if (c.kind !== 'acp' || c.secretName || c.acp.preset === 'custom') return undefined;
    return this.deps.oauth.listProfiles(c.acp.preset).find(p => p.id === c.acp.profileId);
  }

  list() {
    const { models } = this.deps.settings.get();
    const clis = this.deps.settings.detectAcpClis();
    const clients = CLI_PROVIDERS.map(p => ({
      id: p.id, name: p.displayName, oauth: !!p.oauth, profile: !p.keyOnly, keyTargets: p.apiKeySecrets,
      available: !!clis.find(c => c.name === p.id)?.available, login: p.loginCmd,
    }));
    const active = this.deps.tasks.listActive();
    const usageByConn = this.deps.usage?.summaryByConnection?.() ?? {};
    const connections = models.connections.map(c => {
      const { secretName, ...info } = c;
      const profile = this.profile(c);
      const missing = secretName ? !this.deps.keys.get(secretName)
        : c.kind === 'acp' && c.acp.preset !== 'custom' && c.acp.profileId !== 'default' && !profile?.loggedIn;
      const cooldown = this.cooldowns.getCooldown(c.id);
      const cooldownUntil = cooldown ? new Date(cooldown.untilMs).toISOString() : undefined;
      const status = missing ? '需重新授权' : cooldown ? '冷却中（限流/配额）' : this.failures.get(c.id) ?? (c.verifiedAt ? '已验证' : '未验证');
      const localUsage = usageByConn[c.id] ?? EMPTY_CONNECTION_USAGE;
      const quota = this.quotaCache.getCached(c, localUsage, cooldownUntil);
      return {
        ...info, status, account: profile?.account, usesKey: Boolean(secretName),
        localUsage, cooldownUntil, ...(quota ? { quota } : {}),
        browser: browserServers(this.deps.mcps, c).length > 0,
        active: active.filter(t => taskPin(t)?.connectionId === c.id).map(t => ({ taskId: t.id, scopeId: t.scopeId, status: t.status, model: taskPin(t)?.model })),
      };
    });
    return { ...models, connections, clients, scopes: this.workstreams() };
  }

  async inspectQuotas(ids?: string[], force = false): Promise<{ quotas: Record<string, ConnectionQuotaSnapshot> }> {
    const settings = this.deps.settings.get();
    const usageByConn = this.deps.usage?.summaryByConnection?.() ?? {};
    const targets = ids?.length ? settings.models.connections.filter(c => ids.includes(c.id)) : settings.models.connections;
    const quotas: Record<string, ConnectionQuotaSnapshot> = {};
    await Promise.all(targets.map(async (c) => {
      const cd = this.cooldowns.getCooldown(c.id);
      const missingAuth = c.secretName ? !this.deps.keys.get(c.secretName)
        : c.kind === 'acp' && c.acp.preset !== 'custom' && c.acp.profileId !== 'default' && !this.profile(c)?.loggedIn;
      const apiKey = c.secretName ? this.deps.keys.get(c.secretName) ?? undefined : undefined;
      const profileHome = c.kind === 'acp' && c.acp.profileId && c.acp.profileId !== 'default'
        ? this.deps.oauth.resolveProfileHome(c.acp.preset, c.acp.profileId) : undefined;
      quotas[c.id] = await this.quotaCache.resolve(c, {
        missingAuth, localUsage: usageByConn[c.id] ?? EMPTY_CONNECTION_USAGE,
        cooldownUntil: cd ? new Date(cd.untilMs).toISOString() : undefined,
        apiKey, profileHome, proxyUrl: settings.network.proxyUrl,
      }, force);
    }));
    return { quotas };
  }
  private assertBridgeConfigured(item:ModelConnection){
    if(item.kind==='api'&&item.requiredTransport==='acp-api'&&!this.deps.goalAcpApiBridgeConfigured?.())throw Error('此连接要求受控 ACP 执行环境，镜像未配置；不会降级为直连 API');
  }
  private resolvePin(models: ModelCatalog, lane: 'chat' | 'task', scopeId?: string, once?: ModelChoice, requiresBrowser = false, profile?: string): ModelPin {
    let pin = resolveModel(models, lane, scopeId, once);
    if (!once && this.cooldowns.isCoolingDown(pin.connectionId)) {
      const backup = this.cooldowns.selectBackupChoice(models, pin.connectionId, {
        allowedFallbacks: resolveFallbacks(models, lane, scopeId),
        requiresBrowser,
        hasBrowser: (c) => browserForProfile(browserServers(this.deps.mcps, c), profile).length > 0,
      });
      if (backup) pin = resolveModel(models, lane, scopeId, backup);
    }
    const selected=models.connections.find(c=>c.id===pin.connectionId)!;
    this.assertBridgeConfigured(selected);
    if (selected.kind === 'api') pin.builtInOnly = true;
    return pin;
  }

  pinChat(scopeId?: string): ModelPin {
    return this.resolvePin(this.deps.settings.get().models, 'chat', scopeId);
  }

  canOfferWorkerModel(connectionId:string):boolean { return !this.cooldowns.isCoolingDown(connectionId); }
  pinTask(scope: string, payload: Record<string, unknown>, once?: ModelChoice): ModelPin {
    const { models } = this.deps.settings.get();
    const slug = parseWorkstreamScopeSlug(scope);
    const configured = (slug && this.deps.workstreams.getBySlug(slug)?.browserProfile) || undefined;
    const requiresBrowser = Array.isArray(payload.mcpTags) && payload.mcpTags.some(browserTag);
    const pin = this.resolvePin(models, 'task', scope, once, requiresBrowser, configured);
    if (configured) pin.browserProfile = configured;
    if (requiresBrowser) {
      const requested = (payload.mcpTags as string[]).filter(t => browserTag(t) && t.startsWith('browser:'));
      if (configured === 'none' || requested.some(t => t !== 'browser:' + (configured || 'default'))) {
        throw new Error('浏览器档案与当前工位配置不符');
      }
      this.checkBrowser(models, pin, scope, configured || requested[0]?.slice(8));
      pin.requiresBrowser = true;
    }
    return pin;
  }

  reportConnectionLimit(connectionId: string, reason: string, scopeId?: string, requiresBrowser = false, lane: 'chat' | 'task' = 'task'): ModelChoice | null {
    this.cooldowns.markUnhealthy(connectionId, reason);
    this.failures.set(connectionId, /429|Rate Limit|Quota/i.test(reason) ? '额度受限（冷却中）' : '账号校验受限（冷却中）');
    const { models } = this.deps.settings.get();
    const slug = scopeId ? parseWorkstreamScopeSlug(scopeId) : null;
    const browserProfile = (slug && this.deps.workstreams.getBySlug(slug)?.browserProfile) || undefined;
    return this.cooldowns.selectBackupChoice(models, connectionId, {
      allowedFallbacks: resolveFallbacks(models, lane, scopeId),
      requiresBrowser,
      hasBrowser: (c) => browserForProfile(browserServers(this.deps.mcps, c), browserProfile).length > 0,
    });
  }

  clearCooldown(connectionId: string): void {
    this.cooldowns.clear(connectionId);
    this.failures.delete(connectionId);
  }
  private checkBrowser(models: ModelCatalog, pin: ModelPin, label: string, profile?: string) {
    const target = models.connections.find(c => c.id === pin.connectionId)!;
    const servers = browserServers(this.deps.mcps, target);
    if (!browserForProfile(servers, profile).length) {
      throw new Error(label + ' 需要浏览器，' + target.name + ' 缺少可用的浏览器 MCP ' + (profile ?? ''));
    }
  }

  async probe(body: unknown) {
    const input = parse(probeRequest, body);
    const models = this.load(input.revision);
    const item = buildCandidate(input, models, this.deps.oauth, this.deps.keys);
    this.assertBridgeConfigured(item);
    const proxy = this.deps.settings.get().network.proxyUrl;
    const engine = this.deps.factory(item, input.model, proxy, input.key);
    const result = await engine.testConnection!().finally(() => engine.dispose());
    this.load(input.revision);
    if (!result.ok) {
      if ('id' in input && !input.key && !input.profileId && (!input.model || item.models.includes(input.model))) {
        this.failures.set(item.id, /429/.test(result.detail) ? '额度受限' : /401|403|auth/i.test(result.detail) ? '需重新授权' : '验证失败');
      }
      return result;
    }
    item.httpMcp = Boolean(result.httpMcp);
    item.verifiedAt = new Date().toISOString();
    const known = item.kind === 'acp' && result.models?.length ? result.models : item.models;
    item.models = [...new Set([...known, input.model, result.currentModel].filter((m): m is string => !!m))];
    const token = randomUUID();
    const timer = setTimeout(() => this.verified.delete(token), 300_000).unref();
    this.verified.set(token, { item, revision: models.revision, proxy, key: input.key, timer });
    return { ...result, token, models: item.models };
  }

  save(body: unknown) {
    const { token } = parse(saveRequest, body);
    const candidate = this.verified.get(token);
    if (!candidate) throw new Error('验证过期，请重新验证');
    clearTimeout(candidate.timer);
    this.verified.delete(token);
    const { item, revision, key, proxy } = candidate;
    this.assertBridgeConfigured(item);
    const models = this.load(revision);
    if (proxy !== this.deps.settings.get().network.proxyUrl) throw new Error('网络配置已变化，请重新验证');
    if (item.kind === 'acp' && item.acp.profileId && item.acp.profileId !== 'default' && !item.secretName && !this.profile(item)?.loggedIn) {
      throw new Error('授权档案已失效');
    }
    const old = models.connections.find(c => c.id === item.id);
    if (old) {
      if ((old.version !== item.version || old.models.some(m => !item.models.includes(m))) && this.active(item.id).length) {
        throw new Error('该连接有未结束任务，请在空闲后更新授权');
      }
      if (findConnectionReferences(models, item.id).some(r => r.model && !item.models.includes(r.model))) {
        throw new Error('请先改派当前使用的模型（含备用分配）');
      }
      models.connections[models.connections.indexOf(old)] = item;
    } else models.connections.push(item);
    if (key) this.deps.keys.set(item.secretName!, key);
    try {
      this.commit(models);
    } catch (error) {
      if (key) this.deps.keys.remove(item.secretName!);
      throw error;
    }
    this.failures.delete(item.id);
    this.cooldowns.clear(item.id);
    this.quotaCache.invalidate(item.id);
    if (old?.secretName && old.secretName !== item.secretName) this.deps.keys.remove(old.secretName);
    return { id: item.id, revision: models.revision };
  }

  edit(body: unknown) {
    const { revision, id, name, maxTasks } = parse(editRequest, body);
    const models = this.load(revision);
    const item = models.connections.find(c => c.id === id);
    if (!item) throw new Error('连接不存在');
    Object.assign(item, { name, maxTasks });
    assertUnique(models, item);
    const result = this.commit(models);
    this.quotaCache.invalidate(id);
    this.deps.onChange();
    return result;
  }

  remove(body: unknown) {
    const { revision, id } = parse(deleteRequest, body);
    const models = this.load(revision);
    const item = models.connections.find(c => c.id === id);
    if (!item) throw new Error('连接不存在');
    if (this.active(id).length || findConnectionReferences(models, id).length > 0) {
      throw new Error('请先改派所有引用该连接的分配（含备用模型），并等待任务结束');
    }
    models.connections.splice(models.connections.indexOf(item), 1);
    const result = this.commit(models);
    if (item.secretName) this.deps.keys.remove(item.secretName);
    this.failures.delete(id);
    this.quotaCache.invalidate(id);
    return result;
  }

  assign(body: unknown) {
    const { revision, defaults, workstreams } = parse(routeRequest, body);
    const models = this.load(revision);
    const scopes = this.workstreams();
    models.defaults = defaults;
    models.workstreams = {};
    for (const [slug, pair] of Object.entries(workstreams)) {
      if (!scopes.some(s => s.slug === slug)) throw new Error('工位已变更，请重新加载');
      if (pair.chat || pair.task || pair.chatFallbacks?.length || pair.taskFallbacks?.length) models.workstreams[slug] = pair;
    }
    resolveModel(models, 'chat');
    resolveModel(models, 'task');
    for (const fb of [...(defaults.chatFallbacks ?? []), ...(defaults.taskFallbacks ?? [])]) resolveModel(models, 'task', undefined, fb);
    for (const ws of scopes) {
      const sid = workstreamScopeId(ws.slug);
      resolveModel(models, 'chat', sid);
      const task = resolveModel(models, 'task', sid);
      for (const fb of [...resolveFallbacks(models, 'chat', sid), ...resolveFallbacks(models, 'task', sid)]) resolveModel(models, 'task', sid, fb);
      if (ws.requiresBrowser && !['archived', 'done'].includes(ws.status)) this.checkBrowser(models, task, ws.title, ws.browserProfile);
    }
    return this.commit(models);
  }
}

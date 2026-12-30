import { randomUUID } from 'node:crypto';
import type { ModelCatalog, ModelConnection } from '../contracts/model-types.js';
import type { ModelEngineFactory, OAuthPort, SettingsPort } from '../contracts/ports.js';
import type { TaskRecord } from '../contracts/types.js';
import { taskPin } from './model-routing.js';
import {
  buildCandidate,
  deleteRequest,
  editRequest,
  findConnectionReferences,
  parse,
  probeRequest,
  saveRequest,
  assertUnique,
  type ModelKeys,
} from './model-validation.js';

interface Dependencies {
  settings: SettingsPort;
  keys: ModelKeys;
  factory: ModelEngineFactory;
  oauth: OAuthPort;
  tasks: { listActive(): TaskRecord[] };
  onChange: () => void;
  goalAcpApiBridgeConfigured?: () => boolean;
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

  constructor(private readonly deps: Dependencies) {}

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

  private active(id: string) {
    return this.deps.tasks.listActive().filter(t => taskPin(t)?.connectionId === id);
  }

  private profile(c: ModelConnection) {
    if (c.kind !== 'acp' || c.secretName || c.acp.preset === 'custom') return undefined;
    return this.deps.oauth.listProfiles(c.acp.preset).find(p => p.id === c.acp.profileId);
  }

  private assertBridgeConfigured(item: ModelConnection) {
    if (item.kind === 'api' && item.requiredTransport === 'acp-api' && !this.deps.goalAcpApiBridgeConfigured?.()) {
      throw Error('此连接要求受控 ACP 执行环境，镜像未配置；不会降级为直连 API');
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
    if (!result.ok) return result;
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
    } else {
      models.connections.push(item);
    }
    if (key) this.deps.keys.set(item.secretName!, key);
    try {
      this.commit(models);
    } catch (error) {
      if (key) this.deps.keys.remove(item.secretName!);
      throw error;
    }
    if (old?.secretName && old.secretName !== item.secretName) this.deps.keys.remove(old.secretName);
    return { id: item.id, revision: models.revision };
  }

  edit(body: unknown) {
    const { revision, id, name, maxTasks, models: nextModels } = parse(editRequest, body);
    const models = this.load(revision);
    const item = models.connections.find(c => c.id === id);
    if (!item) throw new Error('连接不存在');
    if (nextModels !== undefined) {
      const unique = [...new Set(nextModels)];
      if (findConnectionReferences(models, id).some(r => r.model && !unique.includes(r.model))) {
        throw new Error('请先改派当前使用的模型（含备用分配）');
      }
      item.models = unique;
    }
    Object.assign(item, { name, maxTasks });
    assertUnique(models, item);
    const result = this.commit(models);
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
    return result;
  }
}

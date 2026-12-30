import { workerTaskModelPin } from '../contracts/worker-types.js';
import { browserTag } from './workstreams/platform-catalog.js';
import { parseWorkstreamScopeSlug } from '../contracts/context-types.js';
import type { ModelCatalog, ModelChoice, ModelConnection, ModelPin } from '../contracts/model-types.js';
import type { AgentEnginePort, AgentSessionHandle, AgentSessionOptions, ExternalMcpPort, ModelEngineFactory, SettingsPort } from '../contracts/ports.js';
import type { ConnectionTestResult } from '../contracts/settings-types.js';
import type { TaskRecord } from '../contracts/types.js';

type Lane = 'chat' | 'task';

function targetOf(catalog: ModelCatalog, choice?: ModelChoice) {
  const target = catalog.connections.find(c => c.id === choice?.connectionId);
  if (!target || !choice) throw new Error('没有可用的模型连接，请在「模型与连接」中分配');
  if (choice.model ? !target.models.includes(choice.model) : target.kind !== 'acp') {
    throw new Error(target.name + ' 未验证该模型，请重新选择');
  }
  return target;
}

export function resolveModel(catalog: ModelCatalog, lane: Lane, scopeId?: string, once?: ModelChoice): ModelPin {
  const slug = parseWorkstreamScopeSlug(scopeId);
  const override = slug && Object.hasOwn(catalog.workstreams, slug) ? catalog.workstreams[slug][lane] : undefined;
  const choice = once ?? override ?? catalog.defaults[lane];
  const target = targetOf(catalog, choice);
  return {
    connectionId: target.id, version: target.version, name: target.name, model: choice!.model,
    source: once ? 'once' : override ? 'workstream' : 'default',
  };
}

export function resolveFallbacks(catalog: ModelCatalog, lane: Lane, scopeId?: string): ModelChoice[] {
  const slug = parseWorkstreamScopeSlug(scopeId);
  const key = lane === 'chat' ? 'chatFallbacks' : 'taskFallbacks';
  const override = slug && Object.hasOwn(catalog.workstreams, slug) ? catalog.workstreams[slug][key] : undefined;
  return [...(override ?? catalog.defaults[key] ?? [])];
}

export function browserServers(mcps: ExternalMcpPort, target: ModelConnection) {
  return mcps.listConfigs().filter(s => s.enabled && s.allowedLanes.includes('task') &&
    s.tags.some(browserTag) &&
    (s.transport === 'stdio' ? Boolean(s.command) : Boolean(s.url)));
}

export function taskPin(task: TaskRecord): ModelPin | undefined {
  try { return JSON.parse(task.payloadJson)._model; } catch { return undefined; }
}

export function modelAdmission(
  catalog: ModelCatalog,
  task: TaskRecord,
  active: Iterable<{ task: TaskRecord; phase?: 'running' | 'paused_approval' | 'resuming_approval' }>,
) {
  if (task.kind === 'system-sandbox') return 'ready';
  const pin = workerTaskModelPin(task);
  if (!pin) {
    try { if (typeof JSON.parse(task.payloadJson).sandboxCommand === 'string') return 'ready'; } catch {}
    return 'review';
  }
  const target = catalog.connections.find(c => c.id === pin.connectionId);
  if (!target || target.version !== pin.version || (pin.model ? !target.models.includes(pin.model) : target.kind !== 'acp')) return 'review';
  let used = 0;
  for (const item of active) {
    if (item.task.id === task.id) continue;
    // Stateless API connections hold no upstream socket during approval pause;
    // stateful ACP connections keep a live subprocess open and continue consuming maxTasks.
    if (item.phase && item.phase !== 'running' && target.kind !== 'acp') continue;
    if (taskPin(item.task)?.connectionId === pin.connectionId && ++used >= target.maxTasks) return 'wait';
  }
  return 'ready';
}

const CHAT_FAILOVER_RE = /429|rate.?limit|quota|limit|401|403|overloaded|unavailable/i;

export class ModelRouter implements AgentEnginePort {
  constructor(
    private readonly lane: Lane, private readonly settings: SettingsPort,
    private readonly factory: ModelEngineFactory, private readonly mcps: ExternalMcpPort,
    private readonly failover?: {
      resolveChatPin?: (scopeId?: string) => ModelPin;
      onChatLimit?: (pin: ModelPin, reason: string, scopeId?: string) => ModelChoice | null;
    },
  ) {}

  get name(): string {
    const { defaults, connections } = this.settings.get().models;
    const target = connections.find(c => c.id === defaults[this.lane]?.connectionId);
    return target ? target.kind + ':' + target.name : '未分配';
  }

  sessionKey(scopeId: string): string {
    const { models, network } = this.settings.get();
    const pin = this.lane === 'chat' && this.failover?.resolveChatPin
      ? this.failover.resolveChatPin(scopeId)
      : resolveModel(models, this.lane, scopeId);
    return JSON.stringify([pin.connectionId, pin.version, pin.model, network.proxyUrl]);
  }

  async createSession(options: AgentSessionOptions): Promise<AgentSessionHandle> {
    const { models, network } = this.settings.get();
    let pin = this.lane === 'task'
      ? options.pin
      : (this.failover?.resolveChatPin?.(options.scopeId) ?? resolveModel(models, this.lane, options.scopeId));
    if (!pin) throw new Error('任务缺少原始连接信息，请核对后重新创建');
    const openOnPin = async (p: ModelPin): Promise<AgentSessionHandle> => {
      const target = targetOf(models, p);
      if (p.version !== target.version) throw new Error(p.name + ' 凭据版本已变化，请核对原任务');
      const browser = p.requiresBrowser ? browserServers(this.mcps, target).find(s => options.mcpServers.some(m => m.name === s.name)) : undefined;
      if (p.requiresBrowser && !browser) throw new Error(target.name + ' 无可用浏览器工具，请检查后台分配和 MCP');
      const engine = this.factory(target, p.model, network.proxyUrl);
      try {
        const session = await engine.createSession({ ...options, pin: p });
        if (browser?.transport === 'http' && !session.metadata?.httpMcp) {
          await session.close();
          throw new Error('客户端已不支持浏览器所需的 HTTP MCP');
        }
        return {
          ...session, pin: p, engine: engine.name + ' · ' + target.name,
          close: async () => {
            try { await session.close(); } finally { await engine.dispose(); }
          },
        };
      } catch (error) {
        await engine.dispose();
        throw new Error(target.name + ' · ' + (error instanceof Error ? error.message : '连接失败'));
      }
    };
    try {
      return await openOnPin(pin);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '连接失败';
      const backup = this.lane === 'chat' && CHAT_FAILOVER_RE.test(msg)
        ? this.failover?.onChatLimit?.(pin, msg, options.scopeId)
        : null;
      if (!backup) throw error;
      pin = resolveModel(models, 'chat', options.scopeId, backup);
      return openOnPin(pin);
    }
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const { models, network } = this.settings.get();
    try {
      const pin = resolveModel(models, this.lane);
      const engine = this.factory(targetOf(models, pin), pin.model, network.proxyUrl);
      try { return await engine.testConnection!(); } finally { await engine.dispose(); }
    } catch (error) {
      return { ok: false, latencyMs: 0, engine: this.name, detail: error instanceof Error ? error.message : '连接失败' };
    }
  }

  async dispose() { /* Session handles own their individual engines. */ }
}

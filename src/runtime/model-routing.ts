import type { ModelCatalog, ModelChoice, ModelPin } from '../contracts/model-types.js';
import type { TaskRecord } from '../contracts/types.js';

type Lane = 'chat' | 'task';

const WS_SCOPE_RE = /^ws:([a-z0-9][a-z0-9._-]{0,63})$/;

function workstreamSlug(scopeId?: string): string | undefined {
  return scopeId ? WS_SCOPE_RE.exec(scopeId)?.[1] : undefined;
}

function targetOf(catalog: ModelCatalog, choice?: ModelChoice) {
  const target = catalog.connections.find(c => c.id === choice?.connectionId);
  if (!target || !choice) throw new Error('没有可用的模型连接，请在「模型与连接」中分配');
  if (choice.model ? !target.models.includes(choice.model) : target.kind !== 'acp') {
    throw new Error(target.name + ' 未验证该模型，请重新选择');
  }
  return target;
}

export function resolveModel(catalog: ModelCatalog, lane: Lane, scopeId?: string, once?: ModelChoice): ModelPin {
  const slug = workstreamSlug(scopeId);
  const override = slug && Object.hasOwn(catalog.workstreams, slug) ? catalog.workstreams[slug][lane] : undefined;
  const choice = once ?? override ?? catalog.defaults[lane];
  const target = targetOf(catalog, choice);
  return {
    connectionId: target.id,
    version: target.version,
    name: target.name,
    model: choice!.model,
    source: once ? 'once' : override ? 'workstream' : 'default',
  };
}

export function taskPin(task: TaskRecord): ModelPin | undefined {
  try { return JSON.parse(task.payloadJson)._model; } catch { return undefined; }
}

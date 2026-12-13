import type { ExternalMcpPort } from '../contracts/ports.js';
import type { TaskRecord } from '../contracts/types.js';
import { browserTag, webPlatform } from './platform-catalog.js';

function resolveTaskMcpTags(task: TaskRecord, payload: Record<string, unknown>): string[] | undefined {
  if (Array.isArray(payload.mcpTags)) return payload.mcpTags.filter((s): s is string => typeof s === 'string');
  if (task.kind === 'diagnostics' || task.kind === 'email') {
    if (!webPlatform(task.title) && !/登录|发帖|发布/.test(task.title)) return [];
  }
  return undefined;
}

export function taskResources(task: TaskRecord, mcps: ExternalMcpPort) {
  const payload = JSON.parse(task.payloadJson);
  const keys = new Set(task.resourceKeys?.length ? task.resourceKeys : task.queueProfile === 'heavy' ? ['gpu:default'] : []);
  const tags = resolveTaskMcpTags(task, payload);
  if (task.kind === 'system-sandbox' || typeof payload.sandboxCommand === 'string' ||
    payload._model?.builtInOnly || tags?.length === 0) {
    return { keys: [...keys].sort(), servers: [] };
  }
  // Resolve credentials, server names and lock keys against the same configuration snapshot.
  const profile = payload._model?.browserProfile;
  const configs = mcps.listConfigs().filter(c =>
    !profile || !c.tags.some(browserTag) || (profile !== 'none' && c.tags.includes('browser:' + profile)));
  if (tags?.some(t => t === 'browser' || t === 'web')) {
    tags.push(...configs.flatMap(c => c.tags.filter(browserTag)));
  }
  const servers = mcps.getServersForLane('task', tags, configs);
  const mounted = new Set(servers.map(s => s.name));
  for (const config of configs) {
    if (!mounted.has(config.name) || !config.tags.some(browserTag)) continue;
    const profiles = config.tags.filter(t => browserTag(t) && t.startsWith('browser:'));
    for (const key of profiles.length ? profiles : ['browser:default']) keys.add(key);
  }
  return { keys: [...keys].sort(), servers };
}

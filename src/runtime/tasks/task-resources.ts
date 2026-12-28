import { assertMcpNamespaces, McpNamespaceError, sanitizeMcpIdentifier } from '../../contracts/mcp-names.js';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import { sanitizeMemoryDelegationLineage, type MemoryDelegationLineage } from '../../contracts/memory-delegation-types.js';
import { desktopTag } from '../../contracts/runtime-types.js';
import { taskLimits } from '../permissions/permission-session.js';
import { profileName } from '../../contracts/browser-profiles.js';
import type { ExternalMcpConfig } from '../../contracts/runtime-types.js';
import type { ExternalMcpPort } from '../../contracts/ports.js';
import type { AcpMcpServerConfig, TaskRecord } from '../../contracts/types.js';
import { DELEGATED_MEMORY_MCP_NAME, type DelegatedMemoryLease, type MemoryDelegationManager } from '../memory/memory-delegation-manager.js';
import { browserTag, webPlatform } from '../workstreams/platform-catalog.js';

function resolveTaskMcpTags(task: TaskRecord, payload: Record<string, unknown>): string[] | undefined {
  if (Array.isArray(payload.mcpTags)) return payload.mcpTags.filter((s): s is string => typeof s === 'string');
  if (task.kind === 'diagnostics' || task.kind === 'email') {
    if (!webPlatform(task.title) && !/登录|发帖|发布/.test(task.title)) return [];
  }
  return undefined;
}

const isShared = (c: ExternalMcpConfig) => !c.tags.some(t => t.startsWith('browser:') && t !== 'browser:default');
const canAssign = (c: ExternalMcpConfig) => isShared(c) && c.transport === 'stdio' && c.env?.BU_CDP_URL &&
  !c.env?.BU_CDP_WS && !c.envSecrets?.BU_CDP_WS && !c.envSecrets?.BU_CDP_URL;

export function browserForProfile(configs: ExternalMcpConfig[], profile?: string) {
  const name = profileName(profile || '');
  if (name === 'none') return [];
  const available = configs.filter(c => c.enabled && c.allowedLanes.includes('task') && c.tags.some(browserTag));
  if (!name) return available.filter(isShared);
  const dedicated = available.filter(c => c.tags.includes('browser:' + name));
  return dedicated.length ? dedicated : available.filter(canAssign).slice(0, 1);
}

type Servers = ReturnType<ExternalMcpPort['getServersForLane']>;
export type Mounts = { servers: Servers; trustedBrowserServers?: ReadonlySet<string>; desktopServers?: string[]; managedBrowser?: { name: string; server: string }; browserCdpUrl?: string };

export function resolveTaskBrowserCdpUrl(mounts: Mounts): string | undefined {
  for (const server of mounts.servers) {
    if (!('env' in server) || !Array.isArray(server.env)) continue;
    const found = server.env.find((v) => v.name === 'BU_CDP_URL' && /^https?:\/\//i.test(v.value));
    if (found) return found.value.replace(/\/+$/, '');
  }
  return mounts.browserCdpUrl ? mounts.browserCdpUrl.replace(/\/+$/, '') : undefined;
}

export async function connectBrowser(mounts: Mounts, launch?: (profile: string) => Promise<string>) {
  assertMcpNamespaces(mounts.servers);
  const managed = mounts.managedBrowser;
  if (!managed) return;
  const server = mounts.servers.find(s => s.name === managed.server);
  const variable = server && 'env' in server && server.env?.find(v => v.name === 'BU_CDP_URL');
  if (!variable || !launch) throw new Error('无法连接独立浏览器档案');
  const endpoint = await launch(managed.name);
  variable.value = endpoint;
  if ('env' in server && server.env) {
    // browser-use may otherwise reuse a daemon which is still attached to the shared Chrome.
    const name = 'kith-' + managed.name;
    const existing = server.env.find(v => v.name === 'BH_RUNTIME_DIR');
    server.env = server.env.filter(v => !['BH_RUNTIME_DIR', 'BU_NAME', 'BU_CDP_WS'].includes(v.name));
    server.env.push({ name: 'BU_NAME', value: name });
    if (existing) server.env.push({ name: 'BH_RUNTIME_DIR', value: existing.value + '-' + name });
  }
}

export function taskResources(task: TaskRecord, mcps: ExternalMcpPort): Mounts & { keys: string[] } {
  const payload = JSON.parse(task.payloadJson);
  const keys = new Set(task.resourceKeys?.length ? task.resourceKeys : task.queueProfile === 'heavy' ? ['gpu:default'] : []);
  const tags = resolveTaskMcpTags(task, payload);
  if (task.kind === 'system-sandbox' || task.capabilityCeiling?.ephemeralWorker === true || typeof payload.sandboxCommand === 'string' ||
    payload._model?.builtInOnly || tags?.length === 0) {
    return { keys: [...keys].sort(), servers: [] };
  }
  // Resolve credentials, server names and lock keys against the same configuration snapshot.
  const requested = tags?.find(t => t.startsWith('browser:'))?.slice(8);
  const profile = profileName(payload._model?.browserProfile ?? requested ?? '');
  const all = mcps.listConfigs();
  assertMcpNamespaces(all);
  const limits = taskLimits(task);
  const desktopAllowed = task.sideEffect === true && !limits.readOnly && !limits.denyPlatformWrites &&
    !limits.limited && task.scopeId !== 'ws:discovery' && !payload.readOnly && !payload.previewOnly &&
    payload.recoveryMode !== 'reconcile_readonly';
  const eligible = all.filter(c => {
    const tag = desktopTag(c);
    return !tag || (desktopAllowed && tags?.includes(tag) && c.tags.includes(tag));
  });
  const selected = browserForProfile(eligible, profile);
  const configs = eligible.filter(c => !c.tags.some(browserTag) || selected.includes(c));
  if (tags?.some(browserTag)) tags.push(...selected.flatMap(c => c.tags.filter(browserTag)));
  const servers = mcps.getServersForLane('task', tags, configs);
  assertMcpNamespaces(servers);
  const desktopServers: string[] = [];
  for (const config of configs) {
    if (!config.enabled || !servers.some(s => s.name === config.name)) continue;
    if (!config.tags.some(browserTag) && config.lockKey?.trim()) keys.add(config.lockKey.trim());
    if (desktopTag(config)) {
      keys.add('desktop:default');
      desktopServers.push(config.name);
    }
  }
  let managedBrowser;
  let browserCdpUrl: string | undefined;
  for (const config of selected) {
    if (!servers.some(s => s.name === config.name)) continue;
    keys.add('browser:' + (profile || 'default'));
    if (!browserCdpUrl && config.env?.BU_CDP_URL && /^https?:\/\//i.test(config.env.BU_CDP_URL)) {
      browserCdpUrl = config.env.BU_CDP_URL;
    }
    if (profile && canAssign(config)) managedBrowser = { name: profile, server: config.name };
    else {
      const endpoint = config.env?.BU_CDP_URL || config.url;
      if (endpoint && URL.canParse(endpoint)) keys.add('browser:endpoint:' + new URL(endpoint).origin);
      if (config.lockKey) keys.add(config.lockKey);
    }
  }
  return {
    keys: [...keys].sort(), servers, trustedBrowserServers: new Set(servers.filter(s=>mcps.isTrustedReadOnlyBrowser?.(s)).map(s=>s.name.toLowerCase())),
    ...(desktopServers.length && { desktopServers }),
    ...(managedBrowser && { managedBrowser }),
    ...(browserCdpUrl && { browserCdpUrl }),
  };
}

function isMemoryMcpServer(server: AcpMcpServerConfig): boolean {
  const name = server.name.trim().toLowerCase();
  if (name === 'kith-core') return false;
  if (name === DELEGATED_MEMORY_MCP_NAME || /(?:^|[-_.:/])memory(?:$|[-_.:/])|kith[-_]?mem/i.test(name)) return true;
  if ('url' in server && typeof server.url === 'string') {
    return /\/mcp\/(?:kith\/)?memory(?:\/|$)|\/mcp\/memory\/delegated(?:\/|$)|:3195\/mcp(?:\/|$)/i.test(server.url);
  }
  return false;
}

export function buildTaskExecutionLineage(
  task: Pick<TaskRecord, 'memoryLineage' | 'capabilityCeiling'>,
  lease?: DelegatedMemoryLease,
): MemoryDelegationLineage | undefined {
  if (!lease?.active || !lease.lineage) return undefined;
  const active = sanitizeMemoryDelegationLineage(lease.lineage);
  if (!active) return undefined;
  const origin = sanitizeMemoryDelegationLineage(task.memoryLineage ?? task.capabilityCeiling?.memoryLineage);
  const parentContextId = active.parentContextId
    ?? (origin?.contextId && origin.contextId !== active.contextId ? origin.contextId : undefined);
  const parentInvocationId = active.parentInvocationId
    ?? (origin?.invocationId && origin.invocationId !== active.invocationId ? origin.invocationId : undefined);
  return sanitizeMemoryDelegationLineage({
    rootSessionId: active.rootSessionId ?? origin?.rootSessionId,
    contextId: active.contextId,
    invocationId: active.invocationId,
    parentContextId,
    parentInvocationId,
    captureRole: active.captureRole ?? 'delegate',
  });
}

export async function attachTaskMemoryDelegation(
  deps: {
    memoryDelegation?: Pick<MemoryDelegationManager, 'forkForWorkerTask'>
      & Partial<Pick<MemoryDelegationManager, 'resolveActiveParentGrantId' | 'getTaskGrantAuth'>>;
    resolveWorkId?: (slug: string) => string | undefined;
    engine: { name: string };
  },
  task: TaskRecord,
  payload: Record<string, unknown>,
  baseServers: AcpMcpServerConfig[],
  agentLabel?: string,
  signal?: AbortSignal,
): Promise<{
  mcpServers: AcpMcpServerConfig[];
  lease?: DelegatedMemoryLease;
  executionLineage?: MemoryDelegationLineage;
  delegatedAuth?: { role: 'delegated'; token: string; workSlug?: string };
  memoryAccessDenied: boolean;
  release: () => Promise<void>;
}> {
  assertMcpNamespaces(baseServers, true);
  if (baseServers.some(s => sanitizeMcpIdentifier(s.name).toLowerCase() === DELEGATED_MEMORY_MCP_NAME)) {
    throw new McpNamespaceError('任务基础挂载不能占用受控记忆租约的命名空间。');
  }
  if (!deps.memoryDelegation) return { mcpServers: baseServers, memoryAccessDenied: false, release: async () => {} };
  const scopeId = task.scopeId ?? 'main';
  const slug = parseWorkstreamScopeSlug(scopeId) ?? (typeof payload.project === 'string' && payload.project.trim() ? payload.project.trim() : undefined);
  const workId = slug ? deps.resolveWorkId?.(slug) : undefined;
  const lineage = task.memoryLineage ?? task.capabilityCeiling?.memoryLineage;
  const originKind = task.originKind ?? task.capabilityCeiling?.origin;
  const parentTaskId = task.parentTaskId ?? task.capabilityCeiling?.parentTaskId;
  const isSubtask = Boolean(parentTaskId || originKind === 'subtask');
  const hasParentHints = Boolean(isSubtask || lineage?.contextId || lineage?.invocationId || originKind === 'user_chat');
  const parentGrantId = hasParentHints
    ? deps.memoryDelegation.resolveActiveParentGrantId?.({
        parentTaskId,
        originKind,
        parentContextId: lineage?.contextId,
        parentInvocationId: lineage?.invocationId,
        scopeId,
      })
    : undefined;
  const lease = await deps.memoryDelegation.forkForWorkerTask({
    taskId: task.id,
    scopeId,
    workId,
    originKind,
    parentTaskId,
    capabilityCeiling: task.capabilityCeiling,
    agentLabel: agentLabel || deps.engine.name,
    parentGrantId,
    parentContextId: lineage?.contextId,
    parentInvocationId: lineage?.invocationId,
    signal,
  });
  if (lease.denied) {
    return {
      mcpServers: baseServers.filter((s) => !isMemoryMcpServer(s)),
      lease,
      memoryAccessDenied: true,
      release: () => lease.release(),
    };
  }
  const executionLineage = buildTaskExecutionLineage(task, lease);
  const grantAuth = deps.memoryDelegation.getTaskGrantAuth?.(task.id);
  const delegatedAuth = grantAuth?.ok ? grantAuth.auth : undefined;
  const mcpServers = lease.active && lease.mcpServer
    ? [...baseServers.filter((s) => !isMemoryMcpServer(s)), lease.mcpServer]
    : baseServers;
  try { assertMcpNamespaces(mcpServers, true); }
  catch (error) { await lease.release(); throw error; }
  return {
    mcpServers,
    lease,
    ...(executionLineage ? { executionLineage } : {}),
    ...(delegatedAuth ? { delegatedAuth } : {}),
    memoryAccessDenied: false,
    release: () => lease.release(),
  };
}

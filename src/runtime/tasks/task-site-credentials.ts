import { TASK_CREDENTIAL_ENV_BY_SITE, type TaskCredentialSiteId } from '../../contracts/site-credential-types.js';
import type { TaskRecord } from '../../contracts/types.js';
import { taskLimits } from '../permissions/permission-session.js';

const SUPPORTED_SITES = new Set<string>(Object.keys(TASK_CREDENTIAL_ENV_BY_SITE));

export function parseRequestedSiteCredentials(payload: Record<string, unknown>): TaskCredentialSiteId[] {
  const raw = payload.siteCredentials;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('payload.siteCredentials 必须是站点标识数组。');
  const out = new Set<TaskCredentialSiteId>();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error('payload.siteCredentials 包含无效站点标识。');
    }
    const id = item.trim().toLowerCase();
    if (!SUPPORTED_SITES.has(id)) {
      throw new Error(`暂不支持为任务注入站点凭据: ${id}`);
    }
    out.add(id as TaskCredentialSiteId);
  }
  return [...out];
}

export function isTaskEligibleForSiteCredentials(task: TaskRecord, payload: Record<string, unknown>): boolean {
  if (task.sideEffect !== true) return false;
  if (task.scopeId === 'ws:discovery') return false;
  if (payload.readOnly || payload.previewOnly || payload.recoveryMode === 'reconcile_readonly') return false;
  const limits = taskLimits(task);
  return !limits.readOnly && !limits.denyPlatformWrites && !limits.limited && !limits.ephemeralWorker;
}

export function buildTaskCredentialEnv(
  sites: readonly TaskCredentialSiteId[],
  getSecret: (key: string) => string | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const site of sites) {
    if (site === 'github') {
      const token = getSecret('GITHUB_TOKEN')?.trim() ?? '';
      if (!token) throw new Error('托管凭据 GITHUB_TOKEN 未配置，无法注入任务环境。');
      env[TASK_CREDENTIAL_ENV_BY_SITE.github] = token;
    }
  }
  return env;
}

export async function resolveApprovedTaskCredentialEnv(
  task: TaskRecord,
  payload: Record<string, unknown>,
  approve: (sites: string[]) => Promise<boolean>,
  resolveEnv?: (sites: readonly TaskCredentialSiteId[]) => Record<string, string>,
): Promise<Record<string, string> | undefined> {
  const requested = parseRequestedSiteCredentials(payload);
  if (requested.length === 0) return undefined;
  if (!isTaskEligibleForSiteCredentials(task, payload)) {
    throw new Error('只读或受限任务禁止注入托管站点凭据。');
  }
  if (!await approve(requested)) {
    throw new Error('受管站点凭据未获批准，未注入令牌。');
  }
  if (!resolveEnv) {
    throw new Error('托管站点凭据注入服务未配置。');
  }
  return resolveEnv(requested);
}

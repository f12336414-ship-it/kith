import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getCliProvider } from '../../contracts/cli-providers.js';
import {
  isLocalModelUrl,
  type ApiBalanceInfo,
  type ModelConnection,
  type QuotaBucketInfo,
  type QuotaGroupInfo,
} from '../../contracts/model-types.js';
import type { ConnectionQuotaProbe } from '../../contracts/runtime-ports.js';
import { buildMinimalChildEnv } from './acp/acp-launch.js';
import { createProviderProxy } from './llm/model-provider-client.js';

const execFileAsync = promisify(execFile);

const clampPct = (fraction: unknown): number => {
  const num = Number(fraction);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num * 100)));
};

function formatBucketLabel(rawWindow: unknown, rawName: unknown): { window: QuotaBucketInfo['window']; label: string } {
  const w = String(rawWindow ?? '').toLowerCase();
  const n = String(rawName ?? '');
  if (w === '5h' || /five\s*hour/i.test(n)) return { window: '5h', label: '5 小时额度' };
  if (w === 'weekly' || /weekly/i.test(n)) return { window: 'weekly', label: '每周额度' };
  return { window: 'other', label: n || w || '配额' };
}

export function parseAgyUsageJson(rawStdout: string): QuotaGroupInfo[] | null {
  const text = rawStdout.trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    if (start < 0) return null;
    try { parsed = JSON.parse(text.slice(start)); } catch { return null; }
  }
  const obj = parsed as { command?: { data?: { groups?: unknown } }; response?: unknown };
  const rawGroups = obj?.command?.data?.groups;
  if (Array.isArray(rawGroups) && rawGroups.length > 0) {
    const groups: QuotaGroupInfo[] = [];
    for (const g of rawGroups) {
      if (!g || typeof g !== 'object') continue;
      const rec = g as { name?: unknown; buckets?: unknown };
      const rawBuckets = Array.isArray(rec.buckets) ? rec.buckets : [];
      const buckets: QuotaBucketInfo[] = [];
      for (const b of rawBuckets) {
        if (!b || typeof b !== 'object') continue;
        const br = b as Record<string, unknown>;
        const { window, label } = formatBucketLabel(br.window, br.name);
        buckets.push({
          id: String(br.id ?? `${groups.length}_${buckets.length}`),
          label,
          window,
          remainingPct: clampPct(br.remaining_fraction),
          ...(typeof br.reset_time === 'string' && br.reset_time ? { resetAt: br.reset_time } : {}),
        });
      }
      if (buckets.length > 0) groups.push({ name: String(rec.name ?? '默认分组'), buckets });
    }
    if (groups.length > 0) return groups;
  }
  if (typeof obj?.response !== 'string' || !obj.response.trim()) return null;
  const byGroup = new Map<string, QuotaBucketInfo[]>();
  for (const line of obj.response.split(/\r?\n/)) {
    const [groupName, bucketName, pctText, resetAt] = line.split('\t');
    const pctNum = parseInt(String(pctText ?? '').replace('%', ''), 10);
    if (!groupName || !Number.isFinite(pctNum)) continue;
    const { window, label } = formatBucketLabel('', bucketName);
    const list = byGroup.get(groupName) ?? [];
    list.push({
      id: `${groupName}_${list.length}`,
      label,
      window,
      remainingPct: Math.max(0, Math.min(100, pctNum)),
      ...(resetAt?.trim() ? { resetAt: resetAt.trim() } : {}),
    });
    byGroup.set(groupName, list);
  }
  return byGroup.size > 0 ? [...byGroup.entries()].map(([name, buckets]) => ({ name, buckets })) : null;
}

export function parseOpenRouterCredits(json: unknown): ApiBalanceInfo | null {
  const data = (json as { data?: { total_credits?: unknown; total_usage?: unknown } } | null)?.data;
  if (!data || typeof data.total_credits !== 'number') return null;
  const limit = Number(data.total_credits);
  const used = Number(data.total_usage ?? 0);
  if (!Number.isFinite(limit) || !Number.isFinite(used)) return null;
  return {
    source: 'upstream',
    currency: 'USD',
    limit: Number(limit.toFixed(4)),
    used: Number(used.toFixed(4)),
    remaining: Number(Math.max(0, limit - used).toFixed(4)),
    note: 'OpenRouter 实时账户余额',
  };
}

export function parseDeepSeekBalance(json: unknown): ApiBalanceInfo | null {
  const infos = (json as { balance_infos?: unknown } | null)?.balance_infos;
  if (!Array.isArray(infos) || infos.length === 0) return null;
  const first = infos[0] as { currency?: unknown; total_balance?: unknown };
  const remaining = Number(first?.total_balance);
  if (!Number.isFinite(remaining)) return null;
  return {
    source: 'upstream',
    currency: String(first.currency || 'USD').toUpperCase(),
    remaining: Number(remaining.toFixed(4)),
    note: 'DeepSeek 实时账户余额',
  };
}

export function parseGatewayBilling(subJson: unknown, usageJson: unknown): ApiBalanceInfo | null {
  const sub = subJson as { hard_limit_usd?: unknown; system_hard_limit_usd?: unknown } | null;
  const rawLimit = sub?.hard_limit_usd ?? sub?.system_hard_limit_usd;
  const limit = Number(rawLimit);
  const rawTotalUsage = (usageJson as { total_usage?: unknown } | null)?.total_usage;
  if (rawTotalUsage === undefined || rawTotalUsage === null || rawTotalUsage === '') return null;
  const rawUsage = Number(rawTotalUsage);
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(rawUsage) || rawUsage < 0) return null;
  const used = rawUsage / 100;
  return {
    source: 'upstream',
    currency: 'USD',
    limit: Number(limit.toFixed(4)),
    used: Number(used.toFixed(4)),
    remaining: Number(Math.max(0, limit - used).toFixed(4)),
    note: '网关实时余额',
  };
}

async function fetchJsonSafe(url: string, apiKey: string, proxyUrl?: string): Promise<unknown | null> {
  try {
    const dispatcher = createProviderProxy(proxyUrl);
    const options: RequestInit & { dispatcher?: unknown } = {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
    };
    if (dispatcher) options.dispatcher = dispatcher;
    const res = await fetch(url, options);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function probeApiBalance(connection: Extract<ModelConnection, { kind: 'api' }>, apiKey?: string, proxyUrl?: string) {
  const fetchedAt = new Date().toISOString();
  if (isLocalModelUrl(connection.baseUrl)) {
    return { status: 'ok' as const, fetchedAt, balance: { source: 'local' as const, currency: 'USD', note: '本地模型服务（无云端计费）' } };
  }
  const parsedUrl = connection.baseUrl ? (() => { try { return new URL(connection.baseUrl); } catch { return null; } })() : null;
  const host = parsedUrl?.hostname.toLowerCase() ?? '';
  const isHttps = parsedUrl?.protocol === 'https:';
  if (apiKey && isHttps && (host === 'openrouter.ai' || host === 'api.openrouter.ai')) {
    const balance = parseOpenRouterCredits(await fetchJsonSafe('https://openrouter.ai/api/v1/credits', apiKey, proxyUrl));
    if (balance) return { status: 'ok' as const, fetchedAt, balance };
  }
  if (apiKey && isHttps && (host === 'api.deepseek.com' || host === 'deepseek.com')) {
    const balance = parseDeepSeekBalance(await fetchJsonSafe('https://api.deepseek.com/user/balance', apiKey, proxyUrl));
    if (balance) return { status: 'ok' as const, fetchedAt, balance };
  }
  if (apiKey && connection.provider === 'openai-compatible' && parsedUrl) {
    try {
      const origin = parsedUrl.origin;
      const start = new Date(Date.now() - 89 * 86_400_000).toISOString().slice(0, 10);
      const end = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const [sub, usage] = await Promise.all([
        fetchJsonSafe(`${origin}/v1/dashboard/billing/subscription`, apiKey, proxyUrl),
        fetchJsonSafe(`${origin}/v1/dashboard/billing/usage?start_date=${start}&end_date=${end}`, apiKey, proxyUrl),
      ]);
      const balance = parseGatewayBilling(sub, usage);
      if (balance) return { status: 'ok' as const, fetchedAt, balance };
    } catch {}
  }
  const note = connection.provider === 'openai-compatible'
    ? '该网关未开放余额接口，显示 Kith 本地实计金额'
    : '官方推理 Key 不开放余额接口，显示 Kith 本地实计金额';
  return { status: 'ok' as const, fetchedAt, balance: { source: 'local' as const, currency: 'USD', note } };
}

export const probeConnectionQuota: ConnectionQuotaProbe = async (connection, opts) => {
  const fetchedAt = new Date().toISOString();
  if (connection.kind === 'api') return probeApiBalance(connection, opts.apiKey, opts.proxyUrl);
  if (connection.acp.preset !== 'agy') {
    return { status: 'unsupported', fetchedAt, detail: '该 ACP 客户端未提供套餐查询，仅展示本地用量' };
  }
  const provider = getCliProvider('agy')!;
  const cmd = process.platform === 'win32' ? provider.winCmd : provider.unixCmd;
  const env = buildMinimalChildEnv(connection.acp, opts.apiKey, opts.profileHome, opts.proxyUrl);
  try {
    const { stdout } = await execFileAsync(cmd, ['usage', '--json'], { env, timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true });
    const groups = parseAgyUsageJson(String(stdout));
    if (!groups) return { status: 'error', fetchedAt, detail: 'Antigravity CLI 返回的额度格式无法解析' };
    return { status: 'ok', fetchedAt, groups };
  } catch {
    return { status: 'error', fetchedAt, detail: '无法读取 Antigravity 额度（请确认已登录且网络连通）' };
  }
};

import type { ConnectionQuotaSnapshot, ConnectionUsageStats, ModelConnection } from '../contracts/model-types.js';
import type { ConnectionQuotaProbe } from '../contracts/runtime-ports.js';

const QUOTA_TTL_MS = 120_000;
export const EMPTY_CONNECTION_USAGE: ConnectionUsageStats = {
  calls: 0, todayCalls: 0, inputTokens: 0, outputTokens: 0, todayCostUsd: 0, totalCostUsd: 0,
};

type RawQuotaSnap = Omit<ConnectionQuotaSnapshot, 'connectionId' | 'kind' | 'localUsage' | 'cooldownUntil'>;

export function decorateConnectionQuota(
  c: ModelConnection,
  raw: RawQuotaSnap,
  localUsage: ConnectionUsageStats,
  cooldownUntil?: string
): ConnectionQuotaSnapshot {
  const balance = raw.balance?.source === 'local'
    ? { ...raw.balance, used: localUsage.totalCostUsd, todayUsd: localUsage.todayCostUsd }
    : raw.balance ? { ...raw.balance, todayUsd: localUsage.todayCostUsd } : undefined;
  return { ...raw, ...(balance ? { balance } : {}), connectionId: c.id, kind: c.kind, localUsage, cooldownUntil };
}

function cacheKeyFor(c: ModelConnection): string {
  const scope = c.kind === 'acp'
    ? `${c.acp.preset}:${c.acp.profileId ?? ''}`
    : `${c.provider}:${c.baseUrl ?? ''}`;
  return `${c.id}|v${c.version}|${scope}`;
}

export class ModelQuotaCache {
  private readonly cache = new Map<string, { at: number; snap: RawQuotaSnap }>();
  private readonly inflight = new Map<string, Promise<RawQuotaSnap>>();

  constructor(private readonly probe?: ConnectionQuotaProbe) {}

  invalidate(id: string): void {
    const prefix = `${id}|`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    for (const key of this.inflight.keys()) {
      if (key.startsWith(prefix)) this.inflight.delete(key);
    }
  }

  getCached(c: ModelConnection, localUsage: ConnectionUsageStats, cooldownUntil?: string): ConnectionQuotaSnapshot | undefined {
    const hit = this.cache.get(cacheKeyFor(c));
    return hit ? decorateConnectionQuota(c, hit.snap, localUsage, cooldownUntil) : undefined;
  }

  async resolve(
    c: ModelConnection,
    opts: { missingAuth: boolean; localUsage: ConnectionUsageStats; cooldownUntil?: string; apiKey?: string; profileHome?: string; proxyUrl?: string },
    force = false
  ): Promise<ConnectionQuotaSnapshot> {
    if (opts.missingAuth) {
      return {
        connectionId: c.id, kind: c.kind, status: 'error', fetchedAt: new Date().toISOString(),
        detail: '请先完成授权后再查看额度', localUsage: opts.localUsage, cooldownUntil: opts.cooldownUntil,
      };
    }
    const key = cacheKeyFor(c);
    const cached = !force ? this.cache.get(key) : undefined;
    if (cached && Date.now() - cached.at < QUOTA_TTL_MS) {
      return decorateConnectionQuota(c, cached.snap, opts.localUsage, opts.cooldownUntil);
    }
    let pending = !force ? this.inflight.get(key) : undefined;
    if (!pending) {
      const run = this.probe
        ? this.probe(c, { apiKey: opts.apiKey, profileHome: opts.profileHome, proxyUrl: opts.proxyUrl })
        : Promise.resolve({ status: 'unsupported' as const, fetchedAt: new Date().toISOString(), detail: '未启用额度探测' });
      pending = run.then((snap) => { this.cache.set(key, { at: Date.now(), snap }); return snap; })
        .finally(() => { if (this.inflight.get(key) === pending) this.inflight.delete(key); });
      this.inflight.set(key, pending);
    }
    return decorateConnectionQuota(c, await pending, opts.localUsage, opts.cooldownUntil);
  }
}

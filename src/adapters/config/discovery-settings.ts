import {
  DEFAULT_DISCOVERY_SETTINGS,
  type DiscoverySettings,
  type DiscoverySourceConfig,
  type DiscoverySourceKind,
} from '../../contracts/discovery-types.js';

const VALID_SOURCES = new Set<DiscoverySourceKind>(['github', 'hackernews', 'rss', 'x', 'forum']);
const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function sanitizeSource(raw: unknown, idx: number): DiscoverySourceConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.source !== 'string' || !VALID_SOURCES.has(r.source as DiscoverySourceKind)) return null;
  const source = r.source as DiscoverySourceKind;
  const key = (typeof r.key === 'string' && r.key.trim() ? r.key.trim() : `${source}_${idx + 1}`).slice(0, 64);
  const url = typeof r.url === 'string' && /^https?:\/\//i.test(r.url.trim()) ? r.url.trim() : undefined;
  const query = typeof r.query === 'string' && r.query.trim() ? r.query.trim().slice(0, 240) : undefined;
  const intervalRaw = Number(r.intervalSec);
  const intervalSec = Number.isFinite(intervalRaw) && intervalRaw >= 60 ? Math.min(86_400, Math.floor(intervalRaw)) : undefined;
  const maxRaw = Number(r.maxItems);
  const maxItems = Number.isFinite(maxRaw) && maxRaw >= 1 ? Math.min(30, Math.floor(maxRaw)) : undefined;
  return {
    key,
    source,
    enabled: r.enabled !== false,
    ...(typeof r.accountScope === 'string' && r.accountScope.trim() ? { accountScope: r.accountScope.trim().slice(0, 64) } : {}),
    ...(query ? { query } : {}),
    ...(url ? { url } : {}),
    ...(intervalSec ? { intervalSec } : {}),
    ...(maxItems ? { maxItems } : {}),
  };
}

function validTimezone(raw: unknown, fallback = 'Asia/Shanghai'): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const tz = raw.trim();
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    return fallback;
  }
}

export function sanitizeDiscoverySettings(
  base: DiscoverySettings = DEFAULT_DISCOVERY_SETTINGS,
  patch?: Partial<DiscoverySettings>,
): DiscoverySettings {
  if (!patch || typeof patch !== 'object') return structuredClone(base);
  const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
  };
  const sources = Array.isArray(patch.sources)
    ? patch.sources.map(sanitizeSource).filter((s): s is DiscoverySourceConfig => Boolean(s)).slice(0, 32)
    : structuredClone(base.sources);
  const nextPrivateTarget = patch.privateShareTarget === undefined
    ? base.privateShareTarget
    : typeof patch.privateShareTarget === 'string' && patch.privateShareTarget.trim()
      ? patch.privateShareTarget.trim().slice(0, 96)
      : undefined;
  const nextCreationWs = patch.defaultCreationWorkstream === undefined
    ? base.defaultCreationWorkstream
    : typeof patch.defaultCreationWorkstream === 'string' && /^[a-z0-9][a-z0-9_-]{0,48}$/i.test(patch.defaultCreationWorkstream.trim())
      ? patch.defaultCreationWorkstream.trim().toLowerCase()
      : undefined;
  return {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : base.enabled,
    maxRoundsPerDay: num(patch.maxRoundsPerDay, base.maxRoundsPerDay, 1, 24),
    maxRoundMinutes: num(patch.maxRoundMinutes, base.maxRoundMinutes, 1, 30),
    maxScreenItemsPerRound: num(patch.maxScreenItemsPerRound, base.maxScreenItemsPerRound, 5, 100),
    maxDeepReadPerRound: num(patch.maxDeepReadPerRound, base.maxDeepReadPerRound, 1, 10),
    maxSharesPerDay: num(patch.maxSharesPerDay, base.maxSharesPerDay, 0, 20),
    quietHoursStart: typeof patch.quietHoursStart === 'string' && HHMM_RE.test(patch.quietHoursStart.trim()) ? patch.quietHoursStart.trim() : base.quietHoursStart,
    quietHoursEnd: typeof patch.quietHoursEnd === 'string' && HHMM_RE.test(patch.quietHoursEnd.trim()) ? patch.quietHoursEnd.trim() : base.quietHoursEnd,
    timezone: validTimezone(patch.timezone, base.timezone ?? 'Asia/Shanghai'),
    paidApisEnabled: patch.paidApisEnabled !== undefined ? Boolean(patch.paidApisEnabled) : base.paidApisEnabled,
    pauseCollect: patch.pauseCollect !== undefined ? Boolean(patch.pauseCollect) : base.pauseCollect,
    pauseShare: patch.pauseShare !== undefined ? Boolean(patch.pauseShare) : base.pauseShare,
    pauseCreate: patch.pauseCreate !== undefined ? Boolean(patch.pauseCreate) : base.pauseCreate,
    pausePublish: patch.pausePublish !== undefined ? Boolean(patch.pausePublish) : base.pausePublish,
    defaultCreationWorkstream: nextCreationWs,
    ...(nextPrivateTarget ? { privateShareTarget: nextPrivateTarget } : {}),
    sources,
  };
}

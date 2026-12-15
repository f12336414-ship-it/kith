import { ProxyAgent } from 'undici';
import type {
  DiscoveryCollectBatch,
  DiscoveryCollectorPort,
  DiscoverySourceConfig,
  DiscoverySourceCursorRecord,
  DiscoverySourceItemInput,
  DiscoverySourceKind,
} from '../../contracts/discovery-types.js';
import { extractTextUrls, parseFeedItems, stripHtml } from './feed-parser.js';

export interface CollectorDeps {
  fetchImpl?: typeof fetch;
  getSecret?: (key: string) => string | undefined;
  isPaidApisEnabled?: () => boolean;
  getProxyUrl?: () => string | undefined;
}

const MAX_PER_SOURCE = 30;
const TIMEOUT_MS = 10_000;
const boundMax = (cfg: DiscoverySourceConfig) => Math.min(MAX_PER_SOURCE, Math.max(1, cfg.maxItems ?? 15));

async function withProxyFetch<T>(
  deps: CollectorDeps,
  url: string,
  init: RequestInit,
  consume: (res: Response) => Promise<T>,
): Promise<T> {
  if (deps.fetchImpl) return consume(await deps.fetchImpl(url, init));
  const proxy = deps.getProxyUrl?.()?.trim();
  const dispatcher = proxy ? new ProxyAgent(proxy) : undefined;
  try {
    const reqInit: RequestInit & { dispatcher?: ProxyAgent } = dispatcher ? { ...init, dispatcher } : init;
    return await consume(await fetch(url, reqInit));
  } finally {
    await dispatcher?.close();
  }
}

export function createGithubCollector(deps: CollectorDeps = {}): DiscoveryCollectorPort {
  return {
    source: 'github',
    async collect(cfg, state): Promise<DiscoveryCollectBatch> {
      const q = cfg.query?.trim() || 'ai agent stars:>50 pushed:>2026-01-01';
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${boundMax(cfg)}`;
      const headers: Record<string, string> = { 'User-Agent': 'Kith-Discovery/1.0', Accept: 'application/vnd.github+json' };
      const token = deps.getSecret?.('GITHUB_TOKEN')?.trim();
      if (token) headers.Authorization = `Bearer ${token}`;
      if (state?.etag) headers['If-None-Match'] = state.etag;
      return withProxyFetch(deps, url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }, async (res) => {
        if (res.status === 304) return { ok: true, items: [], etag: state?.etag, cursor: state?.cursor };
        if (!res.ok) return { ok: false, items: [], error: `GitHub HTTP ${res.status}` };
        const data = await res.json() as { items?: Array<Record<string, unknown>> };
        const rows = Array.isArray(data.items) ? data.items : [];
        const items: DiscoverySourceItemInput[] = rows.map((r) => ({
          source: 'github', accountScope: cfg.accountScope || 'public', rawItemId: String(r.id),
          url: typeof r.html_url === 'string' ? r.html_url : undefined,
          title: String(r.full_name || r.name || r.id),
          author: typeof (r.owner as { login?: unknown })?.login === 'string' ? String((r.owner as { login: string }).login) : undefined,
          summary: String(r.description || r.full_name || ''),
          topics: Array.isArray(r.topics) ? r.topics.filter((t): t is string => typeof t === 'string') : [],
          publishedAt: typeof r.pushed_at === 'string' ? r.pushed_at : typeof r.updated_at === 'string' ? r.updated_at : undefined,
          rawPayload: { id: r.id, stars: r.stargazers_count, language: r.language, fullName: r.full_name },
        }));
        const latestPush = items.map((i) => i.publishedAt).filter(Boolean).sort().at(-1) ?? state?.cursor;
        return { ok: true, items, cursor: latestPush, etag: res.headers.get('etag') ?? state?.etag };
      });
    },
  };
}

export function createHackerNewsCollector(deps: CollectorDeps = {}): DiscoveryCollectorPort {
  return {
    source: 'hackernews',
    async collect(cfg, state): Promise<DiscoveryCollectBatch> {
      const feed = ['topstories', 'newstories', 'showstories', 'beststories'].includes(cfg.query ?? '') ? cfg.query! : 'showstories';
      const list = await withProxyFetch(deps, `https://hacker-news.firebaseio.com/v0/${feed}.json`, { signal: AbortSignal.timeout(TIMEOUT_MS) }, async (res) => (
        res.ok ? { ok: true as const, ids: ((await res.json()) as number[]).filter((n) => typeof n === 'number').slice(0, boundMax(cfg)) } : { ok: false as const, status: res.status }
      ));
      if (!list.ok) return { ok: false, items: [], error: `HN list HTTP ${list.status}` };
      const lastId = Number(state?.cursor ?? 0);
      const targetIds = feed === 'newstories' && Number.isFinite(lastId) && lastId > 0 ? list.ids.filter((id) => id > lastId) : list.ids;
      const settled = await Promise.allSettled(
        targetIds.map((id) => withProxyFetch(deps, `https://hacker-news.firebaseio.com/v0/item/${id}.json`, { signal: AbortSignal.timeout(TIMEOUT_MS) }, async (itemRes) => {
          if (!itemRes.ok) throw new Error(`HN item ${id} HTTP ${itemRes.status}`);
          return itemRes.json() as Promise<Record<string, unknown>>;
        })),
      );
      const items: DiscoverySourceItemInput[] = [];
      let maxSeen = lastId;
      for (const s of settled) {
        if (s.status !== 'fulfilled' || !s.value || s.value.dead || s.value.deleted) continue;
        const r = s.value;
        const numId = Number(r.id);
        if (Number.isFinite(numId) && numId > maxSeen) maxSeen = numId;
        const hnUrl = `https://news.ycombinator.com/item?id=${numId}`;
        const extUrl = typeof r.url === 'string' && r.url.trim() ? r.url.trim() : undefined;
        const summary = typeof r.text === 'string' ? stripHtml(r.text) : String(r.title || hnUrl);
        items.push({
          source: 'hackernews', accountScope: cfg.accountScope || 'public', rawItemId: String(numId),
          url: extUrl ?? hnUrl, outboundUrls: [hnUrl, ...(extUrl ? [extUrl] : []), ...extractTextUrls(typeof r.text === 'string' ? r.text : '')],
          title: String(r.title || `HN #${numId}`), author: typeof r.by === 'string' ? r.by : undefined,
          summary, publishedAt: typeof r.time === 'number' ? new Date(r.time * 1000).toISOString() : undefined, rawPayload: r,
        });
      }
      return { ok: true, items, cursor: maxSeen > 0 ? String(maxSeen) : state?.cursor };
    },
  };
}

export function createRssCollector(deps: CollectorDeps = {}): DiscoveryCollectorPort {
  return {
    source: 'rss',
    async collect(cfg, state): Promise<DiscoveryCollectBatch> {
      const feedUrl = cfg.url?.trim() || cfg.query?.trim();
      if (!feedUrl) return { ok: false, items: [], error: 'RSS/Forum source missing url' };
      const headers: Record<string, string> = { 'User-Agent': 'Kith-Discovery/1.0' };
      if (state?.etag) headers['If-None-Match'] = state.etag;
      return withProxyFetch(deps, feedUrl, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }, async (res) => {
        if (res.status === 304) return { ok: true, items: [], etag: state?.etag, cursor: state?.cursor };
        if (!res.ok) return { ok: false, items: [], error: `Feed HTTP ${res.status}` };
        const parsed = parseFeedItems(await res.text(), feedUrl).slice(0, boundMax(cfg));
        const items: DiscoverySourceItemInput[] = parsed.map((p) => ({
          source: cfg.source, accountScope: cfg.accountScope || 'public', rawItemId: p.id,
          url: p.url, outboundUrls: p.outboundUrls, title: p.title, author: p.author,
          summary: p.summary, publishedAt: p.publishedAt, rawPayload: p.raw,
        }));
        return { ok: true, items, etag: res.headers.get('etag') ?? state?.etag, cursor: items[0]?.publishedAt ?? state?.cursor };
      });
    },
  };
}

export function createXReadOnlyCollector(deps: CollectorDeps = {}): DiscoveryCollectorPort {
  return {
    source: 'x',
    async collect(cfg, state): Promise<DiscoveryCollectBatch> {
      if (!deps.isPaidApisEnabled?.()) {
        return { ok: true, items: [], gap: 'X 公开搜索接口默认关闭（paidApisEnabled=false），已跳过并保持其他来源正常采集' };
      }
      const token = deps.getSecret?.('X_BEARER_TOKEN')?.trim();
      if (!token) return { ok: true, items: [], gap: '缺少 X_BEARER_TOKEN 只读凭据，已记录缺口并跳过 X 采集' };
      const q = cfg.query?.trim() || 'ai agent -is:retweet lang:en';
      const params = new URLSearchParams({
        query: q, max_results: String(Math.min(25, Math.max(10, boundMax(cfg)))),
        'tweet.fields': 'created_at,author_id,entities',
        ...(state?.cursor ? { since_id: state.cursor } : {}),
      });
      return withProxyFetch(deps, `https://api.x.com/2/tweets/search/recent?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Kith-Discovery/1.0' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }, async (res) => {
        if (!res.ok) return { ok: false, items: [], error: `X Search HTTP ${res.status}` };
        const json = await res.json() as { data?: Array<Record<string, unknown>>; meta?: { newest_id?: string } };
        const rows = Array.isArray(json.data) ? json.data : [];
        const items: DiscoverySourceItemInput[] = rows.map((r) => {
          const urls = Array.isArray((r.entities as { urls?: unknown[] })?.urls)
            ? (r.entities as { urls: Array<{ expanded_url?: string }> }).urls.map((u) => u.expanded_url).filter((u): u is string => Boolean(u))
            : [];
          const text = String(r.text || '');
          const id = String(r.id);
          return {
            source: 'x', accountScope: cfg.accountScope || 'public', rawItemId: id,
            url: `https://x.com/i/web/status/${id}`, outboundUrls: [...urls, ...extractTextUrls(text)],
            title: text.split(/\r?\n/)[0].slice(0, 120) || `X #${id}`,
            author: typeof r.author_id === 'string' ? r.author_id : undefined,
            summary: text, publishedAt: typeof r.created_at === 'string' ? r.created_at : undefined, rawPayload: r,
          };
        });
        return { ok: true, items, cursor: json.meta?.newest_id ?? state?.cursor };
      });
    },
  };
}

export function createDefaultDiscoveryCollectors(deps: CollectorDeps = {}): Record<DiscoverySourceKind, DiscoveryCollectorPort> {
  const rss = createRssCollector(deps);
  return {
    github: createGithubCollector(deps),
    hackernews: createHackerNewsCollector(deps),
    rss,
    forum: rss,
    x: createXReadOnlyCollector(deps),
  };
}

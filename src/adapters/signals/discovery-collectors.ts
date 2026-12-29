import {proxyDriverOptions} from '../../contracts/configured-proxy.js';
import { ProxyAgent } from 'undici';
import type { DiscoveryCollectorPort } from '../../contracts/discovery-repo.js';
import type {
  DiscoveryCollectBatch,
  DiscoverySourceConfig,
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
const MAX_X_PAGES = 5;
const boundMax = (cfg: DiscoverySourceConfig) => Math.min(MAX_PER_SOURCE, Math.max(1, cfg.maxItems ?? 15));

async function withProxyFetch<T>(
  deps: CollectorDeps,
  url: string,
  init: RequestInit,
  consume: (res: Response) => Promise<T>,
): Promise<T> {
  if (deps.fetchImpl) return consume(await deps.fetchImpl(url, init));
  const proxy = deps.getProxyUrl?.()?.trim();
  const dispatcher = proxy ? new ProxyAgent(proxyDriverOptions(proxy)) : undefined;
  try {
    const reqInit: RequestInit & { dispatcher?: ProxyAgent } = dispatcher ? { ...init, dispatcher } : init;
    return await consume(await fetch(url, reqInit));
  } finally {
    await dispatcher?.close();
  }
}

function isPublicGithubRepo(r: Record<string, unknown>, hasToken: boolean): boolean {
  if (r.private === true) return false;
  if (r.visibility !== undefined && String(r.visibility).toLowerCase() !== 'public') return false;
  if (hasToken && r.private !== false && String(r.visibility ?? '').toLowerCase() !== 'public') return false;
  return true;
}

function createGithubCollector(deps: CollectorDeps = {}): DiscoveryCollectorPort {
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
        const rows = (Array.isArray(data.items) ? data.items : []).filter((r) => isPublicGithubRepo(r, Boolean(token)));
        const items: DiscoverySourceItemInput[] = rows.map((r) => ({
          source: 'github', accountScope: cfg.accountScope || 'public', rawItemId: String(r.id),
          url: typeof r.html_url === 'string' ? r.html_url : undefined,
          title: String(r.full_name || r.name || r.id),
          author: typeof (r.owner as { login?: unknown })?.login === 'string' ? String((r.owner as { login: string }).login) : undefined,
          summary: String(r.description || r.full_name || ''),
          topics: Array.isArray(r.topics) ? r.topics.filter((t): t is string => typeof t === 'string') : [],
          publishedAt: typeof r.pushed_at === 'string' ? r.pushed_at : typeof r.updated_at === 'string' ? r.updated_at : undefined,
          rawPayload: { id: r.id, stars: r.stargazers_count, language: r.language, fullName: r.full_name, visibility: r.visibility ?? 'public' },
        }));
        const latestPush = items.map((i) => i.publishedAt).filter(Boolean).sort().at(-1) ?? state?.cursor;
        return { ok: true, items, cursor: latestPush, etag: res.headers.get('etag') ?? state?.etag };
      });
    },
  };
}

function createHackerNewsCollector(deps: CollectorDeps = {}): DiscoveryCollectorPort {
  return {
    source: 'hackernews',
    async collect(cfg, state): Promise<DiscoveryCollectBatch> {
      const feed = ['topstories', 'newstories', 'showstories', 'beststories'].includes(cfg.query ?? '') ? cfg.query! : 'showstories';
      const list = await withProxyFetch(deps, `https://hacker-news.firebaseio.com/v0/${feed}.json`, { signal: AbortSignal.timeout(TIMEOUT_MS) }, async (res) => (
        res.ok ? { ok: true as const, ids: ((await res.json()) as number[]).filter((n) => typeof n === 'number').slice(0, boundMax(cfg)) } : { ok: false as const, status: res.status }
      ));
      if (!list.ok) return { ok: false, items: [], error: `HN list HTTP ${list.status}` };
      const lastId = Number(state?.cursor ?? 0);
      const prevGaps = (state?.gaps ?? []).map((g) => Number(g)).filter((n) => Number.isFinite(n) && n > 0);
      const freshIds = feed === 'newstories' && Number.isFinite(lastId) && lastId > 0 ? list.ids.filter((id) => id > lastId) : list.ids;
      const targetIds = [...new Set([...prevGaps, ...freshIds])];
      const settled = await Promise.allSettled(
        targetIds.map((id) => withProxyFetch(deps, `https://hacker-news.firebaseio.com/v0/item/${id}.json`, { signal: AbortSignal.timeout(TIMEOUT_MS) }, async (itemRes) => {
          if (!itemRes.ok) throw new Error(`HN item ${id} HTTP ${itemRes.status}`);
          return itemRes.json() as Promise<Record<string, unknown> | null>;
        })),
      );
      const items: DiscoverySourceItemInput[] = [];
      const succeededIds: number[] = [];
      const failedIds: number[] = [];
      for (let i = 0; i < targetIds.length; i++) {
        const s = settled[i];
        if (s.status !== 'fulfilled') {
          failedIds.push(targetIds[i]);
          continue;
        }
        succeededIds.push(targetIds[i]);
        const r = s.value;
        if (!r || r.dead || r.deleted) continue;
        const numId = Number(r.id);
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
      if (targetIds.length > 0 && failedIds.length === targetIds.length) {
        return { ok: false, items: [], gaps: failedIds.slice(0, 50).map(String), error: `HN 全部 ${failedIds.length} 条抓取失败` };
      }
      // Advance continuous watermark only below the smallest pending gap ID.
      const minGap = failedIds.length > 0 ? Math.min(...failedIds) : Infinity;
      let safeCursor = Number.isFinite(lastId) ? lastId : 0;
      for (const id of succeededIds) {
        if (id < minGap && id > safeCursor) safeCursor = id;
      }
      const persistedGaps = failedIds.slice(0, 50).map(String);
      return {
        ok: true, items,
        cursor: safeCursor > 0 ? String(safeCursor) : state?.cursor,
        gaps: persistedGaps,
        ...(persistedGaps.length ? { gap: `HN 条目 ${persistedGaps.slice(0, 5).join(',')} 暂缺，已保留待补抓` } : {}),
      };
    },
  };
}

function createRssCollector(deps: CollectorDeps = {}): DiscoveryCollectorPort {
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
        const seen = new Set<string>();
        const items: DiscoverySourceItemInput[] = [];
        for (const p of parsed) {
          const dedupeKey = `${p.id}::${p.url ?? ''}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          items.push({
            source: cfg.source, accountScope: cfg.accountScope || 'public', rawItemId: p.id,
            url: p.url, outboundUrls: p.outboundUrls, title: p.title, author: p.author,
            summary: p.summary, publishedAt: p.publishedAt, rawPayload: p.raw,
          });
        }
        return { ok: true, items, etag: res.headers.get('etag') ?? state?.etag, cursor: items[0]?.publishedAt ?? state?.cursor };
      });
    },
  };
}

function parseXPagination(raw?: string): { nextToken?: string; anchorSinceId?: string; pendingNewestId?: string } {
  if (!raw) return {};
  try { return JSON.parse(raw) as { nextToken?: string; anchorSinceId?: string; pendingNewestId?: string }; }
  catch { return {}; }
}

function createXReadOnlyCollector(deps: CollectorDeps = {}): DiscoveryCollectorPort {
  return {
    source: 'x',
    async collect(cfg, state): Promise<DiscoveryCollectBatch> {
      if (!deps.isPaidApisEnabled?.()) {
        return { ok: true, skipped: true, items: [], gap: 'X 公开搜索接口默认关闭（paidApisEnabled=false），已跳过并记录缺口' };
      }
      const token = deps.getSecret?.('X_BEARER_TOKEN')?.trim();
      if (!token) return { ok: true, skipped: true, items: [], gap: '缺少 X_BEARER_TOKEN 只读凭据，已跳过并记录缺口' };
      const q = cfg.query?.trim() || 'ai agent -is:retweet lang:en';
      const savedPage = parseXPagination(state?.paginationJson);
      const anchorSinceId = savedPage.anchorSinceId ?? state?.cursor;
      let nextToken = savedPage.nextToken;
      let pendingNewestId = savedPage.pendingNewestId;
      const items: DiscoverySourceItemInput[] = [];

      for (let page = 0; page < MAX_X_PAGES; page++) {
        const params = new URLSearchParams({
          query: q, max_results: String(Math.min(25, Math.max(10, boundMax(cfg)))),
          'tweet.fields': 'created_at,author_id,entities',
          ...(anchorSinceId ? { since_id: anchorSinceId } : {}),
          ...(nextToken ? { pagination_token: nextToken } : {}),
        });
        const pageRes = await withProxyFetch(deps, `https://api.x.com/2/tweets/search/recent?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Kith-Discovery/1.0' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }, async (res) => {
          if (!res.ok) return { ok: false as const, status: res.status };
          const json = await res.json() as { data?: Array<Record<string, unknown>>; meta?: { newest_id?: string; next_token?: string } };
          return { ok: true as const, json };
        });
        if (!pageRes.ok) {
          if (items.length === 0) return { ok: false, items: [], error: `X Search HTTP ${pageRes.status}` };
          const pageState = JSON.stringify({ nextToken, anchorSinceId, pendingNewestId });
          return {
            ok: true, items, cursor: anchorSinceId, paginationJson: pageState,
            gap: `X 分页中断 (HTTP ${pageRes.status})，已保留断点，未提前推进游标`,
          };
        }
        const rows = Array.isArray(pageRes.json.data) ? pageRes.json.data : [];
        if (!pendingNewestId && pageRes.json.meta?.newest_id) pendingNewestId = pageRes.json.meta.newest_id;
        for (const r of rows) {
          const urls = Array.isArray((r.entities as { urls?: unknown[] })?.urls)
            ? (r.entities as { urls: Array<{ expanded_url?: string }> }).urls.map((u) => u.expanded_url).filter((u): u is string => Boolean(u))
            : [];
          const text = String(r.text || '');
          const id = String(r.id);
          items.push({
            source: 'x', accountScope: cfg.accountScope || 'public', rawItemId: id,
            url: `https://x.com/i/web/status/${id}`, outboundUrls: [...urls, ...extractTextUrls(text)],
            title: text.split(/\r?\n/)[0].slice(0, 120) || `X #${id}`,
            author: typeof r.author_id === 'string' ? r.author_id : undefined,
            summary: text, publishedAt: typeof r.created_at === 'string' ? r.created_at : undefined, rawPayload: r,
          });
        }
        nextToken = pageRes.json.meta?.next_token;
        if (!nextToken) break;
      }

      if (nextToken) {
        const pageState = JSON.stringify({ nextToken, anchorSinceId, pendingNewestId });
        return { ok: true, items, cursor: anchorSinceId, paginationJson: pageState, gap: 'X 分页上限到达，下轮继续剩余页' };
      }
      return { ok: true, items, cursor: pendingNewestId ?? anchorSinceId };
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

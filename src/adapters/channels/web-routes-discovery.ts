import type {
  DiscoveryDetail,
  DiscoveryRecord,
  DiscoverySettings,
  DiscoverySourceCursorRecord,
  DiscoveryStatus,
} from '../../contracts/discovery-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface DiscoveryRoutesDeps {
  getSettings(): DiscoverySettings;
  listDiscoveries(query?: { status?: DiscoveryStatus; limit?: number }): DiscoveryRecord[];
  getDiscovery(id: string): DiscoveryDetail | null;
  listCursors(): DiscoverySourceCursorRecord[];
  collectDueSources(nowMs?: number, sourceKey?: string): Promise<unknown>;
}

const VALID_STATUSES = new Set<DiscoveryStatus>(['candidate', 'researching', 'ready', 'shared', 'archived', 'dismissed']);

export function createDiscoveryRoutes(deps: DiscoveryRoutesDeps): WebRouteModule {
  return {
    name: 'discovery',
    async handle({ method, url, readJson, sendJson }) {
      const p = url.pathname;
      if (p === '/api/discovery' && method === 'GET') {
        const rawStatus = url.searchParams.get('status') ?? undefined;
        if (rawStatus && !VALID_STATUSES.has(rawStatus as DiscoveryStatus)) {
          throw new HttpError(400, 'Invalid discovery status');
        }
        const limitRaw = Number(url.searchParams.get('limit') ?? 30);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 30;
        sendJson(200, {
          items: deps.listDiscoveries({ status: rawStatus as DiscoveryStatus | undefined, limit }),
          cursors: deps.listCursors(),
          settings: deps.getSettings(),
        });
        return true;
      }

      if (p === '/api/discovery/collect' && method === 'POST') {
        const body = await readJson();
        const sourceKey = typeof body.sourceKey === 'string' && body.sourceKey.trim() ? body.sourceKey.trim() : undefined;
        const results = await deps.collectDueSources(Date.now(), sourceKey);
        sendJson(200, { ok: true, results });
        return true;
      }

      const detailMatch = /^\/api\/discovery\/([^/]+)$/.exec(p);
      if (method === 'GET' && detailMatch) {
        const id = decodePathParam(detailMatch[1]);
        const detail = deps.getDiscovery(id);
        if (!detail) throw new HttpError(404, 'Discovery not found');
        sendJson(200, detail);
        return true;
      }
      return false;
    },
  };
}

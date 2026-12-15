import type {
  DiscoveryDetail,
  DiscoveryFeedbackKind,
  DiscoveryRecord,
  DiscoverySettings,
  DiscoverySourceCursorRecord,
  DiscoveryStatus,
  ShareTargetInfo,
} from '../../contracts/discovery-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface DiscoveryRoutesDeps {
  getSettings(): DiscoverySettings;
  updateSettings?(patch: Partial<DiscoverySettings>): DiscoverySettings;
  listDiscoveries(query?: { status?: DiscoveryStatus; limit?: number }): DiscoveryRecord[];
  getDiscovery(id: string): DiscoveryDetail | null;
  listCursors(): DiscoverySourceCursorRecord[];
  listShareTargets?(): ShareTargetInfo[];
  collectDueSources(nowMs?: number, target?: string | { sourceKey?: string; force?: boolean }): Promise<unknown>;
  deliverSelectedShares?(nowMs?: number): Promise<unknown>;
  applyFeedback?(input: { discoveryId?: string; kind: DiscoveryFeedbackKind; note?: string; sourceKey?: string }): unknown;
  handoffToCreation?(input: { discoveryId: string; targetSlug?: string; angleKey?: string; customAngle?: string; clientKey?: string }): unknown;
  reviewCreationDelivery?(input: { deliveryId: string; action: 'select' | 'revise' | 'reject'; reason?: string; expectedSha256?: string; clientKey?: string }): unknown;
}

const VALID_STATUSES = new Set<DiscoveryStatus>(['candidate', 'researching', 'ready', 'shared', 'archived', 'dismissed']);
const VALID_FEEDBACK = new Set<DiscoveryFeedbackKind>([
  'more', 'less', 'bookmark', 'dismiss', 'block_source', 'dig_deeper', 'make_video', 'followup',
]);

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
          shareTargets: deps.listShareTargets?.() ?? [],
        });
        return true;
      }

      if (p === '/api/discovery/settings' && method === 'PUT') {
        if (!deps.updateSettings) throw new HttpError(404, 'Settings update unavailable');
        const body = await readJson();
        const settings = deps.updateSettings(body as Partial<DiscoverySettings>);
        sendJson(200, { ok: true, settings });
        return true;
      }

      if (p === '/api/discovery/collect' && method === 'POST') {
        const body = await readJson();
        const sourceKey = typeof body.sourceKey === 'string' && body.sourceKey.trim() ? body.sourceKey.trim() : undefined;
        const results = await deps.collectDueSources(Date.now(), { sourceKey, force: body.force !== false });
        sendJson(200, { ok: true, results });
        return true;
      }

      if (p === '/api/discovery/share' && method === 'POST') {
        const result = await deps.deliverSelectedShares?.(Date.now()) ?? { shared: [] };
        sendJson(200, { ok: true, result });
        return true;
      }

      const reviewMatch = /^\/api\/discovery\/deliveries\/([^/]+)\/review$/.exec(p);
      if (reviewMatch && method === 'POST') {
        if (!deps.reviewCreationDelivery) throw new HttpError(404, 'Review handler unavailable');
        const deliveryId = decodePathParam(reviewMatch[1]);
        const body = await readJson();
        const action = typeof body.action === 'string' ? body.action : '';
        if (!['select', 'revise', 'reject'].includes(action)) throw new HttpError(400, 'Invalid review action');
        try {
          const res = deps.reviewCreationDelivery({
            deliveryId, action: action as 'select' | 'revise' | 'reject',
            reason: typeof body.reason === 'string' ? body.reason : undefined,
            expectedSha256: typeof body.expectedSha256 === 'string' ? body.expectedSha256 : undefined,
            clientKey: typeof body.clientKey === 'string' ? body.clientKey : undefined,
          });
          sendJson(200, { ok: true, ...(typeof res === 'object' && res ? res : {}) });
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === 'PREVIEW_MISMATCH' || code === 'CONFLICT') throw new HttpError(409, (err as Error).message);
          if (code === 'REASON_REQUIRED' || code === 'TARGET_WORKSTREAM_REQUIRED') throw new HttpError(400, (err as Error).message);
          if (/not found/i.test(err instanceof Error ? err.message : '')) throw new HttpError(404, (err as Error).message);
          throw err;
        }
        return true;
      }

      const createMatch = /^\/api\/discovery\/([^/]+)\/create$/.exec(p);
      if (createMatch && method === 'POST') {
        if (!deps.handoffToCreation) throw new HttpError(404, 'Creation handler unavailable');
        const discoveryId = decodePathParam(createMatch[1]);
        const body = await readJson();
        try {
          const res = deps.handoffToCreation({
            discoveryId,
            targetSlug: typeof body.targetSlug === 'string' ? body.targetSlug : undefined,
            angleKey: typeof body.angleKey === 'string' ? body.angleKey : undefined,
            customAngle: typeof body.customAngle === 'string' ? body.customAngle : undefined,
            clientKey: typeof body.clientKey === 'string' ? body.clientKey : undefined,
          });
          sendJson(200, { ok: true, ...(typeof res === 'object' && res ? res : {}) });
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === 'TARGET_WORKSTREAM_REQUIRED') throw new HttpError(400, (err as Error).message);
          if (code === 'CONFLICT' || code === 'CREATION_PAUSED') throw new HttpError(409, (err as Error).message);
          if (/not found/i.test(err instanceof Error ? err.message : '')) throw new HttpError(404, (err as Error).message);
          throw err;
        }
        return true;
      }

      const fbMatch = /^\/api\/discovery\/([^/]+)\/feedback$/.exec(p);
      if (fbMatch && method === 'POST') {
        if (!deps.applyFeedback) throw new HttpError(404, 'Feedback handler unavailable');
        const id = decodePathParam(fbMatch[1]);
        const body = await readJson();
        const kind = typeof body.kind === 'string' ? body.kind as DiscoveryFeedbackKind : undefined;
        if (!kind || !VALID_FEEDBACK.has(kind)) throw new HttpError(400, 'Invalid feedback kind');
        const note = typeof body.note === 'string' ? body.note.slice(0, 200) : undefined;
        const sourceKey = typeof body.sourceKey === 'string' ? body.sourceKey.slice(0, 80) : undefined;
        const res = deps.applyFeedback({ discoveryId: id, kind, note, sourceKey });
        sendJson(200, { ok: true, ...(typeof res === 'object' && res ? res : { result: res }) });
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

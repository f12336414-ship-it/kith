// Human-only management plane for controlled CSDN mandates. Never registered as an agent tool.
import { randomUUID } from 'node:crypto';
import type { CsdnMandateManagement, CsdnMandateSpec } from '../../contracts/csdn-mandates.js';
import type { ExternalActionRepo } from '../../contracts/external-action-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface CsdnMandateManagementDeps {
  store: CsdnMandateManagement;
  actions: Pick<ExternalActionRepo, 'getById' | 'listRecent' | 'finish'>;
  scopeAvailable(scopeId: string): boolean;
  now?: () => number;
}

const BASE = '/api/csdn-mandates';
const DRAFT_TTL = 5 * 60_000;
const DRAFT_KEYS = new Set([
  'goal', 'scopeId', 'account', 'operations', 'expiresAt', 'dailyLimit',
  'timeZone', 'weekdays', 'startMinute', 'endMinute', 'allowedCategories', 'maxTitleLength', 'softCriteria',
]);

function exactKeys(body: Record<string, unknown>, keys: Set<string>): void {
  if (Object.keys(body).some((k) => !keys.has(k))) {
    throw new HttpError(400, '未知的字段；请重新生成 CSDN 授权预览。');
  }
}

export function createCsdnMandateRoutes(d: CsdnMandateManagementDeps): WebRouteModule {
  const now = d.now ?? Date.now;
  const previews = new Map<string, { token: string; spec: CsdnMandateSpec; deadline: number }>();

  return {
    name: 'csdn-mandates',
    async handle(ctx) {
      const { method, url, readJson, sendJson, ownerSessionKey: owner } = ctx;
      const p = url.pathname;
      if (p !== BASE && !p.startsWith(BASE + '/')) return false;
      if (!ctx.authenticated || !owner) throw new HttpError(403, '仅已配对的本机浏览器可管理 CSDN 业务委托。');
      ctx.res.setHeader('Cache-Control', 'no-store');

      if (p === BASE && method === 'GET') {
        const unresolved = d.actions
          .listRecent({ platform: 'csdn', status: 'uncertain', limit: 100 })
          .filter((row) => row.taskId)
          .map(({ id, taskId, scopeId, account, actionType, title, updatedAt }) => ({
            id, taskId, scopeId, account, actionType, title, updatedAt,
          }));
        sendJson(200, { mandates: d.store.list(), unresolved });
        return true;
      }

      if (p === BASE + '/preview' && method === 'POST') {
        const body = await readJson(16_384);
        exactKeys(body, DRAFT_KEYS);
        let spec: CsdnMandateSpec;
        try {
          spec = d.store.preview(body, new Date(now()));
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : 'CSDN 委托条件无效。');
        }
        if (!d.scopeAvailable(spec.scopeId)) throw new HttpError(400, '请选择有效的工作范围。');
        const t = now();
        for (const [k, snap] of previews) if (snap.deadline <= t) previews.delete(k);
        const snapshot = { token: randomUUID(), spec, deadline: Math.min(t + DRAFT_TTL, Date.parse(spec.expiresAt)) };
        previews.set(owner, snapshot);
        sendJson(200, { previewId: snapshot.token, validUntil: new Date(snapshot.deadline).toISOString(), spec });
        return true;
      }

      if (p === BASE + '/issue' && method === 'POST') {
        const body = await readJson(1024);
        exactKeys(body, new Set(['previewId']));
        const snapshot = previews.get(owner);
        if (!snapshot || snapshot.token !== body.previewId || snapshot.deadline <= now()) {
          throw new HttpError(409, '预览已失效或不属于当前会话，请重新核对。');
        }
        previews.delete(owner);
        if (!d.scopeAvailable(snapshot.spec.scopeId)) throw new HttpError(409, '委托范围已变更，请重新预览。');
        try {
          const mandate = d.store.issue(snapshot.spec, 'owner-web:csdn-issue:' + snapshot.token);
          sendJson(201, { mandate });
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : '无法签发 CSDN 委托。');
        }
        return true;
      }

      const revokeMatch = /^\/api\/csdn-mandates\/([^/]+)\/revoke$/.exec(p);
      if (revokeMatch && method === 'POST') {
        const body = await readJson(1024);
        exactKeys(body, new Set(['expectedVersion']));
        if (typeof body.expectedVersion !== 'number' || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion <= 0) {
          throw new HttpError(400, '必须指定当前委托版本。');
        }
        try {
          const mandate = d.store.revoke(decodePathParam(revokeMatch[1]), body.expectedVersion, 'owner-web:csdn-revoke:' + randomUUID());
          sendJson(200, { mandate });
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : 'CSDN 委托已变更，请刷新。');
        }
        return true;
      }

      throw new HttpError(404, '未找到 CSDN 委托操作。');
    },
  };
}

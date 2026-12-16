import type { MissionDetailRecord, MissionRecord, PromoteTempRoleInput, PromoteTempRoleResult, TempRoleStatsRecord } from '../../contracts/mission-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface MissionRoutesDeps {
  listMissions(limit?: number): MissionRecord[];
  getMissionDetail(missionId: string): MissionDetailRecord | null;
  cancelMission(missionId: string, reason?: string): Promise<MissionRecord | null>;
  retryNode(missionId: string, nodeId: string): MissionDetailRecord | null;
  listTempRoleCandidates(): TempRoleStatsRecord[];
  promoteTempRole(input: PromoteTempRoleInput): PromoteTempRoleResult;
}

export function createMissionRoutes(deps: MissionRoutesDeps): WebRouteModule {
  return {
    name: 'missions',
    async handle({ method, url, readJson, sendJson }) {
      const p = url.pathname;
      if (method === 'GET' && p === '/api/missions') {
        const rawLimit = Number(url.searchParams.get('limit') ?? 30);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 30;
        const missions = deps.listMissions(limit).map((m) => deps.getMissionDetail(m.id) ?? { mission: m, nodes: [] });
        sendJson(200, { missions, tempRoles: deps.listTempRoleCandidates() });
        return true;
      }

      const detailMatch = /^\/api\/missions\/([^/]+)$/.exec(p);
      if (method === 'GET' && detailMatch) {
        const detail = deps.getMissionDetail(decodePathParam(detailMatch[1]));
        if (!detail) throw new HttpError(404, 'Mission not found');
        sendJson(200, detail);
        return true;
      }

      const cancelMatch = /^\/api\/missions\/([^/]+)\/cancel$/.exec(p);
      if (method === 'POST' && cancelMatch) {
        const body = (await readJson().catch(() => ({}))) as Record<string, unknown>;
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
        const updated = await deps.cancelMission(decodePathParam(cancelMatch[1]), reason);
        if (!updated) throw new HttpError(404, 'Mission not found');
        sendJson(200, { mission: updated });
        return true;
      }

      const retryMatch = /^\/api\/missions\/([^/]+)\/nodes\/([^/]+)\/retry$/.exec(p);
      if (method === 'POST' && retryMatch) {
        try {
          const detail = deps.retryNode(decodePathParam(retryMatch[1]), decodePathParam(retryMatch[2]));
          if (!detail) throw new HttpError(404, 'Mission not found');
          sendJson(200, detail);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        return true;
      }

      const promoteMatch = /^\/api\/missions\/temp-roles\/([^/]+)\/promote$/.exec(p);
      if (method === 'POST' && promoteMatch) {
        const roleSlug = decodePathParam(promoteMatch[1]);
        const body = (await readJson().catch(() => ({}))) as Record<string, unknown>;
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : roleSlug;
        const goal = typeof body.goal === 'string' && body.goal.trim() ? body.goal.trim() : `由外包角色 ${roleSlug} 转正，负责同类专项调研与交付（草稿模式起步）`;
        try {
          const result = deps.promoteTempRole({
            roleSlug,
            title,
            targetSlug: typeof body.targetSlug === 'string' ? body.targetSlug : undefined,
            goal,
            nextStep: typeof body.nextStep === 'string' ? body.nextStep : undefined,
            cadence: typeof body.cadence === 'string' ? body.cadence : undefined,
            sop: typeof body.sop === 'string' ? body.sop : undefined,
          });
          sendJson(200, result);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        return true;
      }

      return false;
    },
  };
}

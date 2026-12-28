import type { MissionDetailRecord, MissionRecord, PromoteTempRoleInput, PromoteTempRoleResult, TempRoleStatsRecord } from '../../contracts/mission-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface MissionRoutesDeps {
  listMissions(limit?: number): MissionRecord[];
  getMissionDetail(missionId: string): MissionDetailRecord | null;
  cancelMission(missionId: string, reason?: string): Promise<MissionRecord | null>;
  retryNode(missionId: string, nodeId: string): MissionDetailRecord | null;
  reviewNode?(missionId: string, nodeId: string): MissionDetailRecord | null;
  listTempRoleCandidates(): TempRoleStatsRecord[];
  promoteTempRole(input: PromoteTempRoleInput): PromoteTempRoleResult;
}

function optionalBoundedString(val: unknown, maxLen: number, label: string): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'string') throw new HttpError(400, `${label} must be a string`);
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) throw new HttpError(400, `${label} exceeds ${maxLen} characters`);
  return trimmed;
}

function optionalPlatforms(val: unknown): string[] | undefined {
  if (val === undefined || val === null) return undefined;
  if (!Array.isArray(val) || val.length > 16 || !val.every((v) => typeof v === 'string')) {
    throw new HttpError(400, 'platforms must be an array of at most 16 strings');
  }
  const cleaned = val.map((v) => v.trim()).filter(Boolean);
  if (cleaned.some((v) => v.length > 48)) throw new HttpError(400, 'platform entry exceeds 48 characters');
  return cleaned.length > 0 ? cleaned : undefined;
}

export function createMissionRoutes(deps: MissionRoutesDeps): WebRouteModule {
  return {
    name: 'missions',
    async handle({ method, url, readJson, sendJson, ownerSessionKey }) {
      const p = url.pathname;
      if (method === 'POST' && p.startsWith('/api/missions/') && !ownerSessionKey) {
        throw new HttpError(403, '修改、取消或重试计划需要已配对的用户会话。');
      }
      if (method === 'GET' && p === '/api/missions') {
        const limitParam = url.searchParams.get('limit')?.trim();
        const rawLimit = limitParam ? Number(limitParam) : 30;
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
        const body = await readJson();
        const reason = optionalBoundedString(body.reason, 400, 'reason');
        const updated = await deps.cancelMission(decodePathParam(cancelMatch[1]), reason);
        if (!updated) throw new HttpError(404, 'Mission not found');
        sendJson(200, { mission: updated });
        return true;
      }

      const retryMatch = /^\/api\/missions\/([^/]+)\/nodes\/([^/]+)\/retry$/.exec(p);
      if (method === 'POST' && retryMatch) {
        await readJson();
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

      const reviewMatch = /^\/api\/missions\/([^/]+)\/nodes\/([^/]+)\/review$/.exec(p);
      if (method === 'POST' && reviewMatch) {
        const body = await readJson();
        if (Object.keys(body).length) throw new HttpError(400, '核对只读取原有证据，不接受自报核验状态。');
        if (!deps.reviewNode) throw new HttpError(501, '计划证据核对不可用。');
        const detail = deps.reviewNode(decodePathParam(reviewMatch[1]), decodePathParam(reviewMatch[2]));
        if (!detail) throw new HttpError(404, 'Mission or step not found');
        sendJson(200, detail);
        return true;
      }

      const promoteMatch = /^\/api\/missions\/temp-roles\/([^/]+)\/promote$/.exec(p);
      if (method === 'POST' && promoteMatch) {
        const roleSlug = decodePathParam(promoteMatch[1]);
        const body = await readJson();
        const title = optionalBoundedString(body.title, 80, 'title') ?? roleSlug.slice(0, 80);
        const goal = optionalBoundedString(body.goal, 800, 'goal')
          ?? `由外包角色 ${roleSlug} 转正，负责同类专项调研与交付（草稿模式起步）`;
        const targetSlug = optionalBoundedString(body.targetSlug, 48, 'targetSlug');
        const nextStep = optionalBoundedString(body.nextStep, 240, 'nextStep');
        const cadence = optionalBoundedString(body.cadence, 120, 'cadence');
        const sop = optionalBoundedString(body.sop, 2000, 'sop');
        const platforms = optionalPlatforms(body.platforms);
        try {
          const result = deps.promoteTempRole({
            roleSlug,
            title,
            targetSlug,
            goal,
            nextStep,
            cadence,
            platforms,
            sop,
          });
          sendJson(200, result);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        return true;
      }

      return false;
    },
  };
}

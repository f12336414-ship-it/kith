import path from 'node:path';
import type { InternalToolHandlers, ToolExecutionContext } from '../contracts/ports.js';
import type { TaskRecord } from '../contracts/types.js';
import type { MissionOrchestrator } from './mission-orchestrator.js';
import type { MissionPromotionService } from './mission-promotion.js';
import { resolveSafeSandboxWorkDir } from './permission-paths.js';

export function resolveTaskSandboxWorkDir(
  workspaceDir: string,
  requestedDir: string | undefined,
  task: TaskRecord | null,
): string {
  const roots = task?.capabilityCeiling?.ephemeralWorker ? task.capabilityCeiling.allowedWriteRoots : undefined;
  const fallback = roots?.find((r) => r.includes(`${path.sep}sandbox${path.sep}`)) ?? roots?.[0] ?? 'sandbox/tool-exec';
  const safeDir = resolveSafeSandboxWorkDir(workspaceDir, requestedDir, fallback);
  if (roots?.length) {
    const inside = roots.some((root) => {
      const abs = path.resolve(root);
      const rel = path.relative(abs, safeDir);
      return !rel.startsWith('..') && !path.isAbsolute(rel);
    });
    if (!inside) {
      throw new Error('外包沙箱工作目录禁止越界访问其他工位或记忆目录');
    }
  }
  return safeDir;
}

export function createMissionToolHandlers(
  orchestrator: MissionOrchestrator,
  promotion: MissionPromotionService,
  resolveScope: (ctx?: ToolExecutionContext) => string,
): Pick<InternalToolHandlers, 'missionCreate' | 'missionStatus' | 'missionCancel' | 'summonTempWorker' | 'promoteTempRole'> {
  return {
    missionCreate: async (input, ctx) => orchestrator.createMission(input, resolveScope(ctx), ctx?.taskId),
    missionStatus: async ({ missionId, limit }) => {
      if (missionId) return orchestrator.getMissionDetail(missionId);
      return {
        missions: orchestrator.listMissions(limit ?? 20),
        tempRoles: promotion.listTempRoleCandidates(),
      };
    },
    missionCancel: async ({ missionId, reason }) => ({
      ok: true,
      mission: await orchestrator.cancelMission(missionId, reason),
    }),
    summonTempWorker: async (input, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task') throw new Error('Task required');
      return orchestrator.summonTempWorker(input, ctx.taskId);
    },
    promoteTempRole: async (input, ctx) => {
      if (ctx?.taskId && orchestrator.isTempTask(ctx.taskId)) {
        throw new Error('外包临时工无权审批转正');
      }
      return promotion.promoteTempRole(input);
    },
  };
}

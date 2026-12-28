import { coordinatorOnly } from '../permissions/worker-authority.js';
import path from 'node:path';
import type { InternalToolHandlers, ToolExecutionContext } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import type { MissionOrchestrator } from './mission-orchestrator.js';
import type { MissionPromotionService } from './mission-promotion.js';
import { isPathAllowedWithinRoots, resolveSafeSandboxWorkDir, targetsManagedMemory } from '../permissions/permission-paths.js';

export function resolveTaskSandboxMount(
  workspaceDir: string,
  requestedDir: string | undefined,
  task: TaskRecord | null,
  canonicalizePath?: (target: string) => string,
): { workDir: string; workspaceRoot: string } {
  const roots = task?.capabilityCeiling?.ephemeralWorker ? task.capabilityCeiling.allowedWriteRoots : undefined;
  if (task?.capabilityCeiling?.ephemeralWorker && !roots?.length) throw new Error('外包任务没有有效的沙箱工作目录权限');
  const fallback = roots?.find((r) => r.includes(`${path.sep}sandbox${path.sep}`)) ?? roots?.[0] ?? 'sandbox/tool-exec';
  const safeDir = resolveSafeSandboxWorkDir(workspaceDir, requestedDir, fallback);
  if (targetsManagedMemory(safeDir,workspaceDir,workspaceDir,canonicalizePath,true)) throw new Error('禁止越界：沙箱目录别名不能挂载宿主记忆');
  if (roots?.length) {
    const matchedRoot = roots.find((root) =>
      isPathAllowedWithinRoots(safeDir, path.resolve(root), [root], workspaceDir, canonicalizePath),
    );
    if (!matchedRoot) {
      throw new Error('外包沙箱工作目录禁止越界访问其他工位或记忆目录');
    }
    return { workDir: safeDir, workspaceRoot: path.resolve(matchedRoot) };
  }
  if (canonicalizePath) {
    if (!isPathAllowedWithinRoots(safeDir, workspaceDir, [workspaceDir], workspaceDir, canonicalizePath)) {
      throw new Error('沙箱工作目录禁止通过符号链接越界访问受保护目录');
    }
  }
  return { workDir: safeDir, workspaceRoot: path.resolve(workspaceDir) };
}

export function resolveTaskSandboxWorkDir(
  workspaceDir: string,
  requestedDir: string | undefined,
  task: TaskRecord | null,
  canonicalizePath?: (target: string) => string,
): string {
  return resolveTaskSandboxMount(workspaceDir, requestedDir, task, canonicalizePath).workDir;
}

export function createMissionToolHandlers(
  orchestrator: MissionOrchestrator,
  promotion: MissionPromotionService,
  resolveScope: (ctx?: ToolExecutionContext) => string,
  isVerifiedCoordinatorTurn?: () => boolean,
): Pick<InternalToolHandlers, 'missionCreate' | 'missionStatus' | 'missionCancel' | 'summonTempWorker' | 'promoteTempRole'> {
  return {
    missionCreate: async (input, ctx) => {
      if (ctx?.taskId || ctx?.lane === 'task') {
        throw new Error('仅主管对话通道可创建多步骤协作单；后台工作者不能创建新计划');
      }
      coordinatorOnly(ctx,isVerifiedCoordinatorTurn);
      return orchestrator.createMission(input, resolveScope(ctx));
    },
    missionStatus: async ({ missionId, limit }) => {
      if (missionId) return orchestrator.getMissionDetail(missionId);
      return {
        missions: orchestrator.listMissions(limit ?? 20),
        tempRoles: promotion.listTempRoleCandidates(),
      };
    },
    missionCancel: async ({ missionId, reason }, ctx) => {
      if (ctx?.taskId || ctx?.lane === 'task') {
        throw new Error('仅主管对话通道或管理台可取消协作单');
      }
      coordinatorOnly(ctx,isVerifiedCoordinatorTurn);
      return {
        ok: true,
        mission: await orchestrator.cancelMission(missionId, reason),
      };
    },
    summonTempWorker: async (input, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task') throw new Error('Task required');
      return orchestrator.summonTempWorker(input, ctx.taskId);
    },
    promoteTempRole: async (input, ctx) => {
      if (ctx?.taskId || ctx?.lane === 'task') {
        throw new Error('仅主管对话通道或管理台可审批外包转正');
      }
      coordinatorOnly(ctx,isVerifiedCoordinatorTurn);
      throw new Error('请在已配对管理页明确保存专业执行者；模型不能自行创建 Worker');
    },
  };
}

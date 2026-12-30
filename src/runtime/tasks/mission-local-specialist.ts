import { createHash } from 'node:crypto';
import path from 'node:path';
import { tempWorkerScopeId } from '../../contracts/context-types.js';
import type { SummonTempWorkerInput } from '../../contracts/mission-types.js';
import type { TaskRecord } from '../../contracts/types.js';
import { normalizeRoleSlug } from '../../domain/missions/mission-graph.js';
import type { MissionDispatchDeps } from './mission-dispatch.js';

/** An ad-hoc current task may request one isolated helper, never create another durable plan. */
export function summonLocalSpecialist(deps: MissionDispatchDeps, caller: TaskRecord, input: SummonTempWorkerInput) {
  if (caller.status !== 'running') throw new Error('只能在运行中的任务内召唤外包临时工');
  if (!input || typeof input.title !== 'string' || typeof input.objective !== 'string' || typeof input.tempRole !== 'string' ||
      !input.title.trim() || input.title.trim().length > 80 || !input.objective.trim() ||
      input.objective.trim().length > 1500 || !input.tempRole.trim() || input.tempRole.trim().length > 48) {
    throw new Error('外包协助任务的标题、角色或目标无效');
  }
  const assistId = 'assist_' + createHash('sha256').update(caller.id).digest('hex').slice(0,24);
  const tempRole = normalizeRoleSlug(input.tempRole);
  const deliverableDir = `artifacts/delegations/${assistId}`, sandboxDir = `sandbox/temp/${assistId}`;
  const allowedWriteRoots = [deliverableDir,sandboxDir].map(dir => path.resolve(deps.workspaceDir,dir));
  const parentRoots = caller.capabilityCeiling?.allowedWriteRoots;
  if (parentRoots && !allowedWriteRoots.every(dir => parentRoots.some(root => {
    const rel = path.relative(path.resolve(root),dir);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep);
  }))) throw new Error('父任务没有可委派的独立交付目录权限');
  for (const dir of allowedWriteRoots) deps.ensureDir?.(dir);
  const { task } = deps.tasks.dispatchTask({
    scopeId:tempWorkerScopeId(assistId),originScopeId:caller.scopeId,kind:'temp-worker',
    title:`[外包·${tempRole}] ${input.title.trim()}`.slice(0,80),queueProfile:'workspace',sideEffect:false,
    idempotencyKey:`assist:${caller.id}`,
    payload:{objective:input.objective.trim(),tempRole,deliverableDir,sandboxDir},
  },undefined,{origin:'mission',parentTaskId:caller.id,ephemeralWorker:true,denyPlatformWrites:true,
    allowedWriteRoots,tempRole,delegationDepth:1});
  return {ok:true,taskId:task.id,parentTaskId:caller.id,deliverableDir};
}

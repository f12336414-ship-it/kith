import { randomUUID } from 'node:crypto';
import { normalizeScopeId } from '../../contracts/context-types.js';
import {
  DEFAULT_MAX_MISSION_NODES,
  type CreateMissionInput,
  type MissionDetailRecord,
  type MissionNodeRecord,
  type MissionRecord,
  type SummonTempWorkerInput,
} from '../../contracts/mission-types.js';
import type { TaskCancellation, WorkstreamRepo } from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import { assessMissionAttempt, canRetryMissionAttempt, hasReplaySafeActions, missionTaskMatchesNode } from '../../contracts/mission-evidence.js';
import { validateMissionPlan } from '../../domain/missions/mission-graph.js';
import { reviewMissionNode } from './mission-review.js';
import { summonLocalSpecialist } from './mission-local-specialist.js';
import {
  buildTempRoleRunEntry,
  convergeMissionState,
  deliverMissionNotice,
  dispatchReadyMissionNodes,
  extractMissionArtifacts,
  summarizeMissionReceipt,
  type MissionDispatchDeps,
} from './mission-dispatch.js';

export interface MissionOrchestratorDeps extends MissionDispatchDeps {
  cancelTask: (taskId: string, caller?: string) => Promise<TaskCancellation>;
  workstreams: Pick<WorkstreamRepo, 'getBySlug'>;
}

export class MissionOrchestrator {
  constructor(private readonly deps: MissionOrchestratorDeps) {}

  private emitUpdated(missionId: string, status: string, summary?: string): void {
    this.deps.eventBus.emit('mission.updated', { missionId, status, summary });
  }

  private assertSchedulerRunning(): void {
    if (this.deps.schedulerControl?.getControlState().state === 'stopped') {
      throw Object.assign(new Error('系统处于急停状态，已阻止新任务受理；请先在界面恢复自动运行。'), { code: 'SCHEDULER_STOPPED' });
    }
  }

  private assertCallerAllowed(caller: TaskRecord, actionLabel: string): void {
    const c = caller.capabilityCeiling;
    if (c?.ephemeralWorker || (c?.delegationDepth ?? 0) >= 1 || c?.missionId || c?.missionNodeId ||
        ['mission-step','temp-worker','workstream-step'].includes(caller.kind)) {
      throw Object.assign(new Error(`外包临时工或协作子节点禁止${actionLabel}`), { code: 'TASK_CONFLICT' });
    }
    if (caller.scopeId === 'ws:discovery' || c?.readOnly || c?.previewOnly || c?.denyPlatformWrites) {
      throw Object.assign(new Error(`只读、仅预览或探索任务禁止${actionLabel}`), { code: 'TASK_CONFLICT' });
    }
  }

  listMissions(limit = 30): MissionRecord[] {
    return this.deps.missionRepo.listMissions(limit);
  }

  getMissionDetail(missionId: string): MissionDetailRecord | null {
    return this.deps.missionRepo.getMissionDetail(missionId);
  }

  isTempTask(taskId: string): boolean {
    return Boolean(this.deps.tasks.inspectTask(taskId)?.capabilityCeiling?.ephemeralWorker);
  }

  createMission(input: CreateMissionInput, originScopeId = 'main', callerTaskId?: string): MissionDetailRecord {
    this.assertSchedulerRunning();
    const caller = callerTaskId ? this.deps.tasks.inspectTask(callerTaskId) : null;
    if (callerTaskId && !caller) {
      throw Object.assign(new Error('未知调用任务，拒绝创建协作单'), { code: 'TASK_CONFLICT' });
    }
    if (caller) {
      this.assertCallerAllowed(caller, '创建新协作单或二次转包');
      throw Object.assign(new Error('后台任务禁止创建新协作单'), { code: 'TASK_CONFLICT' });
    }
    const plan = validateMissionPlan(input, DEFAULT_MAX_MISSION_NODES);
    for (const step of plan.steps) {
      if (step.workerType === 'workstream' && step.targetSlug) {
        const ws = this.deps.workstreams.getBySlug(step.targetSlug);
        if (!ws) throw Object.assign(new Error(`目标工位不存在: ${step.targetSlug}`), { code: 'TASK_CONFLICT' });
        if (ws.status !== 'active') throw Object.assign(new Error(`工位 ${step.targetSlug} 当前状态为 ${ws.status}，无法派发`), { code: 'TASK_CONFLICT' });
      }
    }
    const now = new Date().toISOString();
    const missionId = `mis_${randomUUID().slice(0, 12)}`;
    const mission: MissionRecord = {
      id: missionId,
      title: plan.title,
      goal: plan.goal,
      originScopeId: normalizeScopeId(originScopeId),
      status: 'active',
      maxNodes: DEFAULT_MAX_MISSION_NODES,
      maxRetries: plan.maxRetries,
      createdAt: now,
      updatedAt: now,
    };
    const nodes: MissionNodeRecord[] = plan.steps.map((s) => ({
      id: `mnd_${randomUUID().slice(0, 12)}`,
      missionId,
      nodeKey: s.nodeKey,
      title: s.title,
      objective: s.objective,
      acceptanceCriteria: s.acceptanceCriteria,
      workerType: s.workerType,
      targetSlug: s.targetSlug,
      tempRole: s.tempRole,
      dependsOn: s.dependsOn,
      status: 'pending',
      attempt: 0,
      maxRetries: s.maxRetries,
      outputArtifacts: [],
      createdAt: now,
      updatedAt: now,
    }));
    this.deps.missionRepo.createMissionWithNodes(mission, nodes);
    this.emitUpdated(mission.id, 'active', mission.title);
    this.dispatchReadyNodes(mission.id);
    return this.deps.missionRepo.getMissionDetail(mission.id)!;
  }

  summonTempWorker(input: SummonTempWorkerInput, callerTaskId?: string) {
    this.assertSchedulerRunning();
    const caller = callerTaskId ? this.deps.tasks.inspectTask(callerTaskId) : null;
    if (!caller) throw new Error('只能在运行中的任务内召唤外包临时工');
    this.assertCallerAllowed(caller,'再次召唤外包');
    return summonLocalSpecialist(this.deps,caller,input);
  }

  dispatchReadyNodes(missionId: string): number {
    return dispatchReadyMissionNodes(this.deps, missionId);
  }

  /** Fail closed for missing or stale plan bindings; scheduler admission is not itself plan authority. */
  isActiveTask(task: TaskRecord): boolean {
    const c = task.capabilityCeiling;
    if (!c?.missionId && !c?.missionNodeId && task.kind !== 'mission-step' && task.kind !== 'temp-worker') return true;
    if (task.status === 'queued' && !this.isSafeQueuedAttempt(task)) return false;
    if (!c?.missionId || !c.missionNodeId) {
      const parent = task.parentTaskId ? this.deps.tasks.inspectTask(task.parentTaskId) : null;
      return task.kind === 'temp-worker' && task.originKind === 'mission' && c?.ephemeralWorker === true
        && c.denyPlatformWrites === true && Boolean(parent?.status === 'running' && c.parentTaskId === parent.id
          && !['mission-step','temp-worker','workstream-step'].includes(parent.kind) && !parent.capabilityCeiling?.missionId
          && !parent.capabilityCeiling?.missionNodeId);
    }
    const detail = this.deps.missionRepo.getMissionDetail(c.missionId);
    return task.originKind === 'mission' && detail?.mission.status === 'active' && detail.nodes.some(n => n.id === c.missionNodeId &&
      n.status === 'running' && n.taskId === task.id && missionTaskMatchesNode(task,n));
  }

  private isSafeQueuedAttempt(task: TaskRecord): boolean {
    const live = this.deps.tasks.inspectTask(task.id);
    return live?.status === 'queued' && live.effectStarted === false
      && hasReplaySafeActions(live,this.deps.listTaskActions(task.id));
  }

  private pauseAttempt(node: MissionNodeRecord, reason: string) {
    const text = `步骤 [${node.nodeKey}] ${node.title}：${reason}`.slice(0,400);
    const settled = this.deps.missionRepo.settleNodeAttempt({ nodeId: node.id, expectedTaskId: node.taskId,
      status: 'needs_review', errorMessage: text });
    if (!settled) return;
    const detail = this.deps.missionRepo.getMissionDetail(node.missionId);
    if (!detail || detail.mission.status !== 'paused') return;
    deliverMissionNotice(this.deps, detail.mission, `mission-paused-${node.missionId}-${node.id}-${node.attempt}`,
      `协作任务暂停 · ${detail.mission.title}`, text, true);
    this.emitUpdated(node.missionId, 'paused', text);
  }

  onTaskSettled(task: TaskRecord, _receipt: TaskReceipt, rawOutput?: string): boolean {
    const node = this.deps.missionRepo.findNodeByTaskId(task.id);
    if (!node) return false;
    const detail = this.deps.missionRepo.getMissionDetail(node.missionId);
    if (!detail || node.status !== 'running' || !['active','paused'].includes(detail.mission.status)) return true;
    const durable = this.deps.tasks.inspectTask(task.id);
    if (!missionTaskMatchesNode(durable,node)) { this.pauseAttempt(node,'原任务绑定无法核实'); return true; }
    const result = assessMissionAttempt(durable, this.deps.listTaskActions(task.id));
    if (result.status === 'needs_review' || !result.receipt) {
      this.pauseAttempt(node,result.reason ?? '缺少真实执行回执');
      return true;
    }
    const receipt = result.receipt, now = receipt.finishedAt;
    const artifacts = extractMissionArtifacts(receipt,rawOutput,node.missionId,node.nodeKey,this.deps.verifyArtifact);
    if (result.status === 'done' && receipt.artifactPath && !artifacts.includes(receipt.artifactPath.trim())) {
      this.pauseAttempt(node,'回执中的产物文件无法核实，禁止将步骤标记完成');
      return true;
    }
    const summary = summarizeMissionReceipt(receipt);
    const retry = result.status === 'failed' && detail.mission.status === 'active' && node.attempt <= node.maxRetries;
    const status = retry ? 'pending' : result.status;
    const tempRoleRecord = buildTempRoleRunEntry(node,task.id,result.status,summary,artifacts,now);
    const settled = this.deps.missionRepo.settleNodeAttempt({nodeId:node.id,expectedTaskId:task.id,status,
      ...(result.status === 'done' ? {outputSummary:summary,outputArtifacts:artifacts} : {errorMessage:result.reason?.slice(0,400)}),
      ...(retry ? {} : {finishedAt:now}),tempRoleRecord});
    if (!settled) return true;
    const state = convergeMissionState(this.deps,node.missionId,now);
    if (state === 'active') {
      this.emitUpdated(node.missionId,'active',node.nodeKey+(retry?' 重试中':' 已收到回执'));
      this.dispatchReadyNodes(node.missionId);
    }
    return true;
  }

  onTaskNonTerminal(taskId: string, status: 'needs_human_check' | 'cancelled'): boolean {
    const node = this.deps.missionRepo.findNodeByTaskId(taskId);
    if (!node) return false;
    const detail = this.deps.missionRepo.getMissionDetail(node.missionId);
    if (!detail || node.status !== 'running' || !['active','paused'].includes(detail.mission.status)) return true;
    const task = this.deps.tasks.inspectTask(taskId);
    if (!task || task.status !== status) return true; // Ignore an obsolete event.
    if (status === 'needs_human_check' || !missionTaskMatchesNode(task,node) || !canRetryMissionAttempt(task,this.deps.listTaskActions(taskId),true)) {
      this.pauseAttempt(node,'任务中断或取消，需人工核对实际结果');
      return true;
    }
    const settled = this.deps.missionRepo.settleNodeAttempt({nodeId:node.id,expectedTaskId:taskId,status:'cancelled',errorMessage:'Task cancelled'});
    if (settled && convergeMissionState(this.deps,node.missionId) === 'active') this.dispatchReadyNodes(node.missionId);
    return true;
  }

  async cancelMission(missionId: string, reason = '已取消协作任务'): Promise<MissionRecord | null> {
    const res = this.deps.missionRepo.cancelMissionAtomic(missionId, reason);
    if (!res) return null;
    if (res.transitioned) {
      this.emitUpdated(missionId, 'cancelled', reason);
      await Promise.all(res.runningTaskIds.map(taskId => this.deps.cancelTask(taskId, `mission:${missionId}`).catch(() => undefined)));
    }
    return res.mission;
  }

  reviewNode(missionId: string,nodeId: string): MissionDetailRecord | null {
    return reviewMissionNode(this.deps,missionId,nodeId);
  }

  retryNode(missionId: string, nodeId: string): MissionDetailRecord | null {
    this.assertSchedulerRunning();
    const detail = this.deps.missionRepo.getMissionDetail(missionId);
    if (!detail) return null;
    const node = detail.nodes.find((n) => n.id === nodeId);
    const allowRunning = Boolean(node?.status === 'running' && node.taskId && this.deps.tasks.inspectTask(node.taskId)?.status === 'needs_human_check');
    const retried = this.deps.missionRepo.retryNodeAtomic(missionId, nodeId, 'Manual retry requested', allowRunning);
    if (!retried) return null;
    if (retried.previousTaskId && this.deps.tasks.inspectTask(retried.previousTaskId)?.status === 'needs_human_check') {
      void this.deps.cancelTask(retried.previousTaskId, `mission-retry:${missionId}`).catch(() => undefined);
    }
    this.dispatchReadyNodes(missionId);
    const latest = this.deps.missionRepo.getMissionDetail(missionId);
    this.emitUpdated(missionId, latest?.mission.status ?? 'active', `重跑 ${retried.node.nodeKey}`);
    return latest;
  }

  reconcileOnStartup(): void {
    for (const mission of this.deps.missionRepo.listActiveMissions()) {
      try {
        const detail = this.deps.missionRepo.getMissionDetail(mission.id);
        if (!detail || (detail.mission.status !== 'active' && detail.mission.status !== 'paused')) continue;
        for (const node of detail.nodes) {
          if (node.status !== 'running') continue;
          if (!node.taskId) { this.pauseAttempt(node,'重启后缺少原任务绑定'); continue; }
          const task = this.deps.tasks.inspectTask(node.taskId);
          if (!task) {
            this.pauseAttempt(node,'重启后原任务记录缺失，禁止自动重跑');
          } else if (task.status === 'queued' && !this.isSafeQueuedAttempt(task)) {
            this.pauseAttempt(node,'重启后存在副作用执行记录，禁止自动重跑');
          } else if (task.status === 'done' || task.status === 'failed') {
            if (!task.receipt) { this.pauseAttempt(node,'重启后缺少已落盘回执'); continue; }
            const verified = extractMissionArtifacts(task.receipt,undefined,node.missionId,node.nodeKey,this.deps.verifyArtifact);
            const rawOutput = task.receipt.artifactPath && verified.includes(task.receipt.artifactPath.trim())
              ? this.deps.readArtifact?.(task.receipt.artifactPath) ?? undefined : undefined;
            this.onTaskSettled(task,task.receipt,rawOutput);
            this.deps.ackTaskDelivery?.(task.id);
          } else if (task.status === 'needs_human_check' || task.status === 'cancelled') {
            this.onTaskNonTerminal(task.id, task.status);
          }
        }
        const state = convergeMissionState(this.deps, mission.id);
        if (state === 'active') this.dispatchReadyNodes(mission.id);
      } catch (err) {
        console.warn('[kith] Mission startup reconcile warning:', mission.id, err instanceof Error ? err.message.slice(0, 120) : '');
      }
    }
  }
}

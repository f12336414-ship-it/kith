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
import { normalizeRoleSlug, validateMissionPlan } from '../../domain/missions/mission-graph.js';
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
    if (c?.ephemeralWorker || (c?.delegationDepth ?? 0) >= 1) {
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
    }
    const plan = validateMissionPlan(input, DEFAULT_MAX_MISSION_NODES);
    for (const step of plan.steps) {
      if (step.workerType === 'workstream' && step.targetSlug) {
        const ws = this.deps.workstreams.getBySlug(step.targetSlug);
        if (!ws) throw Object.assign(new Error(`目标工位不存在: ${step.targetSlug}`), { code: 'TASK_CONFLICT' });
        if (ws.status !== 'active') throw Object.assign(new Error(`工位 ${step.targetSlug} 当前状态为 ${ws.status}，无法派发`), { code: 'TASK_CONFLICT' });
        if (caller) {
          if (ws.autonomy === 'manual') {
            throw Object.assign(new Error(`手动模式工位 ${step.targetSlug} 仅允许主管对话直接派发`), { code: 'TASK_CONFLICT' });
          }
          if (`ws:${step.targetSlug}` !== caller.scopeId) {
            throw Object.assign(new Error(`后台任务禁止跨工位派发到 ${step.targetSlug}`), { code: 'TASK_CONFLICT' });
          }
        }
      }
    }
    const now = new Date().toISOString();
    const missionId = `mis_${randomUUID().slice(0, 12)}`;
    const mission: MissionRecord = {
      id: missionId,
      title: plan.title,
      goal: plan.goal,
      originScopeId: normalizeScopeId(input.originScopeId ?? originScopeId),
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

  summonTempWorker(input: SummonTempWorkerInput, callerTaskId?: string): {
    ok: boolean; missionId: string; nodeId: string; taskId: string; deliverableDir: string;
  } {
    this.assertSchedulerRunning();
    const caller = callerTaskId ? this.deps.tasks.inspectTask(callerTaskId) : null;
    if (!caller) throw new Error('只能在运行中的任务内召唤外包临时工');
    this.assertCallerAllowed(caller, '再次召唤外包');
    const role = normalizeRoleSlug(input.tempRole);
    const detail = this.createMission({
      title: `[外包协助] ${input.title.trim().slice(0, 60)}`,
      goal: input.objective.trim(),
      originScopeId: caller.scopeId ?? 'main',
      maxRetries: 1,
      steps: [{
        nodeKey: 'assist',
        title: input.title.trim(),
        objective: input.objective.trim(),
        workerType: 'temp',
        tempRole: role,
      }],
    }, caller.scopeId ?? 'main', callerTaskId);
    const node = detail.nodes[0];
    if (!node?.taskId) {
      throw new Error(node?.errorMessage || '外包临时工派发失败');
    }
    return {
      ok: true,
      missionId: detail.mission.id,
      nodeId: node.id,
      taskId: node.taskId,
      deliverableDir: `artifacts/missions/${detail.mission.id}/${node.nodeKey}`,
    };
  }

  dispatchReadyNodes(missionId: string): number {
    return dispatchReadyMissionNodes(this.deps, missionId);
  }

  onTaskSettled(task: TaskRecord, receipt: TaskReceipt, rawOutput?: string): boolean {
    const node = this.deps.missionRepo.findNodeByTaskId(task.id);
    if (!node) return false;
    const detailBefore = this.deps.missionRepo.getMissionDetail(node.missionId);
    if (!detailBefore || detailBefore.mission.status === 'cancelled') return true;
    const now = receipt.finishedAt || new Date().toISOString();
    const summary = summarizeMissionReceipt(receipt, rawOutput);
    const artifacts = extractMissionArtifacts(receipt, rawOutput, node.missionId);
    const tempRoleRecord = buildTempRoleRunEntry(
      node, task.id, receipt.status === 'done' ? 'done' : 'failed', summary, artifacts, now,
    );

    if (receipt.status === 'done') {
      const settled = this.deps.missionRepo.settleNodeAttempt({
        nodeId: node.id, expectedTaskId: task.id, status: 'done',
        outputSummary: summary, outputArtifacts: artifacts, finishedAt: now, tempRoleRecord,
      });
      if (!settled) return true;
      const state = convergeMissionState(this.deps, node.missionId, now);
      if (state === 'active') {
        this.emitUpdated(node.missionId, 'active', `${node.nodeKey} 完成`);
        this.dispatchReadyNodes(node.missionId);
      } else if (state === 'paused') {
        this.emitUpdated(node.missionId, 'paused', `${node.nodeKey} 完成`);
      }
      return true;
    }

    const errMsg = receipt.summary?.trim() || 'Execution failed';
    if (node.attempt <= node.maxRetries && (detailBefore.mission.status === 'active' || detailBefore.mission.status === 'paused')) {
      const settled = this.deps.missionRepo.settleNodeAttempt({
        nodeId: node.id, expectedTaskId: task.id, status: 'pending', errorMessage: errMsg.slice(0, 400), tempRoleRecord,
      });
      if (!settled) return true;
      const state = convergeMissionState(this.deps, node.missionId, now);
      this.emitUpdated(node.missionId, state, `${node.nodeKey} 重试中`);
      if (state === 'active') this.dispatchReadyNodes(node.missionId);
      return true;
    }

    const settled = this.deps.missionRepo.settleNodeAttempt({
      nodeId: node.id, expectedTaskId: task.id, status: 'failed', errorMessage: errMsg.slice(0, 400), finishedAt: now, tempRoleRecord,
    });
    if (!settled) return true;
    convergeMissionState(this.deps, node.missionId, now);
    return true;
  }

  onTaskNonTerminal(taskId: string, status: 'needs_human_check' | 'cancelled'): boolean {
    const node = this.deps.missionRepo.findNodeByTaskId(taskId);
    if (!node) return false;
    const detail = this.deps.missionRepo.getMissionDetail(node.missionId);
    if (!detail || (detail.mission.status !== 'active' && detail.mission.status !== 'paused')) return true;
    if (status === 'needs_human_check') {
      const reason = `步骤 [${node.nodeKey}] ${node.title} 因中断或待核对已暂停`;
      this.deps.missionRepo.updateMissionStatus(detail.mission.id, 'paused', { failureReason: reason });
      deliverMissionNotice(this.deps, detail.mission, `mission-paused-${detail.mission.id}-${node.id}`, `协作任务暂停 · ${detail.mission.title}`, reason, true);
      this.emitUpdated(detail.mission.id, 'paused', reason);
    } else {
      const settled = this.deps.missionRepo.settleNodeAttempt({
        nodeId: node.id, expectedTaskId: taskId, status: 'cancelled', errorMessage: 'Task cancelled',
      });
      if (!settled) return true;
      const state = convergeMissionState(this.deps, detail.mission.id);
      if (state === 'active') this.dispatchReadyNodes(detail.mission.id);
    }
    return true;
  }

  async cancelMission(missionId: string, reason = '已取消协作任务'): Promise<MissionRecord | null> {
    const res = this.deps.missionRepo.cancelMissionAtomic(missionId, reason);
    if (!res) return null;
    if (res.transitioned) {
      this.emitUpdated(missionId, 'cancelled', reason);
      for (const taskId of res.runningTaskIds) {
        await this.deps.cancelTask(taskId, `mission:${missionId}`).catch(() => undefined);
      }
    }
    return res.mission;
  }

  retryNode(missionId: string, nodeId: string): MissionDetailRecord | null {
    this.assertSchedulerRunning();
    const detail = this.deps.missionRepo.getMissionDetail(missionId);
    if (!detail) return null;
    const node = detail.nodes.find((n) => n.id === nodeId);
    const allowRunning = Boolean(
      node?.status === 'running' && node.taskId && this.deps.tasks.inspectTask(node.taskId)?.status === 'needs_human_check',
    );
    const retried = this.deps.missionRepo.retryNodeAtomic(missionId, nodeId, 'Manual retry requested', allowRunning);
    if (!retried) return null;
    if (allowRunning && retried.previousTaskId) {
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
          if (node.status !== 'running' || !node.taskId) continue;
          const task = this.deps.tasks.inspectTask(node.taskId);
          if (!task) {
            this.deps.missionRepo.resetNodeForRetry(node.id, 'Task missing after restart');
          } else if (task.status === 'done' || task.status === 'failed') {
            const receipt = task.receipt ?? {
              taskId: task.id, scopeId: task.scopeId, status: task.status,
              summary: task.status === 'done' ? 'Completed' : 'Failed', finishedAt: task.updatedAt,
            };
            const rawOutput = receipt.artifactPath ? this.deps.readArtifact?.(receipt.artifactPath) ?? undefined : undefined;
            this.onTaskSettled(task, receipt, rawOutput);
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

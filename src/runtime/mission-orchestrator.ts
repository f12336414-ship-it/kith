import { randomUUID } from 'node:crypto';
import { normalizeScopeId } from '../contracts/context-types.js';
import {
  DEFAULT_MAX_MISSION_NODES,
  type CreateMissionInput,
  type MissionDetailRecord,
  type MissionNodeRecord,
  type MissionRecord,
  type SummonTempWorkerInput,
} from '../contracts/mission-types.js';
import type { TaskCancellation, WorkstreamRepo } from '../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { evaluateMissionState, normalizeRoleSlug, validateMissionPlan } from '../domain/missions/mission-graph.js';
import {
  buildConsolidatedMissionReport,
  buildTempRoleRunEntry,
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
    const caller = callerTaskId ? this.deps.tasks.inspectTask(callerTaskId) : null;
    if (caller?.capabilityCeiling?.ephemeralWorker || (caller?.capabilityCeiling?.delegationDepth ?? 0) >= 1) {
      throw Object.assign(new Error('外包临时工禁止创建新协作单或二次转包'), { code: 'TASK_CONFLICT' });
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
    const caller = callerTaskId ? this.deps.tasks.inspectTask(callerTaskId) : null;
    if (!caller) throw new Error('只能在运行中的任务内召唤外包临时工');
    if (caller.capabilityCeiling?.ephemeralWorker || (caller.capabilityCeiling?.delegationDepth ?? 0) >= 1) {
      throw new Error('外包临时工禁止再次召唤外包');
    }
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
    return {
      ok: true,
      missionId: detail.mission.id,
      nodeId: node.id,
      taskId: node.taskId ?? '',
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
    const artifacts = extractMissionArtifacts(receipt, rawOutput);
    const tempRoleRecord = buildTempRoleRunEntry(
      node, task.id, receipt.status === 'done' ? 'done' : 'failed', summary, artifacts, now,
    );

    if (receipt.status === 'done') {
      this.deps.missionRepo.settleNodeAttempt({
        nodeId: node.id, status: 'done', outputSummary: summary, outputArtifacts: artifacts, finishedAt: now, tempRoleRecord,
      });
      const updated = this.deps.missionRepo.getMissionDetail(node.missionId);
      if (updated) {
        const nextState = evaluateMissionState(updated.nodes);
        if (nextState === 'done') {
          const report = buildConsolidatedMissionReport(updated, this.deps.missionRepo);
          this.deps.missionRepo.updateMissionStatus(updated.mission.id, 'done', { summary: report, finishedAt: now });
          deliverMissionNotice(this.deps, updated.mission, `mission-done-${updated.mission.id}`, `协作任务完成 · ${updated.mission.title}`, report, false);
          this.emitUpdated(updated.mission.id, 'done', updated.mission.title);
        } else if (nextState === 'failed') {
          const failed = updated.nodes.find((n) => n.status === 'failed');
          const reason = failed
            ? `步骤 [${failed.nodeKey}] ${failed.title} 连续失败（已尝试 ${failed.attempt} 次）：${(failed.errorMessage ?? '').slice(0, 240)}`
            : '协作任务存在失败步骤';
          this.deps.missionRepo.updateMissionStatus(updated.mission.id, 'failed', { failureReason: reason, finishedAt: now });
          deliverMissionNotice(this.deps, updated.mission, `mission-failed-${updated.mission.id}`, `协作任务异常 · ${updated.mission.title}`, `${reason}\n可在「工作 → 协作单」中单独重跑该步骤，无需重做已完成节点。`, true);
          this.emitUpdated(updated.mission.id, 'failed', reason);
        } else {
          this.emitUpdated(updated.mission.id, 'active', `${node.nodeKey} 完成`);
          this.dispatchReadyNodes(updated.mission.id);
        }
      }
      return true;
    }

    const errMsg = receipt.summary?.trim() || 'Execution failed';
    if (node.attempt <= node.maxRetries && detailBefore.mission.status === 'active') {
      this.deps.missionRepo.settleNodeAttempt({ nodeId: node.id, status: 'pending', errorMessage: errMsg.slice(0, 400), tempRoleRecord });
      this.deps.missionRepo.resetNodeForRetry(node.id, errMsg.slice(0, 400));
      this.emitUpdated(node.missionId, 'active', `${node.nodeKey} 重试中`);
      this.dispatchReadyNodes(node.missionId);
      return true;
    }

    this.deps.missionRepo.settleNodeAttempt({ nodeId: node.id, status: 'failed', errorMessage: errMsg.slice(0, 400), finishedAt: now, tempRoleRecord });
    const updated = this.deps.missionRepo.getMissionDetail(node.missionId);
    if (updated && evaluateMissionState(updated.nodes) === 'failed') {
      const reason = `步骤 [${node.nodeKey}] ${node.title} 连续失败（已尝试 ${node.attempt} 次）：${errMsg.slice(0, 240)}`;
      this.deps.missionRepo.updateMissionStatus(updated.mission.id, 'failed', { failureReason: reason, finishedAt: now });
      deliverMissionNotice(
        this.deps, updated.mission, `mission-failed-${updated.mission.id}`,
        `协作任务异常 · ${updated.mission.title}`,
        `${reason}\n可在「工作 → 协作单」中单独重跑该步骤，无需重做已完成节点。`, true,
      );
      this.emitUpdated(updated.mission.id, 'failed', reason);
    }
    return true;
  }

  onTaskNonTerminal(taskId: string, status: 'needs_human_check' | 'cancelled'): boolean {
    const node = this.deps.missionRepo.findNodeByTaskId(taskId);
    if (!node) return false;
    const detail = this.deps.missionRepo.getMissionDetail(node.missionId);
    if (!detail || detail.mission.status !== 'active') return true;
    if (status === 'needs_human_check') {
      const reason = `步骤 [${node.nodeKey}] ${node.title} 因中断或待核对已暂停`;
      this.deps.missionRepo.updateMissionStatus(detail.mission.id, 'paused', { failureReason: reason });
      deliverMissionNotice(this.deps, detail.mission, `mission-paused-${detail.mission.id}-${node.id}`, `协作任务暂停 · ${detail.mission.title}`, reason, true);
      this.emitUpdated(detail.mission.id, 'paused', reason);
    } else {
      this.deps.missionRepo.settleNodeAttempt({ nodeId: node.id, status: 'cancelled', errorMessage: 'Task cancelled' });
      const after = this.deps.missionRepo.getMissionDetail(detail.mission.id);
      if (after && evaluateMissionState(after.nodes) === 'cancelled') {
        this.deps.missionRepo.updateMissionStatus(after.mission.id, 'cancelled', { failureReason: '任务已取消' });
        this.emitUpdated(after.mission.id, 'cancelled');
      }
    }
    return true;
  }

  async cancelMission(missionId: string, reason = '已取消协作任务'): Promise<MissionRecord | null> {
    const detail = this.deps.missionRepo.getMissionDetail(missionId);
    if (!detail) return null;
    this.deps.missionRepo.cancelPendingNodes(missionId, reason);
    const updated = this.deps.missionRepo.updateMissionStatus(missionId, 'cancelled', { failureReason: reason });
    for (const node of detail.nodes) {
      if (node.status === 'running' && node.taskId) {
        await this.deps.cancelTask(node.taskId, `mission:${missionId}`).catch(() => undefined);
      }
    }
    this.emitUpdated(missionId, 'cancelled', reason);
    return updated;
  }

  retryNode(missionId: string, nodeId: string): MissionDetailRecord | null {
    const detail = this.deps.missionRepo.getMissionDetail(missionId);
    if (!detail) return null;
    const node = detail.nodes.find((n) => n.id === nodeId);
    if (!node || (node.status !== 'failed' && node.status !== 'cancelled')) {
      throw new Error('仅支持重跑已失败或已取消的节点');
    }
    this.deps.missionRepo.resetNodeForRetry(nodeId, 'Manual retry requested');
    this.deps.missionRepo.updateMissionStatus(missionId, 'active');
    this.dispatchReadyNodes(missionId);
    this.emitUpdated(missionId, 'active', `重跑 ${node.nodeKey}`);
    return this.deps.missionRepo.getMissionDetail(missionId);
  }

  reconcileOnStartup(): void {
    for (const mission of this.deps.missionRepo.listActiveMissions()) {
      const detail = this.deps.missionRepo.getMissionDetail(mission.id);
      if (!detail || detail.mission.status !== 'active') continue;
      for (const node of detail.nodes) {
        if (node.status !== 'running' || !node.taskId) continue;
        const task = this.deps.tasks.inspectTask(node.taskId);
        if (!task) {
          this.deps.missionRepo.resetNodeForRetry(node.id, 'Task missing after restart');
        } else if (task.status === 'done' || task.status === 'failed') {
          this.onTaskSettled(task, task.receipt ?? {
            taskId: task.id, scopeId: task.scopeId, status: task.status,
            summary: task.status === 'done' ? 'Completed' : 'Failed', finishedAt: task.updatedAt,
          });
        } else if (task.status === 'needs_human_check' || task.status === 'cancelled') {
          this.onTaskNonTerminal(task.id, task.status);
        }
      }
      this.dispatchReadyNodes(mission.id);
    }
  }
}

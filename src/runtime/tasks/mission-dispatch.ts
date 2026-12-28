import path from 'node:path';
import { normalizeScopeId, tempWorkerScopeId } from '../../contracts/context-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { MissionDetailRecord, MissionNodeRecord, MissionRecord, MissionRepo } from '../../contracts/mission-types.js';
import type { MessageRepo, ProactivePort, SchedulerControlRepo, TaskDispatchPort, TaskQueryPort } from '../../contracts/ports.js';
import type { TaskTrustedContext } from '../../contracts/task-control-types.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import type { ExternalActionRecord } from '../../contracts/external-action-types.js';
import { buildUpstreamDeliverables, evaluateMissionState, findReadyNodes } from '../../domain/missions/mission-graph.js';

export interface MissionDispatchDeps {
  workspaceDir: string;
  missionRepo: MissionRepo;
  tasks: TaskDispatchPort & Pick<TaskQueryPort, 'inspectTask'>;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  proactive: Pick<ProactivePort, 'recordDirectNotice'>;
  eventBus: EventBusPort;
  schedulerControl?: SchedulerControlRepo;
  readArtifact?: (artifactPath: string) => string | null;
  verifyArtifact?: (artifactPath: string) => boolean;
  listTaskActions(taskId: string): ExternalActionRecord[];
  ackTaskDelivery?: (taskId: string) => void;
  invalidateChatScope?: (scopeId: string) => void;
  ensureDir?: (absDir: string) => void;
}

const ARTIFACT_SEGMENT_RE = /^[\p{L}\p{N}._-]+$/u;

function scopedArtifact(rel: string, taskId: string, missionId?: string, nodeKey?: string): boolean {
  if (!rel || rel.includes('\\') || rel.includes('..') || rel.startsWith('/')) return false;
  const parts = rel.split('/');
  if (parts.length < 4 || parts[0] !== 'artifacts' ||
      parts.some(seg => !seg || seg === '.' || seg === '..' || !ARTIFACT_SEGMENT_RE.test(seg))) return false;
  return /^\d{4}-\d{2}$/.test(parts[1]) && parts[2] === taskId ||
    parts[1] === 'missions' && !!missionId && parts[2] === missionId && !!nodeKey && parts[3] === nodeKey && parts.length >= 5;
}

export function extractMissionArtifacts(receipt: TaskReceipt, rawOutput?: string, missionId?: string,
  nodeKey?: string, verify?: (artifactPath: string) => boolean): string[] {
  const out = new Set<string>();
  const append = (rel: string) => {
    if (out.size >= 12 || !scopedArtifact(rel, receipt.taskId, missionId, nodeKey)) return;
    try { if (verify?.(rel) === true) out.add(rel); } catch { /* Unverified files are not deliverables. */ }
  };
  if (receipt.artifactPath) append(receipt.artifactPath.trim());
  if (rawOutput && missionId && nodeKey) {
    const prefix = `artifacts/missions/${missionId}/${nodeKey}/`;
    const candidates = rawOutput.match(/artifacts\/missions\/[\p{L}\p{N}._/-]+/gu) ?? [];
    for (const candidate of new Set(candidates.slice(0, 100))) {
      const cleaned = candidate.replace(/[.,;:!?)]+$/, '');
      if (cleaned.startsWith(prefix)) append(cleaned);
    }
  }
  return [...out];
}

export function summarizeMissionReceipt(receipt: TaskReceipt, rawOutput?: string): string {
  return (rawOutput || receipt.summary || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
}

export function buildTempRoleRunEntry(
  node: MissionNodeRecord,
  taskId: string,
  status: 'done' | 'failed',
  summary: string,
  artifacts: string[],
  createdAt: string,
) {
  if (node.workerType !== 'temp') return undefined;
  return {
    id: `trh_${taskId}`,
    roleSlug: node.tempRole || 'temp-specialist',
    roleTitle: node.title,
    missionId: node.missionId,
    nodeId: node.id,
    taskId,
    status,
    summary: summary.slice(0, 320),
    artifacts,
    createdAt,
  };
}

export function deliverMissionNotice(
  deps: Pick<MissionDispatchDeps, 'messageRepo' | 'eventBus' | 'proactive' | 'invalidateChatScope'>,
  mission: MissionRecord,
  messageId: string,
  title: string,
  content: string,
  urgent = false,
): void {
  const scopeId = normalizeScopeId(mission.originScopeId);
  if (!deps.messageRepo.getById?.(messageId)) {
    deps.messageRepo.append({
      id: messageId,
      sessionId: 'mission-orchestrator',
      scopeId,
      role: 'assistant',
      content,
      createdAt: new Date().toISOString(),
    }, content);
    deps.eventBus.emit('chat.done', {
      sessionId: 'mission-orchestrator',
      scopeId,
      messageId,
      content,
      stopReason: 'end_turn',
    });
    deps.invalidateChatScope?.(scopeId);
  }
  deps.proactive.recordDirectNotice(scopeId, title, content.slice(0, 480), urgent ? 'urgent' : 'normal', messageId);
}

export function convergeMissionState(
  deps: MissionDispatchDeps,
  missionId: string,
  now = new Date().toISOString(),
): 'active' | 'paused' | 'done' | 'failed' | 'cancelled' {
  let detail = deps.missionRepo.getMissionDetail(missionId);
  if (!detail) return 'cancelled';
  if (detail.mission.status === 'done' || detail.mission.status === 'failed' || detail.mission.status === 'cancelled') {
    return detail.mission.status;
  }
  if (detail.mission.status === 'paused') {
    const stillNeedsCheck = detail.nodes.some(
      (n) => n.status === 'needs_review' || n.status === 'running' && n.taskId && deps.tasks.inspectTask(n.taskId)?.status === 'needs_human_check',
    );
    if (stillNeedsCheck) return 'paused';
    deps.missionRepo.updateMissionStatus(missionId, 'active');
    detail = deps.missionRepo.getMissionDetail(missionId);
    if (!detail) return 'cancelled';
  }
  const nextState = evaluateMissionState(detail.nodes);
  if (nextState === 'paused') {
    deps.missionRepo.updateMissionStatus(missionId,'paused',{failureReason:'存在需人工核对的步骤'});
    return 'paused';
  }
  if (nextState === 'done') {
    const report = buildConsolidatedMissionReport(detail, deps.missionRepo);
    const committed = deps.missionRepo.updateMissionStatus(detail.mission.id, 'done', { summary: report, finishedAt: now });
    if (!committed || committed.status !== 'done') return committed?.status ?? 'cancelled';
    deliverMissionNotice(deps, detail.mission, `mission-done-${detail.mission.id}`, `协作任务完成 · ${detail.mission.title}`, report, false);
    deps.eventBus.emit('mission.updated', { missionId: detail.mission.id, status: 'done', summary: detail.mission.title });
    return 'done';
  }
  if (nextState === 'failed') {
    const failed = detail.nodes.find((n) => n.status === 'failed');
    const reason = failed
      ? `步骤 [${failed.nodeKey}] ${failed.title} 执行失败（已尝试 ${failed.attempt} 次）：${(failed.errorMessage ?? '').slice(0, 240)}`
      : '协作任务存在失败步骤';
    const committed = deps.missionRepo.updateMissionStatus(detail.mission.id, 'failed', { failureReason: reason, finishedAt: now });
    if (!committed || committed.status !== 'failed') return committed?.status ?? 'cancelled';
    deliverMissionNotice(
      deps, detail.mission, `mission-failed-${detail.mission.id}`,
      `协作任务异常 · ${detail.mission.title}`,
      `${reason}\n可在「工作 → 协作单」中单独重跑该步骤，无需重做已完成节点。`,
      true,
    );
    deps.eventBus.emit('mission.updated', { missionId: detail.mission.id, status: 'failed', summary: reason });
    return 'failed';
  }
  if (nextState === 'cancelled') {
    const reason = '存在已取消步骤，后续协作节点已停止';
    const res = deps.missionRepo.cancelMissionAtomic(detail.mission.id, reason);
    if (res?.transitioned) {
      deps.eventBus.emit('mission.updated', { missionId: detail.mission.id, status: 'cancelled', summary: reason });
    }
    return 'cancelled';
  }
  return 'active';
}

export function dispatchReadyMissionNodes(deps: MissionDispatchDeps, missionId: string): number {
  if (deps.schedulerControl?.getControlState().state === 'stopped') return 0;
  const initial = deps.missionRepo.getMissionDetail(missionId);
  if (!initial || initial.mission.status !== 'active') return 0;
  let launched = 0;
  let hadDispatchFailure = false;
  for (const node of findReadyNodes(initial.nodes)) {
    if (deps.schedulerControl?.getControlState().state === 'stopped') break;
    const live = deps.missionRepo.getMissionDetail(missionId);
    if (!live || live.mission.status !== 'active') break;
    const liveNode = live.nodes.find((n) => n.id === node.id);
    if (!liveNode || liveNode.status !== 'pending') continue;
    const upstreamDeliverables = buildUpstreamDeliverables(liveNode, live.nodes);
    const nextAttempt = liveNode.attempt + 1;
    let bound = false;
    const persistTask = (task: TaskRecord) => {
      if (!deps.missionRepo.bindNodeTaskInTx(liveNode.id, nextAttempt, task)) {
        throw new Error(`Mission node ${liveNode.nodeKey} is no longer pending or mission is inactive`);
      }
      bound = true;
    };
    const commonPayload = {
      missionId: live.mission.id,
      missionNodeId: liveNode.id,
      nodeKey: liveNode.nodeKey,
      objective: liveNode.objective,
      acceptanceCriteria: liveNode.acceptanceCriteria,
      upstreamDeliverables,
      ...(liveNode.errorMessage ? { previousError: liveNode.errorMessage } : {}),
    };
    try {
      let dispatched: { task: TaskRecord; deduplicated: boolean } | undefined;
      if (liveNode.workerType === 'temp') {
        const deliverableRel = `artifacts/missions/${live.mission.id}/${liveNode.nodeKey}`;
        const sandboxRel = `sandbox/temp/${liveNode.id}`;
        const allowedWriteRoots = [
          path.resolve(deps.workspaceDir, deliverableRel),
          path.resolve(deps.workspaceDir, sandboxRel),
        ];
        for (const dir of allowedWriteRoots) deps.ensureDir?.(dir);
        const trusted: TaskTrustedContext<TaskRecord> = {
          origin: 'mission',
          ephemeralWorker: true,
          denyPlatformWrites: true,
          allowedWriteRoots,
          missionId: live.mission.id,
          missionNodeId: liveNode.id,
          tempRole: liveNode.tempRole,
          delegationDepth: 1,
          persistTask,
        };
        dispatched = deps.tasks.dispatchTask({
          scopeId: tempWorkerScopeId(liveNode.id),
          originScopeId: live.mission.originScopeId,
          kind: 'temp-worker',
          title: `[外包·${liveNode.tempRole}] ${liveNode.title}`.slice(0, 80),
          queueProfile: 'workspace',
          sideEffect: false,
          idempotencyKey: `mis:${live.mission.id}:${liveNode.nodeKey}:a${nextAttempt}`,
          payload: { ...commonPayload, tempRole: liveNode.tempRole, deliverableDir: deliverableRel, sandboxDir: sandboxRel },
        }, undefined, trusted);
      } else if (liveNode.targetSlug) {
        dispatched = deps.tasks.dispatchTask({
          project: liveNode.targetSlug,
          originScopeId: live.mission.originScopeId,
          kind: 'mission-step',
          title: `[协作·${liveNode.nodeKey}] ${liveNode.title}`.slice(0, 80),
          queueProfile: 'workspace',
          sideEffect: false,
          idempotencyKey: `mis:${live.mission.id}:${liveNode.nodeKey}:a${nextAttempt}`,
          payload: commonPayload,
        }, undefined, {
          origin: 'mission',
          missionId: live.mission.id,
          missionNodeId: liveNode.id,
          delegationDepth: 1,
          userInitiated: true,
          persistTask,
        });
      }
      if (dispatched?.deduplicated && !bound) {
        if (!deps.missionRepo.bindExistingNodeTask(liveNode.id, nextAttempt, dispatched.task.id)) {
          throw new Error(`Deduplicated task ${dispatched.task.id} could not be bound to node ${liveNode.nodeKey}`);
        }
      }
      if (dispatched) launched += 1;
    } catch (err) {
      if ((err as { code?: string })?.code === 'SCHEDULER_STOPPED') break;
      const msg = err instanceof Error ? err.message : String(err);
      deps.missionRepo.markNodeDispatchFailed(liveNode.id, msg);
      hadDispatchFailure = true;
    }
  }
  if (hadDispatchFailure) {
    convergeMissionState(deps, missionId);
  }
  return launched;
}

export function buildConsolidatedMissionReport(detail: MissionDetailRecord, missionRepo: Pick<MissionRepo, 'listTempRoleStats'>): string {
  const lines = [`协作任务「${detail.mission.title}」已全部完成：`, ''];
  for (const n of detail.nodes) {
    const who = n.workerType === 'workstream' ? `正式员工 ${n.targetSlug}` : `外包(${n.tempRole})`;
    const summary = (n.outputSummary ?? '已完成').replace(/\s+/g, ' ').slice(0, 180);
    const art = n.outputArtifacts.length ? ` | 产物: ${n.outputArtifacts.join(', ')}` : '';
    lines.push(`- [${n.nodeKey}] ${n.title}（${who}）：${summary}${art}`);
  }
  const candidates = missionRepo.listTempRoleStats().filter((s) => s.suggestedPromotion);
  if (candidates.length > 0) {
    lines.push('', `组织建议：外包角色 ${candidates.map((c) => `${c.roleSlug}(${c.wins}胜)`).join('、')} 已多次高质交付，可由主管直接转正为草稿工位。`);
  }
  return lines.join('\n');
}

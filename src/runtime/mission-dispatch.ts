import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { normalizeScopeId, tempWorkerScopeId } from '../contracts/context-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type { MissionDetailRecord, MissionNodeRecord, MissionRecord, MissionRepo } from '../contracts/mission-types.js';
import type { MessageRepo, ProactivePort, SchedulerControlRepo, TaskDispatchPort, TaskQueryPort } from '../contracts/ports.js';
import type { TaskTrustedContext } from '../contracts/task-control-types.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { buildUpstreamDeliverables, findReadyNodes } from '../domain/missions/mission-graph.js';

export interface MissionDispatchDeps {
  workspaceDir: string;
  missionRepo: MissionRepo;
  tasks: TaskDispatchPort & Pick<TaskQueryPort, 'inspectTask'>;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  proactive: Pick<ProactivePort, 'recordDirectNotice'>;
  eventBus: EventBusPort;
  schedulerControl?: SchedulerControlRepo;
  invalidateChatScope?: (scopeId: string) => void;
  ensureDir?: (absDir: string) => void;
}

const ARTIFACT_PATH_RE = /artifacts\/missions\/[a-zA-Z0-9._/-]+/g;

export function extractMissionArtifacts(receipt: TaskReceipt, rawOutput?: string): string[] {
  const out = new Set<string>();
  if (receipt.artifactPath?.trim()) out.add(receipt.artifactPath.trim());
  if (rawOutput) {
    for (const match of rawOutput.match(ARTIFACT_PATH_RE) ?? []) out.add(match);
  }
  return [...out].slice(0, 12);
}

export function summarizeMissionReceipt(receipt: TaskReceipt, rawOutput?: string): string {
  return (rawOutput || receipt.summary || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
}

export function buildTempRoleRunEntry(node: MissionNodeRecord, taskId: string, status: 'done' | 'failed', summary: string, artifacts: string[], createdAt: string) {
  if (node.workerType !== 'temp') return undefined;
  return {
    id: `trh_${randomUUID().slice(0, 12)}`,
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

export function dispatchReadyMissionNodes(deps: MissionDispatchDeps, missionId: string): number {
  if (deps.schedulerControl?.getControlState().state === 'stopped') return 0;
  const detail = deps.missionRepo.getMissionDetail(missionId);
  if (!detail || detail.mission.status !== 'active') return 0;
  let launched = 0;
  for (const node of findReadyNodes(detail.nodes)) {
    const upstreamDeliverables = buildUpstreamDeliverables(node, detail.nodes);
    const nextAttempt = node.attempt + 1;
    const persistTask = (task: TaskRecord) => {
      if (!deps.missionRepo.bindNodeTaskInTx(node.id, nextAttempt, task)) {
        throw new Error(`Mission node ${node.nodeKey} is no longer pending`);
      }
    };
    const commonPayload = {
      missionId: detail.mission.id,
      missionNodeId: node.id,
      nodeKey: node.nodeKey,
      objective: node.objective,
      upstreamDeliverables,
      ...(node.errorMessage ? { previousError: node.errorMessage } : {}),
    };
    if (node.workerType === 'temp') {
      const deliverableRel = `artifacts/missions/${detail.mission.id}/${node.nodeKey}`;
      const sandboxRel = `sandbox/temp/${node.id}`;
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
        missionId: detail.mission.id,
        missionNodeId: node.id,
        tempRole: node.tempRole,
        delegationDepth: 1,
        persistTask,
      };
      deps.tasks.dispatchTask({
        scopeId: tempWorkerScopeId(node.id),
        originScopeId: detail.mission.originScopeId,
        kind: 'temp-worker',
        title: `[外包·${node.tempRole}] ${node.title}`.slice(0, 80),
        queueProfile: 'workspace',
        sideEffect: false,
        idempotencyKey: `mis:${detail.mission.id}:${node.nodeKey}:a${nextAttempt}`,
        payload: { ...commonPayload, tempRole: node.tempRole, deliverableDir: deliverableRel, sandboxDir: sandboxRel },
      }, undefined, trusted);
      launched += 1;
    } else if (node.targetSlug) {
      deps.tasks.dispatchTask({
        project: node.targetSlug,
        originScopeId: detail.mission.originScopeId,
        kind: 'mission-step',
        title: `[协作·${node.nodeKey}] ${node.title}`.slice(0, 80),
        queueProfile: 'workspace',
        sideEffect: false,
        idempotencyKey: `mis:${detail.mission.id}:${node.nodeKey}:a${nextAttempt}`,
        payload: commonPayload,
      }, undefined, { origin: 'mission', missionId: detail.mission.id, missionNodeId: node.id, delegationDepth: 0, persistTask });
      launched += 1;
    }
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

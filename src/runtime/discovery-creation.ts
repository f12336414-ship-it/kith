import type { DiscoveryDeliveryRecord } from '../contracts/discovery-types.js';
import type { DispatchTaskResult, TaskReceipt, TaskRecord } from '../contracts/types.js';
import {
  buildPublicCreationBrief,
  extractPreviewArtifactPath,
  isCreationCandidateReady,
  normalizeAngleKey,
} from '../domain/discovery/creation.js';
import {
  runCreationDeliveryReview,
  type CreationDeps,
  type CreationHandoffInput,
  type CreationHandoffResult,
} from './discovery-review.js';

export type { CreationDeps, CreationHandoffInput, CreationHandoffResult };

export function handoffDiscoveryToCreation(
  deps: CreationDeps,
  input: CreationHandoffInput,
): CreationHandoffResult {
  const detail = deps.repo.getDiscovery(input.discoveryId);
  if (!detail) throw new Error(`Discovery not found: ${input.discoveryId}`);

  const settings = deps.getSettings();
  if (settings.pauseCreate && input.triggeredBy !== 'user') {
    throw Object.assign(new Error('创作交接已暂停'), { code: 'CREATION_PAUSED' });
  }
  const targetSlug = input.targetSlug?.trim() || settings.defaultCreationWorkstream?.trim();
  if (!targetSlug) {
    throw Object.assign(new Error('尚未指定创作工位，请先在探索设置中选择默认创作工位或显式指定目标工位'), {
      code: 'TARGET_WORKSTREAM_REQUIRED',
    });
  }
  const angleKey = normalizeAngleKey(input.angleKey);

  const byClient = input.clientKey ? deps.repo.findDeliveryByClientKey?.(input.clientKey) : null;
  if (byClient && !input.parentReview) {
    return { delivery: byClient, taskId: byClient.taskId, deduplicated: true };
  }
  const existing = deps.repo.listDeliveries({ discoveryId: detail.discovery.id, destinationKind: 'workstream_creation', limit: 100 })
    .find((d) => d.destinationTarget === targetSlug && (d.angleKey || 'default') === angleKey);
  if (existing && (existing.status !== 'failed' || existing.decisionStatus) && !input.parentReview) {
    return { delivery: existing, taskId: existing.taskId, deduplicated: true };
  }
  const attempt = existing?.status === 'failed' && !existing.decisionStatus ? (existing.attempt ?? 1) + 1 : 1;

  const wsAutonomy = deps.getWorkstreamAutonomy?.(targetSlug);
  const previewOnly = settings.pausePublish !== false || wsAutonomy !== 'full';
  const autonomyLimit = wsAutonomy === 'manual' ? 'manual' : 'draft';
  const brief = buildPublicCreationBrief(detail, {
    targetSlug, angleKey, customAngle: input.customAngle, revisionReason: input.revisionReason, previewOnly,
  });

  if (!deps.dispatchCreationTask) {
    const reserved = deps.repo.reserveDelivery({
      discoveryId: detail.discovery.id, revision: detail.discovery.revision,
      destinationKind: 'workstream_creation', destinationTarget: targetSlug, angleKey, clientKey: input.clientKey,
    });
    return { delivery: reserved.record, taskId: reserved.record.taskId, deduplicated: reserved.deduplicated };
  }

  const taskInput = {
    kind: 'ops',
    title: `[发现选题] ${brief.title.slice(0, 48)}`,
    project: targetSlug,
    queueProfile: 'workspace' as const,
    sideEffect: false,
    idempotencyKey: `disc-create:${detail.discovery.id}:r${detail.discovery.revision}:${targetSlug}:${angleKey}:a${attempt}`,
    payload: {
      discoveryId: detail.discovery.id,
      ...(existing ? { deliveryId: existing.id } : {}),
      angleKey,
      attempt,
      triggeredBy: input.triggeredBy ?? 'auto',
      autonomyLimit,
      previewOnly,
      publicBrief: brief,
      objective: brief.objective,
    },
  };

  if (deps.repo.commitCreationTask) {
    let committed: { delivery: DiscoveryDeliveryRecord; deduplicated: boolean } | undefined;
    const res = deps.dispatchCreationTask(taskInput, (task) => {
      committed = deps.repo.commitCreationTask!({
        discoveryId: detail.discovery.id, revision: detail.discovery.revision,
        destinationTarget: targetSlug, angleKey, clientKey: input.clientKey, task, parentReview: input.parentReview,
      });
    });
    if (committed) {
      return { delivery: committed.delivery, taskId: committed.delivery.taskId ?? res.task.id, deduplicated: committed.deduplicated };
    }
    if (input.parentReview) {
      const pr = input.parentReview;
      const patch = {
        status: 'read' as const, decisionStatus: 'revision_requested' as const,
        decisionReason: pr.decisionReason, clientKey: pr.clientKey,
      };
      if (deps.repo.transitionDeliveryDecision) deps.repo.transitionDeliveryDecision(pr.deliveryId, pr.expectedDecision, patch);
      else deps.repo.updateDelivery(pr.deliveryId, patch);
      deps.repo.recordFeedback({
        discoveryId: detail.discovery.id, scope: 'user', kind: 'make_video', note: pr.feedbackNote,
      });
    }
    const reserved = deps.repo.reserveDelivery({
      discoveryId: detail.discovery.id, revision: detail.discovery.revision,
      destinationKind: 'workstream_creation', destinationTarget: targetSlug, angleKey, clientKey: input.clientKey,
    });
    if (reserved.deduplicated) return { delivery: reserved.record, taskId: reserved.record.taskId, deduplicated: true };
    const updated = deps.repo.updateDelivery(reserved.record.id, { status: 'pending', taskId: res.task.id }) ?? reserved.record;
    return { delivery: updated, taskId: res.task.id, deduplicated: false };
  }

  const reserved = deps.repo.reserveDelivery({
    discoveryId: detail.discovery.id, revision: detail.discovery.revision,
    destinationKind: 'workstream_creation', destinationTarget: targetSlug, angleKey, clientKey: input.clientKey,
  });
  if (reserved.deduplicated) return { delivery: reserved.record, taskId: reserved.record.taskId, deduplicated: true };
  let res: DispatchTaskResult;
  try {
    res = deps.dispatchCreationTask(taskInput);
    const updated = deps.repo.updateDelivery(reserved.record.id, { status: 'pending', taskId: res.task.id }) ?? reserved.record;
    return { delivery: updated, taskId: res.task.id, deduplicated: false };
  } catch (err) {
    deps.repo.deleteDelivery(reserved.record.id);
    throw err;
  }
}

export function dispatchAutoCreationHandoffs(deps: CreationDeps): CreationHandoffResult[] {
  const settings = deps.getSettings();
  const targetSlug = settings.defaultCreationWorkstream?.trim();
  if (!settings.enabled || settings.pauseCreate || !targetSlug) return [];
  const candidateIds = deps.repo.listCreationCandidateIds
    ? deps.repo.listCreationCandidateIds({ targetSlug, minScore: 50, limit: 20 })
    : deps.repo.listDiscoveries({ limit: 40 })
        .filter((d) => ['candidate', 'researching', 'ready', 'shared'].includes(d.status))
        .map((d) => d.id);
  const out: CreationHandoffResult[] = [];
  for (const id of candidateIds) {
    const detail = deps.repo.getDiscovery(id);
    if (!detail || !isCreationCandidateReady(detail, targetSlug)) continue;
    const res = handoffDiscoveryToCreation(deps, { discoveryId: id, targetSlug, triggeredBy: 'auto' });
    if (res.deduplicated) continue;
    out.push(res);
    break;
  }
  return out;
}

export function onCreationTaskCompleted(deps: CreationDeps, receipt: TaskReceipt, rawOutput?: string): boolean {
  const delivery = deps.repo.findDeliveryByTaskId(receipt.taskId);
  if (!delivery || delivery.destinationKind !== 'workstream_creation') return false;
  if (delivery.decisionStatus && delivery.decisionStatus !== 'awaiting_review' && delivery.decisionStatus !== 'script_ready') return false;
  if (receipt.status !== 'done') {
    deps.repo.updateDelivery(delivery.id, {
      status: 'failed',
      error: (receipt.summary || '创作任务未成功完成').slice(0, 220),
    });
    return true;
  }
  const previewPath = extractPreviewArtifactPath(rawOutput, receipt.artifactPath, receipt.taskId, delivery.destinationTarget);
  if (!previewPath) {
    deps.repo.updateDelivery(delivery.id, {
      status: 'failed',
      error: '未产出本任务的本地创作预览文件（空输出、仅回执或跨任务路径已拦截）',
    });
    return true;
  }

  const info = deps.inspectArtifact?.(previewPath);
  if (info) {
    if (!info.exists || info.sizeBytes === 0) {
      deps.repo.updateDelivery(delivery.id, { status: 'failed', error: info.reason || '预览文件为空或不存在' });
      return true;
    }
    if (info.kind === 'video' || info.kind === 'image') {
      if (!info.validMedia) {
        deps.repo.updateDelivery(delivery.id, { status: 'failed', error: info.reason || '预览媒体文件损坏或格式无效' });
        return true;
      }
      deps.repo.updateDelivery(delivery.id, {
        status: 'accepted', previewPath, previewSha256: info.sha256, previewKind: info.kind, decisionStatus: 'awaiting_review', error: null,
      });
      return true;
    }
    if (info.kind === 'script') {
      deps.repo.updateDelivery(delivery.id, {
        status: 'accepted', previewPath, previewSha256: info.sha256, previewKind: 'script', decisionStatus: 'script_ready', error: null,
      });
      return true;
    }
    deps.repo.updateDelivery(delivery.id, { status: 'failed', error: '产物不是可预览的媒体或脚本文件' });
    return true;
  }

  const previewSha256 = deps.hashArtifact?.(previewPath) ?? undefined;
  if (deps.hashArtifact && !previewSha256) {
    deps.repo.updateDelivery(delivery.id, { status: 'failed', error: '无法读取本地预览文件或计算校验指纹' });
    return true;
  }
  const isScript = /\.(?:md|txt)$/i.test(previewPath);
  deps.repo.updateDelivery(delivery.id, {
    status: 'accepted', previewPath, previewSha256,
    previewKind: isScript ? 'script' : 'video',
    decisionStatus: isScript ? 'script_ready' : 'awaiting_review',
    error: null,
  });
  return true;
}

export function reviewCreationDelivery(
  deps: CreationDeps,
  input: { deliveryId: string; action: 'select' | 'revise' | 'reject'; reason?: string; expectedSha256?: string; clientKey?: string },
): { delivery: DiscoveryDeliveryRecord; revision?: CreationHandoffResult } {
  return runCreationDeliveryReview(deps, handoffDiscoveryToCreation, input);
}

export function reconcilePendingCreationDeliveries(
  deps: CreationDeps,
  lookupTask: (taskId: string) => TaskRecord | null,
  readArtifact?: (path: string) => string | null,
): number {
  let settled = 0;
  for (const d of deps.repo.listDeliveries({ destinationKind: 'workstream_creation', limit: 100 })) {
    if (d.status !== 'pending' || !d.taskId) continue;
    const task = lookupTask(d.taskId);
    if (!task) {
      deps.repo.updateDelivery(d.id, { status: 'failed', error: '关联创作任务已不存在' });
      settled++;
      continue;
    }
    if (task.status !== 'done' && task.status !== 'failed') continue;
    const receipt: TaskReceipt = task.receipt ?? {
      taskId: task.id, scopeId: task.scopeId, status: task.status, summary: task.title, finishedAt: task.updatedAt,
    };
    const raw = receipt.artifactPath ? (readArtifact?.(receipt.artifactPath) ?? undefined) : undefined;
    if (onCreationTaskCompleted(deps, receipt, raw)) settled++;
  }
  return settled;
}

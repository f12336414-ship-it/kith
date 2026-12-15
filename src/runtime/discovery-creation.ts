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
  type CreationHandoffResult,
} from './discovery-review.js';

export type { CreationDeps, CreationHandoffResult };

export function handoffDiscoveryToCreation(
  deps: CreationDeps,
  input: { discoveryId: string; targetSlug?: string; angleKey?: string; customAngle?: string; revisionReason?: string; clientKey?: string },
): CreationHandoffResult {
  const detail = deps.repo.getDiscovery(input.discoveryId);
  if (!detail) throw new Error(`Discovery not found: ${input.discoveryId}`);

  const settings = deps.getSettings();
  const targetSlug = input.targetSlug?.trim() || settings.defaultCreationWorkstream?.trim();
  if (!targetSlug) {
    throw Object.assign(new Error('尚未指定创作工位，请先在探索设置中选择默认创作工位或显式指定目标工位'), {
      code: 'TARGET_WORKSTREAM_REQUIRED',
    });
  }
  const angleKey = normalizeAngleKey(input.angleKey);

  const reserved = deps.repo.reserveDelivery({
    discoveryId: detail.discovery.id,
    revision: detail.discovery.revision,
    destinationKind: 'workstream_creation',
    destinationTarget: targetSlug,
    angleKey,
    clientKey: input.clientKey,
  });
  if (reserved.deduplicated) {
    return { delivery: reserved.record, taskId: reserved.record.taskId, deduplicated: true };
  }

  const wsAutonomy = deps.getWorkstreamAutonomy?.(targetSlug);
  const previewOnly = settings.pausePublish !== false || wsAutonomy !== 'full';
  const autonomyLimit = wsAutonomy === 'manual' ? 'manual' : 'draft';
  const brief = buildPublicCreationBrief(detail, {
    targetSlug, angleKey, customAngle: input.customAngle, revisionReason: input.revisionReason, previewOnly,
  });

  if (!deps.dispatchCreationTask) {
    return { delivery: reserved.record, deduplicated: false };
  }
  let res: DispatchTaskResult;
  try {
    res = deps.dispatchCreationTask({
      kind: 'ops',
      title: `[发现选题] ${brief.title.slice(0, 48)}`,
      project: targetSlug,
      queueProfile: 'workspace',
      sideEffect: false,
      idempotencyKey: `disc-create:${detail.discovery.id}:${targetSlug}:${angleKey}`,
      payload: {
        discoveryId: detail.discovery.id,
        deliveryId: reserved.record.id,
        angleKey,
        autonomyLimit,
        previewOnly,
        publicBrief: brief,
        objective: brief.objective,
      },
    });
  } catch (err) {
    deps.repo.deleteDelivery(reserved.record.id);
    throw err;
  }
  try {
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
  const candidates = deps.repo.listDiscoveries({ limit: 40 }).filter((d) => ['candidate', 'researching', 'ready', 'shared'].includes(d.status));
  const out: CreationHandoffResult[] = [];
  for (const c of candidates) {
    const detail = deps.repo.getDiscovery(c.id);
    if (!detail || !isCreationCandidateReady(detail, targetSlug)) continue;
    const res = handoffDiscoveryToCreation(deps, { discoveryId: c.id, targetSlug });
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
  const previewPath = extractPreviewArtifactPath(rawOutput, receipt.artifactPath, receipt.taskId);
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

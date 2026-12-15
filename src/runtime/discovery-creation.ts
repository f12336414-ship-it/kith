import type {
  DiscoveryDeliveryRecord,
  DiscoveryRepo,
  DiscoverySettings,
} from '../contracts/discovery-types.js';
import type { DispatchTaskInput, DispatchTaskResult, TaskReceipt, TaskRecord } from '../contracts/types.js';
import {
  buildPublicCreationBrief,
  extractPreviewArtifactPath,
  isCreationCandidateReady,
  normalizeAngleKey,
  verifyPreviewMatch,
} from '../domain/discovery/creation.js';

export interface CreationDeps {
  repo: DiscoveryRepo;
  getSettings: () => DiscoverySettings;
  getWorkstreamAutonomy?: (slug: string) => string | undefined;
  dispatchCreationTask?: (input: DispatchTaskInput) => DispatchTaskResult;
  hashArtifact?: (relPath: string) => string | null;
}

export interface CreationHandoffResult {
  delivery: DiscoveryDeliveryRecord;
  taskId?: string;
  deduplicated: boolean;
}

export function handoffDiscoveryToCreation(
  deps: CreationDeps,
  input: { discoveryId: string; targetSlug?: string; angleKey?: string; customAngle?: string; revisionReason?: string },
): CreationHandoffResult {
  const detail = deps.repo.getDiscovery(input.discoveryId);
  if (!detail) throw new Error(`Discovery not found: ${input.discoveryId}`);

  const settings = deps.getSettings();
  const targetSlug = input.targetSlug?.trim() || settings.defaultCreationWorkstream || 'douyin-ops';
  const angleKey = normalizeAngleKey(input.angleKey);

  const reserved = deps.repo.reserveDelivery({
    discoveryId: detail.discovery.id,
    revision: detail.discovery.revision,
    destinationKind: 'workstream_creation',
    destinationTarget: targetSlug,
    angleKey,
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
  const updated = deps.repo.updateDelivery(reserved.record.id, { status: 'pending', taskId: res.task.id }) ?? reserved.record;
  return { delivery: updated, taskId: res.task.id, deduplicated: false };
}

export function dispatchAutoCreationHandoffs(deps: CreationDeps): CreationHandoffResult[] {
  const settings = deps.getSettings();
  if (!settings.enabled || settings.pauseCreate) return [];
  const targetSlug = settings.defaultCreationWorkstream || 'douyin-ops';
  const candidates = deps.repo.listDiscoveries({ limit: 40 }).filter((d) => ['candidate', 'researching', 'ready', 'shared'].includes(d.status));
  const out: CreationHandoffResult[] = [];
  for (const c of candidates) {
    const detail = deps.repo.getDiscovery(c.id);
    if (!detail || !isCreationCandidateReady(detail, targetSlug)) continue;
    out.push(handoffDiscoveryToCreation(deps, { discoveryId: c.id, targetSlug }));
    break;
  }
  return out;
}

export function onCreationTaskCompleted(deps: CreationDeps, receipt: TaskReceipt, rawOutput?: string): boolean {
  const delivery = deps.repo.findDeliveryByTaskId(receipt.taskId);
  if (!delivery || delivery.destinationKind !== 'workstream_creation') return false;
  if (delivery.decisionStatus && delivery.decisionStatus !== 'awaiting_review') return false;
  if (receipt.status !== 'done') {
    deps.repo.updateDelivery(delivery.id, {
      status: 'failed',
      error: (receipt.summary || '创作任务未成功完成').slice(0, 220),
    });
    return true;
  }
  const previewPath = extractPreviewArtifactPath(rawOutput, receipt.artifactPath);
  const previewSha256 = previewPath ? (deps.hashArtifact?.(previewPath) ?? undefined) : undefined;
  deps.repo.updateDelivery(delivery.id, {
    status: 'accepted',
    previewPath,
    previewSha256,
    decisionStatus: 'awaiting_review',
  });
  return true;
}

export function reviewCreationDelivery(
  deps: CreationDeps,
  input: { deliveryId: string; action: 'select' | 'revise' | 'reject'; reason?: string; expectedSha256?: string },
): { delivery: DiscoveryDeliveryRecord; revision?: CreationHandoffResult } {
  const delivery = deps.repo.getDelivery(input.deliveryId);
  if (!delivery || delivery.destinationKind !== 'workstream_creation') {
    throw new Error(`Creation delivery not found: ${input.deliveryId}`);
  }
  if (input.action === 'select') {
    const liveSha = delivery.previewPath ? (deps.hashArtifact?.(delivery.previewPath) ?? undefined) : undefined;
    const check = verifyPreviewMatch(input.expectedSha256, delivery.previewSha256, liveSha);
    if (!check.ok) throw Object.assign(new Error(check.reason || '预览一致性校验失败'), { code: 'PREVIEW_MISMATCH' });
    const updated = deps.repo.updateDelivery(delivery.id, {
      status: 'read',
      decisionStatus: 'selected',
      decisionReason: input.reason?.trim() || '已确认并选定当前预览版本',
    })!;
    return { delivery: updated };
  }
  const reason = input.reason?.trim() || (input.action === 'reject' ? '用户拒绝当前选题方案' : '');
  if (!reason) throw Object.assign(new Error('请提供具体修改理由'), { code: 'REASON_REQUIRED' });

  if (input.action === 'reject') {
    const updated = deps.repo.updateDelivery(delivery.id, {
      status: 'failed',
      decisionStatus: 'rejected',
      decisionReason: reason.slice(0, 240),
    })!;
    deps.repo.recordFeedback({
      discoveryId: delivery.discoveryId, scope: 'user', kind: 'dismiss', note: `creation_reject: ${reason.slice(0, 180)}`,
    });
    return { delivery: updated };
  }

  const updated = deps.repo.updateDelivery(delivery.id, {
    status: 'read',
    decisionStatus: 'revision_requested',
    decisionReason: reason.slice(0, 240),
  })!;
  deps.repo.recordFeedback({
    discoveryId: delivery.discoveryId, scope: 'user', kind: 'make_video', note: `creation_revise: ${reason.slice(0, 180)}`,
  });
  const baseAngle = (delivery.angleKey || 'default').replace(/-rev\d+$/, '');
  const revRe = new RegExp(`^${baseAngle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-rev(\\d+)$`);
  let maxRev = 1;
  for (const row of deps.repo.listDeliveries({ discoveryId: delivery.discoveryId, destinationKind: 'workstream_creation' })) {
    if (row.destinationTarget !== delivery.destinationTarget || !row.angleKey) continue;
    const m = revRe.exec(row.angleKey);
    if (m) maxRev = Math.max(maxRev, Number(m[1]));
  }
  const revision = handoffDiscoveryToCreation(deps, {
    discoveryId: delivery.discoveryId,
    targetSlug: delivery.destinationTarget,
    angleKey: `${baseAngle}-rev${maxRev + 1}`,
    revisionReason: reason,
  });
  return { delivery: updated, revision };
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

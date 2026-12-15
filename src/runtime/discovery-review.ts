import type { DiscoveryRepo } from '../contracts/discovery-repo.js';
import type {
  CommitCreationTaskInput,
  DiscoveryCreationDecision,
  DiscoveryDeliveryRecord,
  DiscoverySettings,
  UpdateDeliveryPatch,
} from '../contracts/discovery-types.js';
import type { ArtifactInspectResult } from '../contracts/repo-ports.js';
import type { DispatchTaskInput, DispatchTaskResult, TaskRecord } from '../contracts/types.js';
import { verifyPreviewMatch } from '../domain/discovery/creation.js';

export interface CreationDeps {
  repo: DiscoveryRepo;
  getSettings: () => DiscoverySettings;
  getWorkstreamAutonomy?: (slug: string) => string | undefined;
  dispatchCreationTask?: (input: DispatchTaskInput, persistTask?: (task: TaskRecord) => void) => DispatchTaskResult;
  hashArtifact?: (relPath: string) => string | null;
  inspectArtifact?: (relPath: string) => ArtifactInspectResult | null;
}

export interface CreationHandoffInput {
  discoveryId: string;
  targetSlug?: string;
  angleKey?: string;
  customAngle?: string;
  revisionReason?: string;
  clientKey?: string;
  triggeredBy?: 'user' | 'auto';
  parentReview?: CommitCreationTaskInput['parentReview'];
}

export interface CreationHandoffResult {
  delivery: DiscoveryDeliveryRecord;
  taskId?: string;
  deduplicated: boolean;
}

function transitionDecision(
  repo: DiscoveryRepo,
  id: string,
  expectedDecision: DiscoveryCreationDecision | null,
  patch: UpdateDeliveryPatch,
): DiscoveryDeliveryRecord | null {
  if (repo.transitionDeliveryDecision) {
    return repo.transitionDeliveryDecision(id, expectedDecision, patch);
  }
  const cur = repo.getDelivery(id);
  if (!cur || (cur.decisionStatus ?? null) !== expectedDecision) return null;
  return repo.updateDelivery(id, patch);
}

export function runCreationDeliveryReview(
  deps: CreationDeps,
  handoff: (deps: CreationDeps, input: CreationHandoffInput) => CreationHandoffResult,
  input: { deliveryId: string; action: 'select' | 'revise' | 'reject'; reason?: string; expectedSha256?: string; clientKey?: string },
): { delivery: DiscoveryDeliveryRecord; revision?: CreationHandoffResult } {
  const delivery = deps.repo.getDelivery(input.deliveryId);
  if (!delivery || delivery.destinationKind !== 'workstream_creation') {
    throw new Error(`Creation delivery not found: ${input.deliveryId}`);
  }
  if (input.clientKey && delivery.clientKey === input.clientKey) {
    if (delivery.decisionStatus === 'revision_requested') {
      const child = deps.repo.findDeliveryByClientKey?.(`${input.clientKey}:rev`);
      return { delivery, ...(child ? { revision: { delivery: child, taskId: child.taskId, deduplicated: true } } : {}) };
    }
    if (delivery.decisionStatus === 'selected' || delivery.decisionStatus === 'rejected') {
      return { delivery };
    }
  }

  if (input.action === 'select') {
    if (delivery.decisionStatus !== 'awaiting_review') {
      throw Object.assign(new Error('该预览已处理或尚未生成可播放媒体，请刷新页面'), { code: 'CONFLICT' });
    }
    const liveSha = delivery.previewPath
      ? (deps.inspectArtifact?.(delivery.previewPath)?.sha256 ?? deps.hashArtifact?.(delivery.previewPath) ?? undefined)
      : undefined;
    const check = verifyPreviewMatch(input.expectedSha256, delivery.previewSha256, liveSha);
    if (!check.ok) throw Object.assign(new Error(check.reason || '预览一致性校验失败'), { code: 'PREVIEW_MISMATCH' });
    const updated = transitionDecision(deps.repo, delivery.id, 'awaiting_review', {
      status: 'read', decisionStatus: 'selected',
      decisionReason: input.reason?.trim() || '已确认并选定当前预览版本', clientKey: input.clientKey,
    });
    if (!updated) throw Object.assign(new Error('该预览已由其他操作更新，请刷新'), { code: 'CONFLICT' });
    return { delivery: updated };
  }

  const reason = input.reason?.trim() || (input.action === 'reject' ? '用户拒绝当前选题方案' : '');
  if (!reason) throw Object.assign(new Error('请提供具体修改理由'), { code: 'REASON_REQUIRED' });

  if (input.action === 'reject') {
    const allowedReject = !delivery.decisionStatus || delivery.decisionStatus === 'awaiting_review' || delivery.decisionStatus === 'script_ready';
    if (!allowedReject) {
      throw Object.assign(new Error('该预览已处理，请刷新页面查看最新状态'), { code: 'CONFLICT' });
    }
    const updated = transitionDecision(deps.repo, delivery.id, delivery.decisionStatus ?? null, {
      status: 'failed', decisionStatus: 'rejected',
      decisionReason: reason.slice(0, 240), clientKey: input.clientKey,
    });
    if (!updated) throw Object.assign(new Error('该预览已由其他操作更新，请刷新'), { code: 'CONFLICT' });
    deps.repo.recordFeedback({
      discoveryId: delivery.discoveryId, scope: 'user', kind: 'dismiss', note: `creation_reject: ${reason.slice(0, 180)}`,
    });
    return { delivery: updated };
  }

  if (delivery.decisionStatus !== 'awaiting_review') {
    throw Object.assign(new Error('该预览已处理，请刷新页面查看最新状态'), { code: 'CONFLICT' });
  }
  const baseAngle = (delivery.angleKey || 'default').replace(/-rev\d+$/, '');
  const revRe = new RegExp(`^${baseAngle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-rev(\\d+)$`);
  let maxRev = 1;
  for (const row of deps.repo.listDeliveries({ discoveryId: delivery.discoveryId, destinationKind: 'workstream_creation' })) {
    if (row.destinationTarget !== delivery.destinationTarget || !row.angleKey) continue;
    const m = revRe.exec(row.angleKey);
    if (m) maxRev = Math.max(maxRev, Number(m[1]));
  }

  if (deps.repo.commitCreationTask && deps.dispatchCreationTask) {
    const revision = handoff(deps, {
      discoveryId: delivery.discoveryId,
      targetSlug: delivery.destinationTarget,
      angleKey: `${baseAngle}-rev${maxRev + 1}`,
      revisionReason: reason,
      triggeredBy: 'user',
      clientKey: input.clientKey ? `${input.clientKey}:rev` : undefined,
      parentReview: {
        deliveryId: delivery.id,
        expectedDecision: 'awaiting_review',
        decisionReason: reason.slice(0, 240),
        clientKey: input.clientKey,
        feedbackNote: `creation_revise: ${reason.slice(0, 180)}`,
      },
    });
    const updatedParent = deps.repo.getDelivery(delivery.id) ?? delivery;
    return { delivery: updatedParent, revision };
  }

  const claimed = transitionDecision(deps.repo, delivery.id, 'awaiting_review', {
    status: 'read', decisionStatus: 'revision_requested',
    decisionReason: reason.slice(0, 240), clientKey: input.clientKey,
  });
  if (!claimed) {
    throw Object.assign(new Error('该预览已由其他操作提交修改，请刷新'), { code: 'CONFLICT' });
  }

  let revision: CreationHandoffResult;
  try {
    revision = handoff(deps, {
      discoveryId: delivery.discoveryId,
      targetSlug: delivery.destinationTarget,
      angleKey: `${baseAngle}-rev${maxRev + 1}`,
      revisionReason: reason,
      triggeredBy: 'user',
      clientKey: input.clientKey ? `${input.clientKey}:rev` : undefined,
    });
  } catch (err) {
    deps.repo.updateDelivery(delivery.id, {
      status: 'accepted', decisionStatus: 'awaiting_review', decisionReason: null, clientKey: null,
    });
    throw err;
  }

  deps.repo.recordFeedback({
    discoveryId: delivery.discoveryId, scope: 'user', kind: 'make_video', note: `creation_revise: ${reason.slice(0, 180)}`,
  });
  return { delivery: claimed, revision };
}

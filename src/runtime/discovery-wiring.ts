import path from 'node:path';
import type { DiscoveryRepo } from '../contracts/discovery-repo.js';
import type { DiscoverySettings } from '../contracts/discovery-types.js';
import type { TaskTrustedContext } from '../contracts/task-control-types.js';
import type { DispatchTaskInput, TaskRecord } from '../contracts/types.js';
import { isQuietHours } from '../domain/discovery/sharing.js';
import type { NoticeDeliveryHooks } from './notice-delivery.js';

export function createPrivateShareDeliveryHooks(deps: {
  repo: Pick<DiscoveryRepo, 'findDeliveryByMessageId' | 'updateDelivery'>;
  getSettings: () => DiscoverySettings;
}): NoticeDeliveryHooks {
  return {
    canDeliverPrivate: (job, now) => {
      const s = deps.getSettings();
      if (s.privateShareTarget?.trim() !== job.fixedRecipient?.channelId) return 'suspend';
      if (!s.enabled || s.pauseShare || isQuietHours(new Date(now), s.quietHoursStart, s.quietHoursEnd, s.timezone)) {
        return 'defer';
      }
      return 'allow';
    },
    onNoticeSettled: (job) => {
      if (job.audience !== 'private_share') return;
      const del = deps.repo.findDeliveryByMessageId?.(job.item.id);
      if (!del) return;
      if (job.item.status === 'delivered') deps.repo.updateDelivery(del.id, { status: 'accepted', error: null });
      else if (job.item.status === 'uncertain') deps.repo.updateDelivery(del.id, { status: 'pending', error: '私享投递结果未知，等待核实' });
      else deps.repo.updateDelivery(del.id, { status: 'failed', error: '私享投递失败或已暂停' });
    },
  };
}

export function buildCreationDispatchContext(
  workspaceDir: string,
  input: DispatchTaskInput,
  persistTask?: (task: TaskRecord) => void,
): TaskTrustedContext<TaskRecord> {
  const payload = input.payload as { triggeredBy?: unknown; previewOnly?: unknown } | undefined;
  const targetSlug = typeof input.project === 'string' ? input.project.trim() : '';
  const previewOnly = payload?.previewOnly === true;
  const roots = [path.join(workspaceDir, 'artifacts')];
  if (targetSlug) roots.push(path.join(workspaceDir, 'sandbox', 'workstreams', targetSlug));
  return {
    origin: payload?.triggeredBy === 'user' ? 'user_web' : 'discovery',
    readOnly: false,
    previewOnly,
    denyPlatformWrites: previewOnly,
    allowedWriteRoots: roots,
    persistTask,
  };
}

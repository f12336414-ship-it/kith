import { createHash, randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type {
  EmailSendInput,
  EmailSendResult,
  ExternalActionFinishInput,
  ExternalActionListQuery,
  ExternalActionRecord,
  ExternalActionRepo,
  ExternalActionReserveInput,
  ExternalActionReserveResult,
  NotifierPort,
} from '../contracts/ports.js';
import { redactSecrets } from '../kernel/dlp.js';

function normalizeText(raw: string | undefined): string {
  return (raw ?? '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

export function computeExternalActionHash(input: ExternalActionReserveInput): string {
  const payload = JSON.stringify({
    platform: input.platform.trim().toLowerCase(),
    account: input.account.trim().toLowerCase(),
    actionType: input.actionType.trim().toLowerCase(),
    targetHint: normalizeText(input.targetHint).toLowerCase(),
    title: normalizeText(input.title),
    content: normalizeText(input.content),
    mediaKeys: [...(input.mediaKeys ?? [])].map((m) => normalizeText(m)).filter(Boolean).sort(),
  });
  return createHash('sha256').update(payload).digest('hex');
}

function isPreSendValidationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:invalid|missing|not found|unauthorized|no recipients|no email account|empty)\b/i.test(msg);
}

export interface ExternalActionGuardDeps {
  repo: ExternalActionRepo;
  eventBus: EventBusPort;
  notifier?: NotifierPort;
}

export class ExternalActionGuard {
  private readonly unsubs: Array<() => void> = [];

  constructor(private readonly deps: ExternalActionGuardDeps) {}

  start(): void {
    if (this.unsubs.length > 0) return;
    this.unsubs.push(
      this.deps.eventBus.on('task.completed', ({ receipt }) => this.reconcileTaskEnd(receipt.taskId)),
      this.deps.eventBus.on('task.cancelled', ({ taskId }) => this.reconcileTaskEnd(taskId))
    );
  }

  dispose(): void {
    for (const off of this.unsubs.splice(0)) off();
  }

  reconcileOnStartup(): ExternalActionRecord[] {
    return this.deps.repo.markAllReservedUncertain(
      'Service restarted before external action was confirmed; verify live platform before retrying.'
    );
  }

  reconcileTaskEnd(taskId: string): ExternalActionRecord[] {
    const updated = this.deps.repo.markTaskReservedUncertain(
      taskId,
      `Task ${taskId} ended with reserved action unconfirmed; verify on platform before retrying.`
    );
    if (updated.length > 0) {
      const desc = updated.map((a) => `${a.platform}:${a.account}${a.title ? ` (${a.title.slice(0, 40)})` : ''}`).join(', ');
      void this.deps.notifier?.notify(
        '外部发布结果待核对',
        `任务 ${taskId} 结束时仍有 ${updated.length} 个未核验的外发动作（${desc}），已自动标记为 uncertain 并禁止重复自动发送，请人工确认。`,
        'urgent'
      );
    }
    return updated;
  }

  reserve(input: ExternalActionReserveInput): ExternalActionReserveResult {
    const platform = input.platform.trim().toLowerCase();
    const account = input.account.trim().toLowerCase();
    const actionType = input.actionType.trim().toLowerCase();
    if (!platform || !account || !actionType || !input.content.trim()) {
      throw new Error('platform, account, actionType, and non-empty content are required.');
    }
    return this.deps.repo.reserve({
      id: `act_${randomUUID().slice(0, 12)}`,
      taskId: input.taskId,
      scopeId: input.scopeId ?? 'main',
      platform,
      account,
      actionType,
      contentHash: computeExternalActionHash(input),
      title: input.title ? redactSecrets(input.title.trim()).slice(0, 200) : undefined,
      targetHint: input.targetHint ? redactSecrets(input.targetHint.trim()).slice(0, 200) : undefined,
    });
  }

  finish(input: ExternalActionFinishInput): { updated: boolean; action: ExternalActionRecord | null } {
    const cleanNote = input.note ? redactSecrets(input.note).slice(0, 500) : undefined;
    const action = this.deps.repo.finish({
      ...input,
      externalUrl: input.externalUrl?.trim() || undefined,
      externalId: input.externalId?.trim() || undefined,
      note: cleanNote,
    });
    if (action && input.status === 'uncertain') {
      void this.deps.notifier?.notify(
        '外部操作结果不确定',
        `${action.platform}:${action.account}${action.title ? `「${action.title.slice(0, 40)}」` : ''} 未能核验发布结果，已锁定防重，请人工检查线上后再处理。`,
        'urgent'
      );
    }
    return { updated: Boolean(action), action };
  }

  list(query?: ExternalActionListQuery): { actions: ExternalActionRecord[] } {
    return { actions: this.deps.repo.listRecent(query) };
  }

  async guardEmailSend(
    input: EmailSendInput,
    taskId: string | undefined,
    scopeId: string,
    sendFn: () => Promise<EmailSendResult>
  ): Promise<EmailSendResult> {
    const recipients = [...input.to].map((s) => s.trim().toLowerCase()).sort().join(',');
    const resv = this.reserve({
      platform: 'email',
      account: (input.account || 'default').trim().toLowerCase(),
      actionType: 'send',
      targetHint: recipients,
      title: input.subject,
      content: `${input.text}\n${input.html ?? ''}`,
      taskId,
      scopeId,
    });
    if (!resv.allowed || !resv.actionId) {
      throw new Error(`Duplicate or uncertain email blocked (${resv.status}): ${resv.reason || 'check kith_action_list'}`);
    }
    try {
      const sent = await sendFn();
      this.finish({ actionId: resv.actionId, status: 'confirmed', externalId: sent.messageId, note: `Sent to ${recipients}` });
      return sent;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      const status = isPreSendValidationError(err) ? 'failed_safe' : 'uncertain';
      this.finish({ actionId: resv.actionId, status, note: msg });
      throw err;
    }
  }
}

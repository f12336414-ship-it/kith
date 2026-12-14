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
    let targetKey = input.targetKey?.trim().toLowerCase() || undefined;
    if (!targetKey && (actionType === 'reply' || actionType === 'comment_reply') && input.targetHint) {
      const m = /(?:comment[_-]?id[:=]?|#)([a-zA-Z0-9_-]{4,})/i.exec(input.targetHint);
      if (m) targetKey = `comment:${m[1].toLowerCase()}`;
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
      targetKey,
    });
  }

  finish(input: ExternalActionFinishInput, owner: {taskId: string; scopeId: string}, expected: 'reserved' | 'uncertain' = 'reserved') {
    const cleanNote = input.note ? redactSecrets(input.note).slice(0, 500) : undefined;
    const action = this.deps.repo.finish({
      ...input,
      externalUrl: input.externalUrl?.trim() || undefined,
      externalId: input.externalId?.trim() || undefined,
      note: cleanNote,
    }, owner, expected);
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
    taskId: string,
    scopeId: string,
    sendFn: () => Promise<EmailSendResult>
  ): Promise<EmailSendResult> {
    const addresses = (list: string[] = []) => [...new Set(list.map(s => s.trim().toLowerCase()))].sort();
    const recipients = addresses(input.to).join(',');
    const owner = { taskId, scopeId };
    const envelope = JSON.stringify([addresses(input.cc), addresses(input.bcc), input.replyTo?.trim().toLowerCase() ?? '']);
    const resv = this.reserve({
      platform: 'email',
      account: (input.account || 'default').trim().toLowerCase(),
      actionType: 'send',
      targetHint: recipients,
      title: input.subject,
      mediaKeys: input.cc?.length || input.bcc?.length || input.replyTo ? [createHash('sha256').update(envelope).digest('hex')] : [],
      content: `${input.text}\n${input.html ?? ''}`,
      taskId,
      scopeId,
    });
    if (!resv.allowed || !resv.actionId) {
      throw new Error(`Duplicate or uncertain email blocked (${resv.status}): ${resv.reason || 'check kith_action_list'}`);
    }
    let sent: EmailSendResult;
    try {
      sent = await sendFn();
    } catch (err) {
      // SMTP errors may arrive after server acceptance. Never infer safe replay from error text.
      this.finish({ actionId: resv.actionId, status: 'uncertain', note: 'SMTP 未能核实发送结果' }, owner);
      throw err;
    }
    const status = sent.rejected?.length ? 'uncertain' : 'confirmed';
    const result = this.finish({ actionId: resv.actionId, status, externalId: sent.messageId, note: 'SMTP ' + status }, owner);
    if (!result.updated || status === 'uncertain') throw new Error('发送结果待核实，请勿重发');
    return sent;
  }
}

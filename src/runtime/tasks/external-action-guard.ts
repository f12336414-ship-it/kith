import { createHash, randomUUID } from 'node:crypto';
import type { EventBusPort } from '../../contracts/events.js';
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
} from '../../contracts/ports.js';
import { isTrustedEvidenceSource, isTrustedVerificationEvidence } from '../../contracts/external-action-types.js';
import { mailAddress, mailAddressList, type MailMandateStore, type MailSendPermit } from '../../contracts/mail-mandates.js';
import type { CsdnActionInput, CsdnDispatchPermit, CsdnMandateStore, CsdnPublishResult } from '../../contracts/csdn-mandates.js';
import { buildMailAction } from '../permissions/mail-intent.js';
import { guardCsdnPublish } from './csdn-action-guard.js';
import { redactSecrets } from '../../kernel/dlp.js';

function isValidPublicHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return Boolean(host) && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && !host.endsWith('.local');
  } catch {
    return false;
  }
}

export function isTrustedActionEvidence(action: Pick<ExternalActionRecord, 'status' | 'evidenceSource'>): boolean {
  return action.status === 'confirmed' && isTrustedEvidenceSource(action.evidenceSource);
}

export { isTrustedVerificationEvidence };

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
  mailMandates?: MailMandateStore;
  csdnMandates?: CsdnMandateStore;
  eventBus: EventBusPort;
  notifier?: NotifierPort;
}

function normalizeExternalActionType(raw: string): string {
  const clean = raw.trim().toLowerCase();
  return clean === 'comment_reply' || clean === 'reply_comment' ? 'reply' : clean;
}

export function normalizeExternalTargetKey(
  platform: string,
  rawActionType: string,
  rawTargetKey?: string,
  targetHint?: string
): string | undefined {
  const actionType = normalizeExternalActionType(rawActionType);
  const raw = rawTargetKey?.trim().toLowerCase() || '';
  const hint = targetHint?.trim().toLowerCase() || '';
  const plat = platform.trim().toLowerCase();
  if (actionType === 'reply') {
    for (const src of [raw, hint]) {
      if (!src) continue;
      const hashOrParam = /(?:comment[_-]?id[:=]?|#)([a-z0-9_-]{2,})\b/i.exec(src);
      if (hashOrParam) return `comment:${hashOrParam[1].toLowerCase()}`;
      const colonComment = /^(?:[a-z0-9_-]+:)?comment:([a-z0-9_-]{2,})$/i.exec(src);
      if (colonComment) return `comment:${colonComment[1].toLowerCase()}`;
      const triple = /^[a-z0-9_-]+:[a-z0-9_-]+:([a-z0-9_-]{2,})$/i.exec(src);
      if (triple && triple[1] !== 'count') return `comment:${triple[1].toLowerCase()}`;
      if (plat && src.startsWith(`${plat}:`)) {
        const rest = src.slice(plat.length + 1);
        if (/^[a-z0-9_-]{2,}$/i.test(rest)) return `comment:${rest}`;
      }
    }
    if (raw && !raw.includes('://') && /^[a-z0-9_-]{2,}$/i.test(raw)) return `comment:${raw}`;
  }
  if (!raw) return undefined;
  const platPrefix = plat + ':';
  return raw.startsWith(platPrefix) && raw.includes(':comment:') ? raw.slice(platPrefix.length) : raw;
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

  reserve(input: ExternalActionReserveInput, recordInTx?: (id: string) => void): ExternalActionReserveResult {
    const platform = input.platform.trim().toLowerCase();
    if (platform === 'email' && !recordInTx) throw new Error('Email reservations belong to the SMTP adapter');
    const account = input.account.trim().toLowerCase();
    const actionType = normalizeExternalActionType(input.actionType);
    if (!platform || !account || !actionType || !input.content.trim()) {
      throw new Error('platform, account, actionType, and non-empty content are required.');
    }
    const publishIntentId = input.publishIntentId?.trim().toLowerCase()
      || (actionType === 'reply' && input.targetKey ? `${platform}:${normalizeExternalTargetKey(platform, actionType, input.targetKey, input.targetHint) ?? input.targetKey.trim().toLowerCase()}` : undefined);
    const targetKey = normalizeExternalTargetKey(platform, actionType, input.targetKey ?? (publishIntentId ? `intent:${publishIntentId}` : undefined), input.targetHint);
    return this.deps.repo.reserve({
      id: `act_${randomUUID().slice(0, 12)}`,
      taskId: input.taskId,
      attemptId: input.attemptId,
      scopeId: input.scopeId ?? 'main',
      platform,
      account,
      actionType,
      contentHash: computeExternalActionHash({ ...input, actionType }),
      title: input.title ? redactSecrets(input.title.trim()).slice(0, 200) : undefined,
      targetHint: input.targetHint ? redactSecrets(input.targetHint.trim()).slice(0, 200) : undefined,
      targetKey,
      publishIntentId,
    }, recordInTx);
  }

  finish(
    input: ExternalActionFinishInput,
    owner: { taskId: string; scopeId: string },
    expected: 'reserved' | 'uncertain' = 'reserved',
    evidenceSource = 'runtime'
  ) {
    const cleanNote = input.note ? redactSecrets(input.note).slice(0, 500) : undefined;
    const extId = input.externalId?.trim() || undefined;
    const extUrl = input.externalUrl?.trim() || undefined;
    if (evidenceSource === 'model_reconcile' && input.status === 'confirmed' && !isValidPublicHttpUrl(extUrl)) {
      return { updated: false, action: null };
    }
    let nextStatus = input.status;
    let effectiveNote = cleanNote;
    if (evidenceSource === 'model_reported' && input.status === 'confirmed' && !extId && !extUrl) {
      nextStatus = 'uncertain';
      effectiveNote = `${cleanNote ? cleanNote + '；' : ''}缺少可核验的外部回执 ID 或链接，已保留待核实`.slice(0, 500);
    }
    const action = this.deps.repo.finish({
      ...input,
      status: nextStatus,
      externalUrl: extUrl,
      externalId: extId,
      note: effectiveNote,
    }, owner, expected, evidenceSource);
    if (action && nextStatus === 'uncertain') {
      void this.deps.notifier?.notify(
        '外部操作结果不确定',
        `${action.platform}:${action.account}${action.title ? `「${action.title.slice(0, 40)}」` : ''} 未能核验发布结果，已锁定防重，请人工检查线上后再处理。`,
        'urgent'
      );
    }
    return { updated: Boolean(action), action };
  }

  reconcileByUser(input: ExternalActionFinishInput, owner: { taskId: string; scopeId: string }) {
    return this.finish(input, owner, 'uncertain', 'user_reconcile');
  }

  list(query?: ExternalActionListQuery): { actions: ExternalActionRecord[] } {
    return { actions: this.deps.repo.listRecent(query) };
  }

  async guardEmailSend(
    input: EmailSendInput,
    taskId: string,
    scopeId: string,
    sendFn: (input: EmailSendInput) => Promise<EmailSendResult>,
    identity: {id: string; email: string}, permit?: MailSendPermit, attemptId?: string,
  ): Promise<EmailSendResult> {
    const store = this.deps.mailMandates;
    if (!store || !permit || permit.taskId !== taskId) throw new Error('Authenticated mail approval required');
    const normalized = buildMailAction(input, identity);
    const { intent } = normalized;
    input = normalized.input;
    const addresses = (list: string[] = []) => [...new Set(list.map(s => s.trim().toLowerCase()))].sort();
    const recipients = addresses(input.to).join(',');
    const owner = { taskId, scopeId };
    const envelope = JSON.stringify([addresses(input.cc), addresses(input.bcc), input.replyTo?.trim().toLowerCase() ?? '']);
    const resv = this.reserve({
      platform: 'email',
      account: intent.sender,
      actionType: 'send',
      targetHint: recipients,
      title: input.subject,
      mediaKeys: input.cc?.length || input.bcc?.length || input.replyTo ? [createHash('sha256').update(envelope).digest('hex')] : [],
      content: `${input.text}\n${input.html ?? ''}`,
      taskId,
      attemptId,
      scopeId,
    }, id => store.recordReservation(id, intent, permit));
    if (!resv.allowed || !resv.actionId) {
      throw new Error(`Duplicate or uncertain email blocked (${resv.status}): ${resv.reason || 'check kith_action_list'}`);
    }
    try {
      store.commitToSend(resv.actionId, intent, permit);
    } catch (err) {
      this.finish({ actionId: resv.actionId, status: 'failed_safe', note: 'SMTP not started' }, owner, 'reserved', 'adapter');
      throw err;
    }
    let sent: EmailSendResult;
    let complete = false;
    try {
      sent = await sendFn(input);
      const envelope = [...new Set([...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])])].sort();
      const accepted = mailAddressList(sent.accepted, 0);
      complete = sent.ok && sent.accountId === identity.id && mailAddress(sent.from) === intent.sender && Boolean(sent.messageId) &&
        Array.isArray(sent.rejected) && !sent.rejected.length && JSON.stringify(accepted) === JSON.stringify(envelope);
    } catch (err) {
      // SMTP errors may arrive after server acceptance. Never infer safe replay from error text.
      this.finish({ actionId: resv.actionId, status: 'uncertain', note: 'SMTP 未能核实发送结果' }, owner, 'reserved', 'adapter');
      throw err;
    }
    const status = complete ? 'confirmed' : 'uncertain';
    const result = this.finish({ actionId: resv.actionId, status, externalId: sent.messageId, note: 'SMTP ' + status }, owner, 'reserved', 'adapter');
    if (!result.updated || status === 'uncertain') throw new Error('发送结果待核实，请勿重发');
    return sent;
  }

  guardCsdnAction(
    input: CsdnActionInput,
    taskId: string,
    scopeId: string,
    publishFn: (input: CsdnActionInput) => Promise<CsdnPublishResult>,
    permit?: CsdnDispatchPermit,
    attemptId?: string,
  ): Promise<CsdnPublishResult> {
    return guardCsdnPublish(this, this.deps.csdnMandates, input, taskId, scopeId, publishFn, permit, attemptId);
  }
}

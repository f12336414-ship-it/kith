import { randomUUID } from 'node:crypto';
import {
  ApprovalConfigError, RULES, type ApprovalExplanation, type Grant, type PermissionEntry, type PermissionJournal,
} from '../../contracts/permissions.js';
import type { ApprovalRepo, NotifierPort } from '../../contracts/ports.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import type { PermissionRequest, TaskRecord } from '../../contracts/types.js';
import type { EventBusPort } from '../../contracts/events.js';
import { redactJson, redactSecrets } from '../../kernel/dlp.js';
import { approvalToolName, formatApprovalNotification, formatApprovalTitle } from './approval-title.js';
import { canReuse } from './permission-match.js';
import type { PermissionVerdict } from './permission-policy.js';

export function decisionEntry(taskId: string, v: PermissionVerdict): PermissionEntry {
  const { facts, rule, decision, source, notification, notificationSource, detail } = v;
  return { ...facts, taskId, time: new Date().toISOString(), rule, decision, source, notification, notificationSource, reason: detail };
}

type Status = 'approved' | 'denied';
interface Pending {
  entry: PermissionEntry;
  explanation: ApprovalExplanation;
  resolve: (decision: Status) => void;
  grant: (grant: 'task' | 'scope') => void;
}

export class ApprovalQueue {
  private readonly pending = new Map<string, Pending>();
  private readonly digest = new Map<string, string>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly repo: ApprovalRepo, private readonly bus: EventBusPort,
    private readonly notifier: NotifierPort, private readonly workspaceDir?: string,
    private readonly journal?: PermissionJournal, private readonly recordNotice?: (scope: string, text: string) => void,
    private readonly digestMs = 5 * 60_000) {}

  listPending() {
    return this.repo.listPending().map(row => ({ ...row, explanation: this.pending.get(row.id)?.explanation }));
  }

  create(task: TaskRecord, req: PermissionRequest, v: PermissionVerdict, reason: string, prefix: string,
    grant: Pending['grant']) {
    const id = 'appr_' + randomUUID().slice(0, 8);
    const entry = { ...decisionEntry(task.id, v), approvalId: id };
    const { scopeId, platform, account, decision, source, notification, notificationSource, rule } = entry;
    if (rule === 'read' || rule === 'action') throw new Error('Unexpected permission prompt');
    const { label, impact } = RULES[rule];
    const explanation = { scopeId, platform, account, label, impact, rule, ...(v.mailReview ? { mailReview: v.mailReview } : {}), reason: redactSecrets(reason), decision, source, notification,
      notificationSource, reusable: source !== '长期记忆约束' && source !== '本地执行策略' && canReuse(entry, rule) };
    const target = [scopeId, platform, account].filter(Boolean).join(' / ');
    const title = prefix + formatApprovalTitle(reason, req, this.workspaceDir);
    const toolName = approvalToolName(req);
    const record: ApprovalRecord = { id, taskId: task.id, toolName, title,
      rawInputJson: req.rawInput !== undefined ? redactJson(req.rawInput) : undefined,
      status: 'pending', createdAt: entry.time };
    const answer = new Promise<Status>(resolve => this.pending.set(id, { entry, explanation, resolve, grant }));
    try {
      this.journal?.append(entry);
      this.repo.create(record);
    } catch (error) {
      this.pending.delete(id);
      throw error;
    }
    const announce = () => {
      this.bus.emit('task.approval_needed', { approvalId: id, taskId: task.id, toolName, title });
      if (!this.pending.has(id) || notification === 'inbox') return;
      const context = target + ' · ' + label + '（' + source + '）';
      if (notification === 'digest') this.enqueue(id, context);
      else this.send('Kith 审批请求', formatApprovalNotification(id, task.title, context + ' ' + title, rule === 'mail'));
    };
    return { id, title, toolName, answer, announce };
  }

  resolve(id: string, decision: Status, reason?: string, grant: Grant = 'once') {
    const row = this.repo.getById(id);
    const waiter = this.pending.get(id);
    if (!row || row.status !== 'pending') return row;
    if (grant !== 'once') {
      if (!waiter?.explanation.reusable || decision !== 'approved' || !['task', 'scope'].includes(grant)) {
        throw new ApprovalConfigError('此操作不支持扩大授权。');
      }
      waiter.grant(grant);
    }
    const updated = this.repo.resolve(id, decision, reason);
    this.pending.delete(id);
    this.digest.delete(id);
    waiter?.resolve(decision);
    if (waiter) this.journal?.append({ ...waiter.entry, outcome: decision === 'approved' ? grant : decision });
    this.bus.emit('task.approval_resolved', { approvalId: id, taskId: row.taskId, decision });
    return updated;
  }

  cancel(id: string, reason: string) {
    if (!this.pending.has(id)) return;
    try {
      this.resolve(id, 'denied', reason);
    } catch (err) {
      console.warn('[kith] Approval interruption:', id, redactSecrets(String(err)));
    } finally {
      this.pending.get(id)?.resolve('denied');
      this.pending.delete(id);
      this.digest.delete(id);
    }
  }

  clear(taskId?: string) {
    if (!taskId) clearTimeout(this.timer);
    for (const [id, waiter] of this.pending) {
      if (!taskId || taskId === waiter.entry.taskId) this.cancel(id, taskId ? 'Task cancelled' : 'Service stopping');
    }
  }

  private send(title: string, body: string) {
    void this.notifier.notify(title, body, 'urgent').catch(() => undefined);
    this.recordNotice?.('main', '[' + title + ']\n' + body);
  }

  private enqueue(id: string, text: string) {
    this.digest.set(id, text);
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      if (!this.digest.size) return;
      const rows = [...this.digest].map(([key, line]) => key + ' · ' + line);
      this.digest.clear();
      this.send('Kith 审批汇总', rows.join('\n') + '\n请在权限中心查看详情，或回复「确认 编号」「拒绝 编号」。');
    }, this.digestMs).unref();
  }
}

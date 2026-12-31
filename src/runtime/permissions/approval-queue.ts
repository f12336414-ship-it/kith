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
import type { PermissionVerdict } from './permission-policy.js';

export function decisionEntry(taskId: string, v: PermissionVerdict): PermissionEntry {
  const { facts, rule, decision, source, notification, notificationSource, detail } = v;
  return { ...facts, taskId, time: new Date().toISOString(), rule, decision, source, notification, notificationSource, reason: detail };
}

type Decision = 'approved' | 'denied';
export type ApprovalOutcome = Decision | 'shutdown';
interface Pending {
  entry: PermissionEntry;
  explanation: ApprovalExplanation;
  resolve: (decision: ApprovalOutcome) => void;
}
export interface DurableApprovalMeta {
  attemptId?: string;
  actionDigest?: string;
  targetKey?: string;
  expiresAt?: string;
}

const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60_000;

function parseExplanation(json?: string): ApprovalExplanation | undefined {
  if (!json) return undefined;
  try { return JSON.parse(json) as ApprovalExplanation; } catch { return undefined; }
}

export class ApprovalQueue {
  private readonly pending = new Map<string, Pending>();
  private readonly digest = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private onColdResolved?: (record: ApprovalRecord, decision: Decision) => void;

  constructor(private readonly repo: ApprovalRepo, private readonly bus: EventBusPort,
    private readonly notifier: NotifierPort, private readonly workspaceDir?: string,
    private readonly journal?: PermissionJournal, private readonly recordNotice?: (scope: string, text: string) => void,
    private readonly digestMs = 5 * 60_000) {}

  setColdResolvedHandler(handler: (record: ApprovalRecord, decision: Decision) => void): void {
    this.onColdResolved = handler;
  }

  listPending() {
    return this.repo.listPending().map(row => ({
      ...row,
      explanation: this.pending.get(row.id)?.explanation ?? parseExplanation(row.explanationJson),
    }));
  }

  create(task: TaskRecord, req: PermissionRequest, v: PermissionVerdict, reason: string, prefix: string, meta: DurableApprovalMeta = {}) {
    const id = 'appr_' + randomUUID().slice(0, 8);
    const entry = { ...decisionEntry(task.id, v), approvalId: id };
    const { scopeId, platform, account, decision, source, notification, notificationSource, rule } = entry;
    if (rule === 'read' || rule === 'action') throw new Error('Unexpected permission prompt');
    const { label, impact } = RULES[rule];
    const explanation: ApprovalExplanation = {
      scopeId, platform, account, label, impact, rule,
      ...(v.mailReview ? { mailReview: v.mailReview } : {}),
      ...(v.csdnReview ? { csdnReview: v.csdnReview } : {}),
      reason: redactSecrets(reason), decision, source, notification, notificationSource,
    };
    const target = [scopeId, platform, account].filter(Boolean).join(' / ');
    const title = prefix + formatApprovalTitle(reason, req, this.workspaceDir);
    const toolName = approvalToolName(req);
    const expiresAt = meta.expiresAt ?? new Date(Date.now() + DEFAULT_APPROVAL_TTL_MS).toISOString();
    const record: ApprovalRecord = {
      id, taskId: task.id, attemptId: meta.attemptId, toolName, title,
      rawInputJson: req.rawInput !== undefined ? redactJson(req.rawInput) : undefined,
      actionDigest: meta.actionDigest, rule, targetKey: meta.targetKey,
      explanationJson: JSON.stringify(explanation), expiresAt,
      status: 'pending', createdAt: entry.time,
    };
    const answer = new Promise<ApprovalOutcome>(resolve => this.pending.set(id, { entry, explanation, resolve }));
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
      else this.send('Kith 审批请求', formatApprovalNotification(id, task.title, context + ' ' + title));
    };
    return { id, title, toolName, answer, announce };
  }

  resolve(id: string, decision: Decision, reason?: string, grant: Grant = 'once') {
    const row = this.repo.getById(id);
    const waiter = this.pending.get(id);
    if (!row || row.status !== 'pending') return row;
    if (grant !== 'once') throw new ApprovalConfigError('只支持本次精确操作确认。');
    const updated = this.repo.resolve(id, decision, reason);
    this.pending.delete(id);
    this.digest.delete(id);
    waiter?.resolve(decision);
    if (waiter) this.journal?.append({ ...waiter.entry, outcome: decision === 'approved' ? grant : decision });
    this.bus.emit('task.approval_resolved', { approvalId: id, taskId: row.taskId, decision });
    if (!waiter && updated && updated.status === decision) {
      this.onColdResolved?.(updated, decision);
    }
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

  /** Detach live in-memory waiters during graceful service shutdown without mutating durable DB rows. */
  detachAll() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.digest.clear();
    const waiters = [...this.pending.values()];
    this.pending.clear();
    for (const waiter of waiters) waiter.resolve('shutdown');
  }

  clear(taskId?: string) {
    if (!taskId) clearTimeout(this.timer);
    const reason = taskId ? 'Task cancelled' : 'Service stopping';
    for (const [id, waiter] of this.pending) {
      if (!taskId || taskId === waiter.entry.taskId) this.cancel(id, reason);
    }
    if (!taskId) return;
    // Also close durable DB pending approvals for cold/restarted tasks with no in-memory waiter.
    const persisted = this.repo.listByTask
      ? this.repo.listByTask(taskId)
      : this.repo.listPending().filter((row) => row.taskId === taskId);
    for (const row of persisted) {
      if (row.status !== 'pending') continue;
      const updated = this.repo.resolve(row.id, 'denied', reason);
      this.digest.delete(row.id);
      if (updated && updated.status === 'denied') {
        this.bus.emit('task.approval_resolved', { approvalId: row.id, taskId: row.taskId, decision: 'denied' });
      }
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
      this.send('Kith 审批汇总', rows.join('\n') + '\n请到已配对的 Kith 网页核对详情后确认；也可回复「拒绝 编号」。');
    }, this.digestMs).unref();
  }
}

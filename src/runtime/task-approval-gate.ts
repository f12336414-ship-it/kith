import type { ApprovalPolicy, InternalToolName } from '../contracts/permissions.js';
import { ApprovalTickets } from './approval-tickets.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { EventBusPort } from '../contracts/events.js';
import type { ApprovalRepo, NotifierPort, TaskRepo } from '../contracts/ports.js';
import type { ApprovalRecord } from '../contracts/runtime-types.js';
import type { PermissionDecision, PermissionRequest, TaskRecord } from '../contracts/types.js';
import { redactJson, redactSecrets } from '../kernel/dlp.js';
import { decideTaskPermission, extractCommandText, extractTargetPaths, internalToolName } from './permission-policy.js';
import { ResourceLockManager } from './resource-lock.js';
import type { TaskPlatforms } from './task-platforms.js';

export interface ActiveTaskContext {
  platforms?: TaskPlatforms;
  task: TaskRecord;
  resourceKeys: string[];
  traceEvents: Array<Record<string, unknown>>;
  allowedWriteRoots?: readonly string[];
  cwd?: string;
  signal?: AbortSignal;
  acceptingTools?: boolean;
  onLocksReleased: () => void;
}

interface PendingWaiter {
  taskId: string;
  resolve: (decision: 'approved' | 'denied') => void;
}

const ALLOW_OPTIONS = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
];
const cancelled = (reason: string): PermissionDecision => ({ outcome: 'cancelled', reason });

function formatApprovalTitle(reason: string, req: PermissionRequest, workspaceDir?: string): string {
  const tool = internalToolName(req.toolName);
  const raw = req.rawInput as Record<string, unknown> | undefined;
  let label = extractCommandText(req);
  if (tool === 'kith_sandbox_exec' && typeof raw?.workDir === 'string') {
    const dir = workspaceDir && path.isAbsolute(raw.workDir) ? path.relative(workspaceDir, raw.workDir) : raw.workDir;
    label = `${raw.allowNetwork ? 'net=ON' : 'net=OFF'} | dir=${dir.replace(/\\/g, '/')} | ${label}`;
  } else if (tool === 'kith_send_email') {
    const recipients = ['to', 'cc'].flatMap((field) => Array.isArray(raw?.[field]) ? raw[field].map(String) : []);
    if (Array.isArray(raw?.bcc) && raw.bcc.length) recipients.push('密送 ' + raw.bcc.length + ' 人');
    label = `${String(raw?.account ?? '默认邮箱')} → ${recipients.join(', ')} | 主题: ${String(raw?.subject ?? '')}`;
  } else if (tool === 'kith_action_reconcile') {
    label = [raw?.actionId, raw?.status, raw?.note].join(' · ');
  } else if (tool === 'kith_register_l2_tool') {
    label = `${String(raw?.toolName ?? '')}/${String(raw?.scriptFilename ?? '')} | ${String(raw?.testCommand ?? '')}`;
  } else if (req.kind && ['edit', 'move', 'delete', 'read', 'search'].includes(req.kind)) {
    label = extractTargetPaths(req) || label;
  }
  return `[${reason}] ${redactSecrets(label).replace(/\s+/g, ' ').trim().slice(0, 180)}`;
}

export class TaskApprovalGate {
  private readonly waiters = new Map<string, PendingWaiter>();
  private readonly turns = new Map<string, Promise<void>>();
  private readonly tickets: ApprovalTickets;
  private activeTaskLookup?: (taskId: string) => ActiveTaskContext | undefined;
  private disposed = false;

  constructor(
    private readonly taskRepo: TaskRepo,
    private readonly approvalRepo: ApprovalRepo,
    private readonly locks: ResourceLockManager,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly workspaceDir?: string,
    private readonly canonicalizePath?: (target: string) => string,
    private readonly getPolicy?: () => ApprovalPolicy | undefined,
    private readonly senderIdentity?: (selector?: string) => { id: string; email: string }
  ) { this.tickets = new ApprovalTickets(workspaceDir); }

  bindActiveTaskLookup(lookup: (taskId: string) => ActiveTaskContext | undefined): void {
    this.activeTaskLookup = lookup;
  }
  getTaskSignal(taskId: string | undefined): AbortSignal | undefined {
    return taskId ? this.activeTaskLookup?.(taskId)?.signal : undefined;
  }

  async runTaskTool(id: string, tool: InternalToolName, input: Record<string, unknown>,
    run: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> {
    const signal = this.getTaskSignal(id);
    if (!signal || signal.aborted) throw new Error('Requires an active task');
    const resultApproval = await this.authorizeToolCall(id, tool, input);
    if (!resultApproval.approved) throw new Error(resultApproval.reason);
    try {
      signal.throwIfAborted();
      const result = await run(signal);
      resultApproval.completed?.();
      return result;
    } finally { resultApproval.release?.(); }
  }

  async waitForTaskTools(taskId: string): Promise<void> { await this.turns.get(taskId); }

  async extendBudget(active: ActiveTaskContext, used: number, extra: number, context: string): Promise<boolean> {
    const release = await this.enter(active.task.id);
    try {
      if (!this.isAvailable(active)) return false;
      const req: PermissionRequest = {
        sessionId: active.task.id, toolName: 'task_budget', title: '追加工具调用额度',
        rawInput: { used, extra }, options: ALLOW_OPTIONS,
      };
      const reason = '工具额度已用完（' + used + ' 次），同意后追加 ' + extra + ' 次继续原任务，拒绝则停止。' + context.slice(0, 180);
      return await this.admit(active, req, 'budget', reason);
    } finally { release(); }
  }

  async authorizeToolCall(
    taskId: string | undefined, toolName: string, input: Record<string, unknown>
  ): Promise<{ approved: boolean; reason?: string; completed?: () => void; release?: () => void }> {
    const active = taskId ? this.activeTaskLookup?.(taskId) : undefined;
    const tool = internalToolName(toolName);
    if (!active || active.task.id !== taskId || !tool) return { approved: false, reason: 'Tool requires an active task.' };
    const release = await this.enter(active.task.id);
    let authorized = false;
    try {
      if (!this.isAvailable(active)) return { approved: false, reason: 'Requires an active task.' };
      const req: PermissionRequest = {
        sessionId: active.task.id, toolName: tool, title: tool, kind: 'other', rawInput: input, options: ALLOW_OPTIONS,
      };
      if (!await this.admit(active, req, 'execute')) return { approved: false, reason: 'Tool approval denied or cancelled.' };
      authorized = true;
      return { approved: true, release, completed: () => { active.traceEvents.push({ step: 'tool_executed', toolName: tool }); } };
    } finally {
      if (!authorized) release();
    }
  }

  async requestPermission(
    task: TaskRecord, resourceKeys: string[], req: PermissionRequest,
    traceEvents: Array<Record<string, unknown>>, onLocksReleased: () => void,
    allowedWriteRoots?: readonly string[], signal?: AbortSignal, cwd?: string
  ): Promise<PermissionDecision> {
    const active: ActiveTaskContext = { task, resourceKeys, traceEvents, onLocksReleased, allowedWriteRoots, cwd, signal };
    const release = await this.enter(task.id);
    try {
      if (!this.isAvailable(active)) return cancelled('Task cancelled or inactive.');
      const allow = req.options.find(o => o.kind === 'allow_once');
      if (!allow || !await this.admit(active, req, 'provider')) return this.deny(req);
      return { outcome: 'selected', optionId: allow.optionId };
    } finally {
      release();
    }
  }

  resolve(approvalId: string, decision: 'approved' | 'denied', reason?: string): ApprovalRecord | null {
    const existing = this.approvalRepo.getById(approvalId);
    if (!existing || existing.status !== 'pending') return existing;
    const updated = this.approvalRepo.resolve(approvalId, decision, reason);
    const waiter = this.waiters.get(approvalId);
    this.waiters.delete(approvalId);
    waiter?.resolve(decision);
    this.eventBus.emit('task.approval_resolved', { approvalId, taskId: existing.taskId, decision });
    return updated;
  }

  cancelForTask(taskId: string): void {
    this.tickets.clear(taskId);
    for (const [id, waiter] of this.waiters) {
      if (waiter.taskId === taskId) this.resolve(id, 'denied', 'Task cancelled');
    }
  }

  dispose(): void {
    this.disposed = true;
    this.tickets.clear();
    for (const id of this.waiters.keys()) this.resolve(id, 'denied', 'Service stopping');
  }

  private async enter(taskId: string): Promise<() => void> {
    const previous = this.turns.get(taskId) ?? Promise.resolve();
    let unlock!: () => void;
    const current = new Promise<void>((resolve) => { unlock = resolve; });
    const tail = previous.then(() => current);
    this.turns.set(taskId, tail);
    await previous;
    return () => {
      if (this.turns.get(taskId) === tail) this.turns.delete(taskId);
      unlock();
    };
  }
  private isAvailable(active: ActiveTaskContext): boolean {
    if (this.disposed || active.signal?.aborted || active.acceptingTools === false ||
        this.activeTaskLookup?.(active.task.id)?.acceptingTools === false) return false;
    const status = this.taskRepo.getById(active.task.id)?.status;
    return status === 'running' || status === 'waiting_approval';
  }

  private evaluate(active: ActiveTaskContext, req: PermissionRequest) {
    const { task, allowedWriteRoots, cwd } = active;
    return decideTaskPermission(req, {
      scopeId: task.scopeId, policy: this.getPolicy?.(), allowedWriteRoots, cwd,
      workspaceDir: this.workspaceDir, canonicalizePath: this.canonicalizePath,
      fullWorkstream: task.kind === 'workstream-step' && JSON.parse(task.payloadJson).autonomy === 'full',
    });
  }

  private async admit(active: ActiveTaskContext, req: PermissionRequest,
    phase: 'provider' | 'execute' | 'budget', details?: string): Promise<boolean> {
    const { task, traceEvents } = active;
    if (this.senderIdentity && internalToolName(req.toolName) === 'kith_send_email') {
      const input = req.rawInput as Record<string, unknown>;
      const sender = this.senderIdentity(typeof input?.account === 'string' ? input.account : undefined);
      req = { ...req, rawInput: { ...input, account: sender.email, accountId: sender.id } };
    }
    const { decision, rule, reason, effect, tool } = this.evaluate(active, req);
    const event = { toolCallId: req.toolCallId, toolName: req.toolName, kind: req.kind, phase, scopeId: task.scopeId, decision, rule };
    if (decision === 'redirect' || decision === 'deny') {
      traceEvents.push({ step: 'permission_auto_denied', ...event, reason });
      return false;
    }
    if (decision === 'ask') {
      const key = tool && this.tickets.key(task.id, req);
      const hasTicket = phase === 'execute' && key && this.tickets.consume(key);
      if (!hasTicket) {
        if (await this.prompt(active, req, details ?? reason!, rule) !== 'approved' || !this.isAvailable(active)) {
          traceEvents.push({ step: 'permission_refused', ...event });
          return false;
        }
        const current = this.evaluate(active, req).decision;
        if (current === 'deny' || current === 'redirect') {
          traceEvents.push({ step: 'permission_auto_denied', ...event, decision: 'deny', reason: '等待期间审批策略已收紧' });
          return false;
        }
        if (phase === 'provider' && key) this.tickets.issue(key);
      }
    } else if (phase !== 'provider' || !tool) {
      traceEvents.push({ step: 'permission_auto_approved', ...event });
    }
    if (effect && (phase === 'execute' || !tool)) this.taskRepo.markSideEffect(task.id);
    return true;
  }

  private deny(req: PermissionRequest): PermissionDecision {
    const reject = req.options.find((o) => o.kind === 'reject_once');
    return reject ? { outcome: 'selected', optionId: reject.optionId } : cancelled('Denied by approval gate.');
  }

  private async prompt(active: ActiveTaskContext, req: PermissionRequest, reason: string, rule: string): Promise<'approved' | 'denied'> {
    const { task, signal } = active;
    const approvalId = `appr_${randomUUID().slice(0, 8)}`;
    const platform = req.toolName === 'task_budget' ? '' : this.activeTaskLookup?.(task.id)?.platforms?.prefix() ?? '';
    const title = platform + formatApprovalTitle(reason, req, this.workspaceDir);
    const record: ApprovalRecord = {
      id: approvalId, taskId: task.id, toolName: req.toolName, title,
      rawInputJson: req.rawInput !== undefined ? redactJson(req.rawInput) : undefined,
      status: 'pending', createdAt: new Date().toISOString(),
    };
    const answer = new Promise<'approved' | 'denied'>((resolve) => this.waiters.set(approvalId, { taskId: task.id, resolve }));
    const onAbort = () => {
      try {
        this.resolve(approvalId, 'denied', 'Task cancelled');
      } catch (err) {
        console.warn('[kith] Could not persist an interrupted approval:', approvalId, redactSecrets(String(err)));
      } finally {
        this.waiters.get(approvalId)?.resolve('denied');
      }
    };
    try {
      this.approvalRepo.create(record);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.taskRepo.updateStatus(task.id, 'waiting_approval');
      this.locks.releaseAll(task.id);
      active.traceEvents.push({ step: 'approval_paused', approvalId, toolName: req.toolName, reason, rule, scopeId: task.scopeId });
      this.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'waiting_approval', summary: `Awaiting approval ${title}` });
      this.eventBus.emit('task.approval_needed', { approvalId, taskId: task.id, toolName: req.toolName, title });
      void this.notifier.notify('Kith 审批请求', `${task.title}: ${title}`, 'urgent').catch(() => undefined);
      active.onLocksReleased();
      const decision = await answer;
      while (this.isAvailable(active)) {
        if (this.locks.acquire(task.id, active.resourceKeys).acquired) {
          this.taskRepo.updateStatus(task.id, 'running');
          this.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'running', summary: `Approval ${decision}; resumed.` });
          return decision;
        }
        await delay(40, undefined, { signal }).catch(() => undefined);
      }
      return 'denied';
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (this.waiters.delete(approvalId) && this.approvalRepo.getById(approvalId)?.status === 'pending') {
        this.approvalRepo.resolve(approvalId, 'denied', 'Approval interrupted');
      }
    }
  }

}

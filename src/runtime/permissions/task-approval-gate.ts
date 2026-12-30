import { requiresPlanBinding } from './worker-authority.js';
import { type Grant, type InternalToolName } from '../../contracts/permissions.js';
import { ApprovalQueue, decisionEntry } from './approval-queue.js';
import { PermissionSession, type PermissionServices } from './permission-session.js';
import { approvalToolName } from './approval-title.js';
import { targetKey } from './permission-match.js';
import { canonicalMailRequest, prepareMailPermit } from './mail-approval.js';
import type { MailSendPermit } from '../../contracts/mail-mandates.js';
import { redactJson } from '../../kernel/dlp.js';
import { ApprovalTickets } from './approval-tickets.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { EventBusPort } from '../../contracts/events.js';
import type { ApprovalRepo, NotifierPort, SchedulerControlState, TaskRepo } from '../../contracts/ports.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import { TaskTransitionError } from '../../contracts/task-lifecycle.js';
import type { PermissionDecision, PermissionRequest, TaskRecord } from '../../contracts/types.js';
import { type PermissionVerdict, internalToolName } from './permission-policy.js';
import { ResourceLockManager } from '../tasks/resource-lock.js';
import { TaskLifecycleService } from '../tasks/task-lifecycle-service.js';
import type { TaskPlatforms } from '../tasks/task-platforms.js';
export interface ActiveTaskContext {
  platforms?: TaskPlatforms;
  task: TaskRecord;
  attemptId?: string;
  resourceKeys: string[];
  traceEvents: Array<Record<string, unknown>>;
  allowedWriteRoots?: readonly string[];
  cwd?: string;
  signal?: AbortSignal;
  acceptingTools?: boolean;
  trustedBrowserServers?: ReadonlySet<string>;
  trustedMemoryTools?: ReadonlySet<string>;
  onLocksReleased: () => void;
}
const ALLOW_OPTIONS = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
];
const cancelled = (reason: string): PermissionDecision => ({ outcome: 'cancelled', reason });
export class TaskApprovalGate {
  private readonly lifecycle: TaskLifecycleService;
  private readonly queue: ApprovalQueue;
  private readonly session: PermissionSession;
  private readonly turns = new Map<string, Promise<void>>();
  private readonly tickets: ApprovalTickets;
  private activeTaskLookup?: (taskId: string) => ActiveTaskContext | undefined;
  private getControlState?: () => SchedulerControlState;
  private isStopping?: () => boolean;
  private disposed = false;
  constructor(
    private readonly taskRepo: TaskRepo,
    approvalRepo: ApprovalRepo,
    private readonly locks: ResourceLockManager,
    notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly workspaceDir?: string,
    private readonly canonicalizePath?: (target: string) => string,
    private readonly services: PermissionServices = {},
    lifecycle?: TaskLifecycleService,
  ) {
    this.lifecycle = lifecycle ?? new TaskLifecycleService(taskRepo);
    this.tickets = new ApprovalTickets(workspaceDir);
    this.queue = new ApprovalQueue(approvalRepo, eventBus, notifier, workspaceDir, services.journal, services.recordChatNotice);
    this.session = new PermissionSession(services);
  }
  bindActiveTaskLookup(lookup: (taskId: string) => ActiveTaskContext | undefined): void { this.activeTaskLookup = lookup; }
  bindSchedulerControl(getControlState: () => SchedulerControlState, isStopping: () => boolean): void {
    this.getControlState = getControlState; this.isStopping = isStopping;
  }
  getTaskSignal(taskId: string | undefined, attemptId?: string): AbortSignal | undefined {
    const active = taskId ? this.activeTaskLookup?.(taskId) : undefined;
    if (!active || (attemptId && active.attemptId && active.attemptId !== attemptId)) return undefined;
    const effective = attemptId && !active.attemptId ? { ...active, attemptId } : active;
    return this.isAvailable(effective) ? active.signal : undefined;
  }
  async runTaskTool(id: string, tool: InternalToolName, input: Record<string, unknown>,
    run: (signal: AbortSignal) => Promise<unknown>, attemptId?: string): Promise<unknown> {
    const signal = this.getTaskSignal(id, attemptId);
    if (!signal || signal.aborted || this.isStopping?.()) throw new Error('Requires an active task');
    const resultApproval = await this.authorizeToolCall(id, tool, input, attemptId);
    if (!resultApproval.approved) throw new Error(resultApproval.reason);
    try {
      if (!this.getTaskSignal(id, attemptId)) throw new Error('Task or plan no longer active');
      signal.throwIfAborted();
      const result = await run(signal);
      resultApproval.completed?.();
      return result;
    } finally { resultApproval.release?.(); }
  }
  async waitForTaskTools(taskId: string): Promise<void> { await this.turns.get(taskId); }
  async approveDesktop(active: ActiveTaskContext, servers: string[]): Promise<boolean> {
    if (!this.isAvailable(active) || !active.task.sideEffect) return false;
    const req: PermissionRequest = { sessionId: active.task.id, toolName: 'desktop_mcp_mount', title: '授权本次任务查看和操作桌面', rawInput: { servers }, options: ALLOW_OPTIONS };
    return this.admit(active, req, 'execute', '允许本次任务通过 ' + servers.join(', ') + ' 读取屏幕并操作鼠标和键盘？');
  }
  async approveSiteCredentials(active: ActiveTaskContext, sites: string[]): Promise<boolean> {
    if (!this.isAvailable(active) || !active.task.sideEffect) return false;
    const req: PermissionRequest = { sessionId: active.task.id, toolName: 'site_credential_mount', title: '授权本次任务使用受管站点凭据', rawInput: { sites }, options: ALLOW_OPTIONS };
    return this.admit(active, req, 'execute', '允许本次任务按最小权限临时注入 ' + sites.join(', ') + ' 的托管令牌（仅限本次任务子进程，不写入对话或数据库）？');
  }
  async extendBudget(active: ActiveTaskContext, used: number, extra: number, context: string): Promise<boolean> {
    const release = await this.enter(active.task.id);
    try {
      if (!this.isAvailable(active)) return false;
      const req: PermissionRequest = { sessionId: active.task.id, toolName: 'task_budget', title: '追加工具调用额度', rawInput: { used, extra }, options: ALLOW_OPTIONS };
      const reason = '工具额度已用完（' + used + ' 次），同意后追加 ' + extra + ' 次继续原任务，拒绝则停止。' + context.slice(0, 180);
      return await this.admit(active, req, 'budget', reason);
    } finally { release(); }
  }
  async authorizeToolCall(
    taskId: string | undefined, toolName: string, input: Record<string, unknown>, attemptId?: string
  ): Promise<{ approved: boolean; reason?: string; completed?: () => void; release?: () => void; mailPermit?: MailSendPermit }> {
    const active = taskId ? this.activeTaskLookup?.(taskId) : undefined;
    const tool = internalToolName(toolName);
    if (!active || active.task.id !== taskId || !tool) return { approved: false, reason: 'Tool requires an active task.' };
    if (attemptId && active.attemptId && active.attemptId !== attemptId) return { approved: false, reason: 'Stale task attempt.' };
    const ctxActive = attemptId && !active.attemptId ? { ...active, attemptId } : active;
    const release = await this.enter(active.task.id);
    let authorized = false;
    try {
      if (!this.isAvailable(ctxActive)) return { approved: false, reason: 'Requires an active task.' };
      const req: PermissionRequest = { sessionId: active.task.id, toolName: tool, title: tool, kind: 'other', rawInput: input, options: ALLOW_OPTIONS };
      let receipt: string | undefined;
      const bind = tool === 'kith_send_email' && prepareMailPermit(taskId!, req, this.services, (r, skip) => this.isAvailable(ctxActive) ? this.evaluate(ctxActive, r, skip) : null);
      let rejection = 'Tool approval denied or cancelled.';
      if (!await this.admit(ctxActive, req, 'execute', undefined, id => { receipt = id; }, reason => { rejection = reason; })) return { approved: false, reason: rejection };
      authorized = true;
      return { approved: true, release, ...(bind ? { mailPermit: bind(receipt) } : {}), completed: () => { active.traceEvents.push({ step: 'tool_executed', toolName: tool }); } };
    } finally { if (!authorized) release(); }
  }
  async requestPermission(
    task: TaskRecord, resourceKeys: string[], req: PermissionRequest,
    traceEvents: Array<Record<string, unknown>>, onLocksReleased: () => void,
    allowedWriteRoots?: readonly string[], signal?: AbortSignal, cwd?: string,
    trusted?: Pick<ActiveTaskContext, 'trustedBrowserServers' | 'trustedMemoryTools' | 'attemptId'>
  ): Promise<PermissionDecision> {
    const active: ActiveTaskContext = { task, resourceKeys, traceEvents, onLocksReleased, allowedWriteRoots, cwd, signal, ...trusted };
    const release = await this.enter(task.id);
    try {
      if (!this.isAvailable(active)) return cancelled('Task cancelled or inactive.');
      const allow = req.options.find(o => o.kind === 'allow_once');
      if (!allow || !await this.admit(active, req, 'provider') || !this.isAvailable(active)) return this.deny(req);
      return { outcome: 'selected', optionId: allow.optionId };
    } finally { release(); }
  }
  listPending() { return this.queue.listPending(); }
  resolve(id: string, decision: 'approved' | 'denied', reason?: string, grant?: Grant): ApprovalRecord | null {
    if (decision === 'approved' && (this.isStopping?.() || this.getControlState?.().state === 'stopped')) {
      throw new Error('系统处于急停状态，旧审批不可放行；请先恢复自动运行。');
    }
    return this.queue.resolve(id, decision, reason, grant);
  }
  clearGrants(taskId?: string): void { this.tickets.clear(taskId); }
  cancelForTask(taskId: string): void { this.tickets.clear(taskId); this.queue.clear(taskId); }
  dispose(): void {
    this.disposed = true;
    this.tickets.clear(); this.queue.clear();
  }
  private async enter(taskId: string): Promise<() => void> {
    const previous = this.turns.get(taskId) ?? Promise.resolve();
    let unlock!: () => void;
    const current = new Promise<void>((resolve) => { unlock = resolve; });
    const tail = previous.then(() => current);
    this.turns.set(taskId, tail);
    await previous;
    return () => { if (this.turns.get(taskId) === tail) this.turns.delete(taskId); unlock(); };
  }
  isTaskPlanActive(task: TaskRecord): boolean {
    if (!requiresPlanBinding(task)) return true;
    try { return this.services.isTaskPlanActive?.(task) === true; } catch { return false; }
  }
  private isAvailable(active: ActiveTaskContext): boolean {
    const live = this.activeTaskLookup?.(active.task.id);
    if (this.disposed || this.isStopping?.() || active.signal?.aborted || active.acceptingTools === false || live?.acceptingTools === false) return false;
    if (active.attemptId && live?.attemptId && live.attemptId !== active.attemptId) return false;
    const ctrl = this.getControlState?.();
    if (ctrl && (ctrl.state === 'stopped' || (active.task.stopGeneration ?? 0) !== ctrl.stopGeneration)) return false;
    const persisted = this.taskRepo.getById(active.task.id);
    if (!persisted || !this.isTaskPlanActive(persisted)) return false;
    if (persisted.status !== 'running' && persisted.status !== 'waiting_approval') return false;
    if (active.attemptId && persisted.activeAttemptId !== active.attemptId) return false;
    return true;
  }
  private evaluate(active: ActiveTaskContext, req: PermissionRequest, excludeMailReservation?: string) {
    const { task, allowedWriteRoots, cwd } = active;
    return this.session.evaluate(task, req, { allowedWriteRoots, cwd,
      workspaceDir: this.workspaceDir, canonicalizePath: this.canonicalizePath,
      trustedBrowserServers: active.trustedBrowserServers, trustedMemoryTools: active.trustedMemoryTools }, excludeMailReservation);
  }
  private async admit(active: ActiveTaskContext, req: PermissionRequest,
    phase: 'provider' | 'execute' | 'budget', details?: string, approvedOnce?: (id: string) => void, denied?: (reason: string) => void): Promise<boolean> {
    const { task, traceEvents } = active;
    if (internalToolName(req.toolName) === 'kith_send_email') {
      if (!this.services.senderIdentity || !this.services.mailMandates || !this.services.checkMemoryConstraint) {
        denied?.('DENY_SYSTEM: 邮件委托、发件身份或本地执行策略服务不可用');
        traceEvents.push({ step: 'permission_auto_denied', toolName: req.toolName, decision: 'deny', source: 'DENY_SYSTEM' });
        return false;
      }
      const input = req.rawInput as Record<string, unknown>;
      req = canonicalMailRequest(req, this.services.senderIdentity(typeof input?.account === 'string' ? input.account : undefined));
    }
    const verdict = this.evaluate(active, req);
    const { decision, rule, reason, effect, tool, source } = verdict;
    if (rule !== 'read' && rule !== 'action' && decision !== 'ask' && !(decision === 'allow' && phase === 'provider' && tool)) {
      this.services.journal?.append(decisionEntry(task.id, verdict));
    }
    const event = { toolCallId: req.toolCallId, toolName: approvalToolName(req), kind: req.kind, phase, scopeId: task.scopeId, decision, rule, source };
    if (decision === 'redirect' || decision === 'deny') {
      denied?.((tool === 'kith_send_email' ? '' : 'Tool approval denied: ') + source + ': ' + (reason ?? verdict.detail));
      traceEvents.push({ step: 'permission_auto_denied', ...event, reason });
      return false;
    }
    if (decision === 'ask') {
      // A single approval is only meaningful when the owner can see the actual parameters.
      if (req.rawInput === undefined || redactJson(req.rawInput) !== JSON.stringify(req.rawInput)) {
        denied?.('DENY_SYSTEM: 无法呈现完整未脱敏操作参数');
        this.services.journal?.append(decisionEntry(task.id, { ...verdict, decision: 'deny', source: 'DENY_SYSTEM', detail: '无法呈现完整未脱敏操作参数' }));
        traceEvents.push({ step: 'permission_auto_denied', ...event, decision: 'deny', reason: '无法核对完整操作' });
        return false;
      }
      const key = tool && this.tickets.key(task.id, req);
      let receiptId = phase === 'execute' && key ? this.tickets.consumeReceipt(key) : undefined;
      if (!receiptId) {
        if (await this.prompt(active, req, details ?? reason!, verdict, id => { receiptId = id; }) !== 'approved' || !this.isAvailable(active)) {
          traceEvents.push({ step: 'permission_refused', ...event });
          return false;
        }
        const current = this.evaluate(active, req);
        if (current.decision === 'deny' || current.decision === 'redirect' ||
            current.rule !== rule || targetKey(current.facts) !== targetKey(verdict.facts)) {
          this.services.journal?.append(decisionEntry(task.id, current));
          traceEvents.push({ step: 'permission_auto_denied', ...event, decision: 'deny', reason: '等待期间审批策略已收紧' });
          return false;
        }
        if (phase === 'provider' && key && current.decision === 'ask') this.tickets.issue(key, receiptId);
      }
      if (receiptId) approvedOnce?.(receiptId);
    } else if (phase !== 'provider' || !tool) {
      traceEvents.push({ step: 'permission_auto_approved', ...event });
    }
    if (effect && (phase === 'execute' || !tool)) {
      const attemptId = active.attemptId ?? this.taskRepo.getById(task.id)?.activeAttemptId;
      if (!this.lifecycle.markSideEffect(task.id, attemptId)) {
        denied?.('Stale or inactive task attempt.');
        traceEvents.push({ step: 'permission_refused', ...event, reason: 'stale_attempt' });
        return false;
      }
    }
    return true;
  }
  private deny(req: PermissionRequest): PermissionDecision {
    const reject = req.options.find((o) => o.kind === 'reject_once');
    return reject ? { outcome: 'selected', optionId: reject.optionId } : cancelled('Denied by approval gate.');
  }
  private async prompt(active: ActiveTaskContext, req: PermissionRequest, reason: string, verdict: PermissionVerdict, receipt: (id: string) => void): Promise<'approved' | 'denied'> {
    const { task, signal } = active;
    if (!this.isAvailable(active)) return 'denied';
    const attemptId = active.attemptId ?? this.taskRepo.getById(task.id)?.activeAttemptId;
    if (!attemptId) return 'denied';
    try { this.lifecycle.requestApproval(task.id, attemptId); }
    catch (err) { if (err instanceof TaskTransitionError) return 'denied'; throw err; }
    const prefix = req.toolName === 'task_budget' ? '' : this.activeTaskLookup?.(task.id)?.platforms?.prefix() ?? '';
    const { id: approvalId, toolName, title, announce, answer } = this.queue.create(task, req, verdict, reason, prefix);
    receipt(approvalId);
    const onAbort = () => this.queue.cancel(approvalId, 'Task cancelled');
    try {
      signal?.addEventListener('abort', onAbort, { once: true });
      this.locks.releaseAll(task.id);
      active.traceEvents.push({ step: 'approval_paused', approvalId, toolName, reason, rule: verdict.rule, scopeId: task.scopeId });
      this.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'waiting_approval', summary: `Awaiting approval ${title}` });
      announce();
      active.onLocksReleased();
      const decision = await answer;
      while (this.isAvailable(active)) {
        if (this.locks.acquire(task.id, active.resourceKeys).acquired) {
          try { this.lifecycle.resumeFromApproval(task.id, attemptId); }
          catch (err) {
            this.locks.releaseAll(task.id);
            if (err instanceof TaskTransitionError) return 'denied';
            throw err;
          }
          this.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'running', summary: `Approval ${decision}; resumed.` });
          return decision;
        }
        await delay(40, undefined, { signal }).catch(() => undefined);
      }
      return 'denied';
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.queue.cancel(approvalId, 'Approval interrupted');
    }
  }
}

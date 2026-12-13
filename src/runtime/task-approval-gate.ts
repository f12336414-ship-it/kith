import { shellAlternative } from './task-shell.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { EventBusPort } from '../contracts/events.js';
import type { ApprovalRepo, NotifierPort, TaskRepo } from '../contracts/ports.js';
import type { ApprovalRecord } from '../contracts/runtime-types.js';
import type { PermissionDecision, PermissionRequest, TaskRecord } from '../contracts/types.js';
import { redactJson, redactSecrets } from '../kernel/dlp.js';
import { stableJson } from '../kernel/stable-json.js';
import {
  classifyDangerousPermission, extractCommandText, extractTargetPaths, getManagedTaskTool, permissionMayHaveSideEffects,
  resolveSafeSandboxWorkDir,
} from './permission-policy.js';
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

const HARD_DENY_REASONS = new Set(['访问敏感凭据/系统认证文件', '修改受保护文件', '涉及 watchdog 受保护目录']);
const ALLOW_OPTIONS = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
];
const cancelled = (reason: string): PermissionDecision => ({ outcome: 'cancelled', reason });

function formatApprovalTitle(reason: string, req: PermissionRequest, workspaceDir?: string): string {
  const tool = getManagedTaskTool(req.toolName);
  const raw = req.rawInput as Record<string, unknown> | undefined;
  let label = extractCommandText(req);
  if (tool === 'kith_sandbox_exec' && typeof raw?.workDir === 'string') {
    const dir = workspaceDir && path.isAbsolute(raw.workDir) ? path.relative(workspaceDir, raw.workDir) : raw.workDir;
    label = `${raw.allowNetwork ? 'net=ON' : 'net=OFF'} | dir=${dir.replace(/\\/g, '/')} | ${label}`;
  } else if (tool === 'kith_send_email') {
    const recipients = ['to', 'cc', 'bcc'].flatMap((field) => Array.isArray(raw?.[field]) ? raw[field].map(String) : []);
    label = `${String(raw?.account ?? '默认邮箱')} → ${recipients.join(', ')} | 主题: ${String(raw?.subject ?? '')}`;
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
  private readonly tickets = new Map<string, number[]>();
  private activeTaskLookup?: (taskId: string) => ActiveTaskContext | undefined;
  private disposed = false;

  constructor(
    private readonly taskRepo: TaskRepo,
    private readonly approvalRepo: ApprovalRepo,
    private readonly locks: ResourceLockManager,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly workspaceDir?: string,
    private readonly canonicalizePath?: (target: string) => string
  ) {}

  bindActiveTaskLookup(lookup: (taskId: string) => ActiveTaskContext | undefined): void {
    this.activeTaskLookup = lookup;
  }
  getTaskSignal(taskId: string | undefined): AbortSignal | undefined {
    return taskId ? this.activeTaskLookup?.(taskId)?.signal : undefined;
  }

  async runTaskUtility(id: string, connect: boolean, run: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> {
    const release = await this.enter(id);
    try {
      const active = this.activeTaskLookup?.(id);
      if (!active?.signal || !this.isAvailable(active)) throw new Error('Requires an active task');
      if (connect) this.taskRepo.markSideEffect(id);
      return await run(active.signal);
    } finally { release(); }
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
      return await this.prompt(active, req, reason) === 'approved' && this.isAvailable(active);
    } finally { release(); }
  }

  async authorizeToolCall(
    taskId: string | undefined, toolName: string, input: Record<string, unknown>
  ): Promise<{ approved: boolean; reason?: string; release?: () => void }> {
    const active = taskId ? this.activeTaskLookup?.(taskId) : undefined;
    const tool = getManagedTaskTool(toolName);
    if (!active || !tool) return { approved: false, reason: 'Tool requires an active task and human approval.' };
    const release = await this.enter(active.task.id);
    let authorized = false;
    try {
      if (!this.isAvailable(active)) return { approved: false, reason: 'Task cancelled or inactive.' };
      const req: PermissionRequest = {
        sessionId: active.task.id, toolName: tool, title: tool, kind: 'execute', rawInput: input, options: ALLOW_OPTIONS,
      };
      const reason = this.classify(active, req);
      const key = this.ticketKey(active.task.id, req);
      const accepted = !(reason && HARD_DENY_REASONS.has(reason)) &&
        ((key && this.consumeTicket(key)) || await this.prompt(active, req, reason ?? '需人工确认') === 'approved');
      if (!accepted || !this.isAvailable(active)) return { approved: false, reason: 'Tool approval denied or cancelled.' };
      this.taskRepo.markSideEffect(active.task.id);
      authorized = true;
      return { approved: true, release };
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
      const reason = this.classify(active, req);
      const alternative = shellAlternative(req, reason);
      if (alternative || (reason && HARD_DENY_REASONS.has(reason))) {
        traceEvents.push({ step: 'permission_auto_denied', toolName: req.toolName, kind: req.kind, reason, alternative });
        return this.deny(req);
      }
      const singleUse = req.options.find((o) => o.kind === 'allow_once');
      const allow = singleUse ?? (!reason ? req.options.find((o) => o.kind === 'allow_always') : undefined);
      if (!allow) return this.deny(req);
      if (reason) {
        if (await this.prompt(active, req, reason) !== 'approved' || !this.isAvailable(active)) return this.deny(req);
        const key = this.ticketKey(task.id, req);
        if (key) this.issueTicket(key);
      } else {
        traceEvents.push({ step: 'permission_auto_approved', toolName: req.toolName, kind: req.kind });
      }
      if (!getManagedTaskTool(req.toolName) && permissionMayHaveSideEffects(req)) this.taskRepo.markSideEffect(task.id);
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
    for (const key of this.tickets.keys()) {
      if (key.startsWith(`${taskId}\0`)) this.tickets.delete(key);
    }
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
  private classify(active: ActiveTaskContext, req: PermissionRequest): string | null {
    const full = active.task.kind === 'workstream-step' && JSON.parse(active.task.payloadJson).autonomy === 'full';
    return classifyDangerousPermission(req, undefined, active.allowedWriteRoots, this.workspaceDir, active.cwd, this.canonicalizePath, full);
  }
  private deny(req: PermissionRequest): PermissionDecision {
    const reject = req.options.find((o) => o.kind === 'reject_once');
    return reject ? { outcome: 'selected', optionId: reject.optionId } : cancelled('Denied by approval gate.');
  }

  private async prompt(active: ActiveTaskContext, req: PermissionRequest, reason: string): Promise<'approved' | 'denied'> {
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
      active.traceEvents.push({ step: 'approval_paused', approvalId, toolName: req.toolName, reason });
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

  private ticketKey(taskId: string, req: PermissionRequest): string | undefined {
    const tool = getManagedTaskTool(req.toolName);
    if (!tool || !req.rawInput || typeof req.rawInput !== 'object' || Array.isArray(req.rawInput)) return undefined;
    const raw = req.rawInput as Record<string, unknown>;
    let input = raw;
    if (tool === 'kith_sandbox_exec') {
      const workDir = typeof raw.workDir === 'string' ? raw.workDir : undefined;
      try {
        input = {
          ...raw, workDir: this.workspaceDir ? resolveSafeSandboxWorkDir(this.workspaceDir, workDir, 'sandbox/tool-exec') : workDir,
          allowNetwork: Boolean(raw.allowNetwork),
        };
      } catch {
        return undefined;
      }
    }
    return `${taskId}\0${tool}\0${createHash('sha256').update(stableJson(input)).digest('hex')}`;
  }
  private issueTicket(key: string): void {
    const now = Date.now();
    for (const [k, issued] of this.tickets) {
      if (issued.every((expiry) => expiry <= now)) this.tickets.delete(k);
    }
    this.tickets.set(key, [...(this.tickets.get(key) ?? []), now + 30_000]);
  }
  private consumeTicket(key: string): boolean {
    const valid = (this.tickets.get(key) ?? []).filter((expiry) => expiry > Date.now());
    if (valid.length > 1) this.tickets.set(key, valid.slice(1));
    else this.tickets.delete(key);
    return valid.length > 0;
  }
}

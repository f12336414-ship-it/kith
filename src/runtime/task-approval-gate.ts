import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { ApprovalRepo, NotifierPort, SandboxExecRequest, TaskRepo } from '../contracts/ports.js';
import type { ApprovalRecord } from '../contracts/runtime-types.js';
import type { PermissionDecision, PermissionRequest, TaskRecord } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';
import {
  DEFAULT_TASK_AUTO_APPROVE_TOOLS,
  classifyDangerousPermission,
  extractCommandText,
  extractTargetPaths,
  parseToolIdentifier,
  resolveSafeSandboxWorkDir,
} from './permission-policy.js';
import { ResourceLockManager } from './resource-lock.js';

export interface ActiveTaskContext {
  task: TaskRecord;
  resourceKeys: string[];
  traceEvents: Array<Record<string, unknown>>;
  allowedWriteRoots: string[];
  workstreamSandboxDir?: string;
  onLocksReleased: () => void;
}

interface PendingWaiter {
  taskId: string;
  resolve: (decision: 'approved' | 'denied') => void;
}

export interface SandboxTicketInput {
  workDir: string;
  command: string;
  allowNetwork?: boolean;
}

const HARD_DENY_REASONS = new Set(['访问敏感凭据/系统认证文件', '修改受保护文件']);

function buildSandboxTicketKey(taskId: string, input: SandboxTicketInput): string {
  return `${taskId}\0${input.workDir}\0${Boolean(input.allowNetwork)}\0${input.command}`;
}

function formatApprovalTitle(dangerReason: string, req: PermissionRequest, workspaceDir?: string): string {
  const parsed = parseToolIdentifier(req.toolName);
  const rawObj =
    req.rawInput && typeof req.rawInput === 'object' && !Array.isArray(req.rawInput)
      ? (req.rawInput as Record<string, unknown>)
      : undefined;

  let base = '';
  if (parsed && (parsed.tool === 'kith_sandbox_exec' || parsed.tool === 'sandbox_exec') && rawObj) {
    const cmd = typeof rawObj.command === 'string' ? rawObj.command : extractCommandText(req);
    const rawDir = typeof rawObj.workDir === 'string' ? rawObj.workDir : '';
    const relDir =
      rawDir && workspaceDir && path.isAbsolute(rawDir)
        ? path.relative(path.resolve(workspaceDir), rawDir).replace(/\\/g, '/')
        : rawDir;
    const dirLabel = relDir && !relDir.startsWith('..') ? relDir : rawDir || 'default';
    const net = rawObj.allowNetwork ? 'net=ON' : 'net=OFF';
    base = `${net} | dir=${dirLabel} | ${cmd}`;
  } else if (parsed && parsed.tool === 'kith_send_email' && rawObj) {
    const toList = Array.isArray(rawObj.to) ? rawObj.to.map(String).join(', ') : '';
    const acct = typeof rawObj.account === 'string' && rawObj.account.trim() ? ` (${rawObj.account.trim()})` : '';
    const subj = typeof rawObj.subject === 'string' ? rawObj.subject.trim() : '';
    base = `发邮件${acct} → ${toList} | 主题: ${subj}`;
  } else {
    const paths = extractTargetPaths(req);
    const cmd = extractCommandText(req);
    base = (req.kind === 'edit' || req.kind === 'move' || req.kind === 'delete' || req.kind === 'read' || req.kind === 'search')
      ? (paths || cmd || req.toolName)
      : (cmd || paths || req.toolName);
  }
  const normalized = base.replace(/\s+/g, ' ').trim();
  const label = normalized.length > 110 ? `${normalized.slice(0, 110)}…` : normalized;
  return `[${dangerReason}] ${label}`;
}

export class TaskApprovalGate {
  private readonly waiters = new Map<string, PendingWaiter>();
  private readonly sandboxTickets = new Map<string, number>();
  private activeTaskLookup?: (taskId: string) => ActiveTaskContext | undefined;

  constructor(
    private readonly taskRepo: TaskRepo,
    private readonly approvalRepo: ApprovalRepo,
    private readonly locks: ResourceLockManager,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly workspaceDir?: string
  ) {}

  bindActiveTaskLookup(lookup: (taskId: string) => ActiveTaskContext | undefined): void {
    this.activeTaskLookup = lookup;
  }

  async authorizeSandboxToolCall(
    taskId: string | undefined,
    req: SandboxExecRequest
  ): Promise<{ approved: boolean; reason?: string }> {
    if (!taskId) {
      return { approved: false, reason: 'Sandbox execution requires an active task context for human approval.' };
    }
    const active = this.activeTaskLookup?.(taskId);
    if (!active) {
      return { approved: false, reason: `Task '${taskId}' is not active; sandbox execution denied.` };
    }
    if (this.consumeSandboxTicket(taskId, req)) {
      return { approved: true };
    }
    const decision = await this.requestPermission(
      active.task,
      active.resourceKeys,
      {
        sessionId: taskId,
        toolName: 'kith_sandbox_exec',
        title: `Sandbox command: ${req.command.slice(0, 80)}`,
        kind: 'execute',
        rawInput: {
          workDir: req.workDir,
          command: req.command,
          timeoutMs: req.timeoutMs,
          allowNetwork: Boolean(req.allowNetwork),
        },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Approve sandbox command' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny sandbox command' },
        ],
      },
      active.traceEvents,
      active.onLocksReleased,
      active.allowedWriteRoots,
      active.workstreamSandboxDir
    );
    if (decision.outcome === 'selected' && decision.optionId === 'allow') {
      this.consumeSandboxTicket(taskId, req);
      return { approved: true };
    }
    return {
      approved: false,
      reason: decision.outcome === 'cancelled' ? decision.reason : 'Sandbox execution denied by user.',
    };
  }

  consumeSandboxTicket(taskId: string, input: SandboxTicketInput): boolean {
    const now = Date.now();
    for (const [k, exp] of this.sandboxTickets.entries()) {
      if (exp <= now) this.sandboxTickets.delete(k);
    }
    const key = buildSandboxTicketKey(taskId, input);
    const exp = this.sandboxTickets.get(key);
    if (!exp || exp <= now) return false;
    this.sandboxTickets.delete(key);
    return true;
  }

  async requestPermission(
    task: TaskRecord,
    resourceKeys: string[],
    req: PermissionRequest,
    traceEvents: Array<Record<string, unknown>>,
    onLocksReleased: () => void,
    allowedWriteRoots?: readonly string[],
    workstreamSandboxDir?: string
  ): Promise<PermissionDecision> {
    const roots = allowedWriteRoots ?? (this.workspaceDir ? [this.workspaceDir] : undefined);
    const dangerReason = classifyDangerousPermission(req, DEFAULT_TASK_AUTO_APPROVE_TOOLS, roots, this.workspaceDir, workstreamSandboxDir);
    if (!dangerReason) {
      traceEvents.push({ step: 'permission_auto_approved', toolName: req.toolName, kind: req.kind });
      const allow = req.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? req.options[0];
      if (allow) return { outcome: 'selected', optionId: allow.optionId };
    } else if (HARD_DENY_REASONS.has(dangerReason)) {
      traceEvents.push({ step: 'permission_auto_denied', toolName: req.toolName, kind: req.kind, reason: dangerReason });
      const rejectOpt = req.options.find((o) => o.kind.startsWith('reject'));
      return rejectOpt
        ? { outcome: 'selected', optionId: rejectOpt.optionId }
        : { outcome: 'cancelled', reason: '禁止直接访问 Kith 内部数据库、凭据或受保护文件，请改用 kith_* MCP 工具完成（无需打扰用户审批）。' };
    }

    const approvalId = `appr_${randomUUID().slice(0, 8)}`;
    const displayTitle = formatApprovalTitle(dangerReason ?? '需人工确认', req, this.workspaceDir);
    const record: ApprovalRecord = {
      id: approvalId,
      taskId: task.id,
      toolName: req.toolName,
      title: displayTitle,
      rawInputJson: req.rawInput !== undefined ? redactSecrets(JSON.stringify(req.rawInput)) : undefined,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    this.approvalRepo.create(record);
    this.taskRepo.updateStatus(task.id, 'waiting_approval');
    this.locks.releaseAll(task.id);
    traceEvents.push({ step: 'approval_paused', approvalId, toolName: req.toolName, reason: dangerReason });
    this.eventBus.emit('task.updated', {
      taskId: task.id,
      status: 'waiting_approval',
      summary: `Awaiting approval ${displayTitle}`,
    });
    this.eventBus.emit('task.approval_needed', {
      approvalId,
      taskId: task.id,
      toolName: req.toolName,
      title: displayTitle,
    });
    void this.notifier.notify('Kith 审批请求', `${task.title}: ${displayTitle}`, 'urgent');
    onLocksReleased();

    const decision = await new Promise<'approved' | 'denied'>((resolve) => {
      this.waiters.set(approvalId, { taskId: task.id, resolve });
    });

    if (decision === 'approved') {
      while (true) {
        const latest = this.taskRepo.getById(task.id);
        if (!latest || latest.status === 'cancelled') return { outcome: 'cancelled', reason: 'Task cancelled' };
        if (this.locks.acquire(task.id, resourceKeys).acquired) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      this.taskRepo.updateStatus(task.id, 'running');
      this.eventBus.emit('task.updated', { taskId: task.id, status: 'running', summary: 'Approval granted; resumed.' });
      this.maybeIssueSandboxTicket(task.id, req);
      const allow = req.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? req.options[0];
      if (allow) return { outcome: 'selected', optionId: allow.optionId };
    }

    const deny = req.options.find((o) => o.kind.startsWith('reject'));
    if (deny) return { outcome: 'selected', optionId: deny.optionId };
    return { outcome: 'cancelled', reason: 'Denied by user.' };
  }

  resolve(approvalId: string, decision: 'approved' | 'denied', reason?: string): ApprovalRecord | null {
    const existing = this.approvalRepo.getById(approvalId);
    if (!existing || existing.status !== 'pending') return existing;
    const updated = this.approvalRepo.resolve(approvalId, decision, reason);
    this.eventBus.emit('task.approval_resolved', { approvalId, taskId: existing.taskId, decision });
    const waiter = this.waiters.get(approvalId);
    if (waiter) {
      this.waiters.delete(approvalId);
      waiter.resolve(decision);
    }
    return updated;
  }

  cancelForTask(taskId: string): void {
    for (const key of this.sandboxTickets.keys()) {
      if (key.startsWith(`${taskId}\0`)) this.sandboxTickets.delete(key);
    }
    for (const [aid, w] of this.waiters.entries()) {
      if (w.taskId === taskId) {
        this.waiters.delete(aid);
        this.approvalRepo.resolve(aid, 'denied', 'Task cancelled');
        w.resolve('denied');
      }
    }
  }

  dispose(): void {
    this.sandboxTickets.clear();
    for (const [aid, w] of this.waiters.entries()) {
      this.waiters.delete(aid);
      w.resolve('denied');
    }
  }

  private maybeIssueSandboxTicket(taskId: string, req: PermissionRequest): void {
    const parsed = parseToolIdentifier(req.toolName);
    if (!parsed || parsed.tool !== 'kith_sandbox_exec') return;
    if (!req.rawInput || typeof req.rawInput !== 'object' || Array.isArray(req.rawInput)) return;
    const raw = req.rawInput as Record<string, unknown>;
    if (typeof raw.command !== 'string') return;
    let workDir = typeof raw.workDir === 'string' ? raw.workDir : '';
    if (this.workspaceDir) {
      try {
        workDir = resolveSafeSandboxWorkDir(this.workspaceDir, workDir || undefined, 'sandbox/tool-exec');
      } catch {
        return;
      }
    }
    const key = buildSandboxTicketKey(taskId, {
      workDir,
      command: raw.command,
      allowNetwork: Boolean(raw.allowNetwork),
    });
    this.sandboxTickets.set(key, Date.now() + 30_000);
  }
}

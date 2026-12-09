import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { ApprovalRepo, NotifierPort, TaskRepo } from '../contracts/ports.js';
import type { ApprovalRecord } from '../contracts/runtime-types.js';
import type { PermissionDecision, PermissionRequest, TaskRecord } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';
import { ResourceLockManager } from './resource-lock.js';

interface PendingWaiter {
  taskId: string;
  resolve: (decision: 'approved' | 'denied') => void;
}

export class TaskApprovalGate {
  private readonly waiters = new Map<string, PendingWaiter>();

  constructor(
    private readonly taskRepo: TaskRepo,
    private readonly approvalRepo: ApprovalRepo,
    private readonly locks: ResourceLockManager,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort
  ) {}

  async requestPermission(
    task: TaskRecord,
    resourceKeys: string[],
    req: PermissionRequest,
    traceEvents: Array<Record<string, unknown>>,
    onLocksReleased: () => void
  ): Promise<PermissionDecision> {
    const tool = `${req.toolName} ${req.title}`.toLowerCase();
    if (tool.includes('kith_') || req.kind === 'read' || req.kind === 'search') {
      const allow = req.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? req.options[0];
      if (allow) return { outcome: 'selected', optionId: allow.optionId };
    }

    const approvalId = `appr_${randomUUID().slice(0, 8)}`;
    const record: ApprovalRecord = {
      id: approvalId,
      taskId: task.id,
      toolName: req.toolName,
      title: req.title,
      rawInputJson: req.rawInput !== undefined ? redactSecrets(JSON.stringify(req.rawInput)) : undefined,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    this.approvalRepo.create(record);
    this.taskRepo.updateStatus(task.id, 'waiting_approval');
    this.locks.releaseAll(task.id);
    traceEvents.push({ step: 'approval_paused', approvalId, toolName: req.toolName });
    this.eventBus.emit('task.updated', { taskId: task.id, status: 'waiting_approval', summary: `Awaiting approval: ${req.title}` });
    this.eventBus.emit('task.approval_needed', { approvalId, taskId: task.id, toolName: req.toolName, title: req.title });
    void this.notifier.notify('Kith 审批请求', `${task.title}: ${req.title}`, 'urgent');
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
    for (const [aid, w] of this.waiters.entries()) {
      if (w.taskId === taskId) {
        this.waiters.delete(aid);
        this.approvalRepo.resolve(aid, 'denied', 'Task cancelled');
        w.resolve('denied');
      }
    }
  }
}

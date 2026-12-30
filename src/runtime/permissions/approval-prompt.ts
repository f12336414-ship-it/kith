import { setTimeout as delay } from 'node:timers/promises';
import type { EventBusPort } from '../../contracts/events.js';
import type { ApprovalRepo } from '../../contracts/ports.js';
import { TaskTransitionError } from '../../contracts/task-lifecycle.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import type { PermissionRequest, TaskRecord } from '../../contracts/types.js';
import { ResourceLockManager } from '../tasks/resource-lock.js';
import { TaskLifecycleService } from '../tasks/task-lifecycle-service.js';
import type { TaskPlatforms } from '../tasks/task-platforms.js';
import { ApprovalQueue, type ApprovalOutcome } from './approval-queue.js';
import { approvalToolName } from './approval-title.js';
import { canonicalCsdnRequest } from './csdn-approval.js';
import { canonicalMailRequest } from './mail-approval.js';
import { internalToolName, type PermissionVerdict } from './permission-policy.js';
import type { PermissionServices } from './permission-session.js';

export function normalizeGuardedRequest(
  req: PermissionRequest,
  services: PermissionServices,
): { ok: true; req: PermissionRequest } | { ok: false; reason: string } {
  const tool = internalToolName(req.toolName);
  if (tool === 'kith_send_email') {
    if (!services.senderIdentity || !services.mailMandates || !services.checkMemoryConstraint) {
      return { ok: false, reason: 'DENY_SYSTEM: 邮件委托、发件身份或本地执行策略服务不可用' };
    }
    const input = req.rawInput as Record<string, unknown>;
    return { ok: true, req: canonicalMailRequest(req, services.senderIdentity(typeof input?.account === 'string' ? input.account : undefined)) };
  }
  if (tool === 'kith_csdn_publish') {
    if (!services.csdnMandates || !services.checkMemoryConstraint) {
      return { ok: false, reason: 'DENY_SYSTEM: CSDN 业务委托或本地执行策略服务不可用' };
    }
    try {
      return { ok: true, req: canonicalCsdnRequest(req) };
    } catch (err) {
      return { ok: false, reason: 'DENY_SYSTEM: ' + (err instanceof Error ? err.message : '无法验证 CSDN 操作参数') };
    }
  }
  return { ok: true, req };
}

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

export interface ApprovalAdmissionHooks {
  onPause(taskId: string): void;
  requestResume(taskId: string, attemptId: string, signal?: AbortSignal): Promise<boolean>;
  onColdResolved?(approval: ApprovalRecord, decision: 'approved' | 'denied'): void;
}

export interface ApprovalPromptRuntime {
  lifecycle: TaskLifecycleService;
  queue: ApprovalQueue;
  locks: ResourceLockManager;
  eventBus: EventBusPort;
  isDisposed: () => boolean;
  isAvailable: (active: ActiveTaskContext) => boolean;
  getAttemptId: (active: ActiveTaskContext) => string | undefined;
  getPrefix: (taskId: string, req: PermissionRequest) => string;
  admissionHooks?: ApprovalAdmissionHooks;
}

export function findDurableUnconsumedApproval(
  approvalRepo: ApprovalRepo,
  taskId: string,
  req: PermissionRequest,
  rule: string,
  targetKey: string,
  digest: string | undefined,
  currentAttemptId: string | undefined,
): string | undefined {
  if (!digest || !currentAttemptId || !approvalRepo.findUnconsumedApproved) return undefined;
  const durable = approvalRepo.findUnconsumedApproved(taskId, approvalToolName(req), digest);
  // Only carry over an unconsumed approval across a new attempt (e.g. after restart/requeue).
  // Within the same attempt, provider->execute handoff uses ApprovalTickets and repeats must re-prompt.
  if (durable && durable.attemptId !== currentAttemptId && durable.rule === rule && (durable.targetKey ?? '') === targetKey) {
    return durable.id;
  }
  return undefined;
}

export async function runApprovalPrompt(
  rt: ApprovalPromptRuntime,
  active: ActiveTaskContext,
  req: PermissionRequest,
  reason: string,
  verdict: PermissionVerdict,
  digest: string | undefined,
  tKey: string,
  receipt: (id: string) => void,
): Promise<ApprovalOutcome> {
  const { task, signal } = active;
  if (!rt.isAvailable(active)) return 'denied';
  const attemptId = rt.getAttemptId(active);
  if (!attemptId) return 'denied';
  try {
    rt.lifecycle.requestApproval(task.id, attemptId);
  } catch (err) {
    if (err instanceof TaskTransitionError) return 'denied';
    throw err;
  }
  const prefix = rt.getPrefix(task.id, req);
  const { id: approvalId, toolName, title, announce, answer } = rt.queue.create(
    task, req, verdict, reason, prefix, { attemptId, actionDigest: digest, targetKey: tKey },
  );
  receipt(approvalId);
  const onAbort = () => { if (!rt.isDisposed()) rt.queue.cancel(approvalId, 'Task cancelled'); };
  let shutdown = false;
  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    rt.admissionHooks?.onPause(task.id);
    rt.locks.releaseAll(task.id);
    active.traceEvents.push({ step: 'approval_paused', approvalId, toolName, reason, rule: verdict.rule, scopeId: task.scopeId });
    rt.eventBus.emit('task.updated', {
      taskId: task.id, scopeId: task.scopeId, status: 'waiting_approval', summary: `Awaiting approval ${title}`,
    });
    announce();
    active.onLocksReleased();
    const decision = await answer;
    if (decision === 'shutdown' || rt.isDisposed()) {
      shutdown = true;
      return 'shutdown';
    }
    if (rt.admissionHooks) {
      const admitted = await rt.admissionHooks.requestResume(task.id, attemptId, signal);
      if (!admitted) return rt.isDisposed() ? 'shutdown' : 'denied';
      return decision;
    }
    while (rt.isAvailable(active)) {
      if (rt.locks.acquire(task.id, active.resourceKeys).acquired) {
        try {
          rt.lifecycle.resumeFromApproval(task.id, attemptId);
        } catch (err) {
          rt.locks.releaseAll(task.id);
          if (err instanceof TaskTransitionError) return 'denied';
          throw err;
        }
        rt.eventBus.emit('task.updated', {
          taskId: task.id, scopeId: task.scopeId, status: 'running', summary: `Approval ${decision}; resumed.`,
        });
        return decision;
      }
      await delay(40, undefined, { signal }).catch(() => undefined);
    }
    return 'denied';
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!rt.isDisposed() && !shutdown) rt.queue.cancel(approvalId, 'Approval interrupted');
  }
}

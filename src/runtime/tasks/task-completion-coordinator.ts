import type { EventBusPort } from '../../contracts/events.js';
import type { MessageRepo, TaskRepo } from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import { redactSecrets } from '../../kernel/dlp.js';

export interface TaskCompletionCoordinatorDeps {
  eventBus: EventBusPort;
  outbox: Pick<TaskRepo, 'getById' | 'listPendingDeliveries' | 'ackDelivery'> & Partial<Pick<TaskRepo, 'listActive'>>;
  readArtifact?: (path: string) => string | null;
  deliverWorkerReceipt: (task: TaskRecord, receipt: TaskReceipt, rawOutput?: string) => void;
  onReceiptSettled?: (receipt: TaskReceipt, rawOutput?: string, taskPayloadJson?: string) => void;
  recordScopeMirror?: (receipt: TaskReceipt, rawOutput?: string) => void;
  sendSystemFollowup: (prompt: string, historyContent: string, receipt: TaskReceipt) => Promise<unknown>;
  deliverFallback: (receipt: TaskReceipt, rawOutput?: string) => void;
  notifyCompleted?: (task: TaskRecord, receipt: TaskReceipt, replyText?: string) => void;
  handleMissionCompleted?: (task: TaskRecord, receipt: TaskReceipt, rawOutput?: string) => boolean;
  handleMissionNonTerminal?: (taskId: string, status: 'needs_human_check' | 'cancelled') => boolean;
  onTaskFinished?: () => void;
  maxConsecutiveAutoTurns?: number;
}

function readOriginScope(task?: TaskRecord | null): string | undefined {
  if (!task?.payloadJson) return undefined;
  try {
    const raw = JSON.parse(task.payloadJson) as { _originScopeId?: unknown };
    return typeof raw._originScopeId === 'string' && raw._originScopeId.trim() ? raw._originScopeId.trim() : undefined;
  } catch { return undefined; }
}

/** Filter out internal workstream, discovery, and preview-only tasks from global completion broadcasts. */
export function shouldBroadcastTaskCompletion(task: TaskRecord | undefined, receipt: TaskReceipt): boolean {
  if (!task) return false;
  if (task.kind === 'workstream-step' || task.kind === 'temp-worker' || task.kind === 'mission-step') return false;
  if (receipt.scopeId === 'ws:discovery' || task.scopeId === 'ws:discovery') return false;
  if (task.kind.startsWith('discovery-')) return false;
  if (task.capabilityCeiling?.previewOnly === true) return false;
  return true;
}

export function shouldDeliverLifecycleNotice(task?: TaskRecord | null): task is TaskRecord {
  if (!task) return false;
  if (task.kind === 'workstream-step' || task.kind === 'system-sandbox') return false;
  if (task.kind.startsWith('discovery-') || task.scopeId === 'ws:discovery') return false;
  return true;
}

const INTERRUPT_REASON_COPY: Record<string, string> = {
  approval_interrupted: '等待你审批敏感操作时服务重启，已暂停自动续跑。',
  model_review: '原绑定模型、凭据或工具配置不可用，已暂停自动执行。',
  receipt_unavailable: '任务结果落盘异常，为防重复外发已暂停。',
  crash_interrupted: '服务重启导致任务中断（因任务可能存在副作用，为防重复操作未自动重跑）。',
};

function formatInterruptedNotice(task: TaskRecord, fallbackSummary?: string): string {
  const detail = (task.humanCheckReason && INTERRUPT_REASON_COPY[task.humanCheckReason]) || INTERRUPT_REASON_COPY.crash_interrupted;
  const note = fallbackSummary?.trim();
  const fallbackNote = note && !note.includes('awaiting human check') ? `（${note}）` : '';
  return `任务「${task.title}」已暂停：${detail}${fallbackNote}\n请核对实际状态后在对话或对应工位决定是否重跑。`;
}

function receiptText(receipt: TaskReceipt, rawOutput?: string): string {
  const raw = rawOutput?.trim();
  const summary = receipt.summary.trim();
  return redactSecrets(receipt.status === 'failed' && raw && summary && !raw.includes(summary)
    ? `${summary}\n\n${raw}` : raw || summary);
}

export function deliverTaskFallback(
  deps: { messageRepo: Pick<MessageRepo, 'append' | 'getById'>; eventBus: EventBusPort },
  receipt: TaskReceipt,
  rawOutput?: string
): void {
  const raw = receiptText(receipt, rawOutput);
  const body = receipt.artifactPath && raw.length > 3600 ? `${raw.slice(0, 3600)}\n\n…（完整内容见 ${receipt.artifactPath || '任务日志'}）` : raw;
  const content = receipt.status === 'needs_human_check'
    ? `后台任务 ${receipt.taskId} 已暂停（需人工核对）：\n\n${body || '(无详情)'}`
    : receipt.status === 'cancelled'
      ? `后台任务 ${receipt.taskId} 已取消：\n\n${body || '(任务已取消)'}`
      : `后台任务 ${receipt.taskId} 已${receipt.status === 'done' ? '完成' : '结束'}：\n\n${body || '(无文本输出)'}`;
  const messageId = receipt.status === 'needs_human_check'
    ? `task-interrupted-${receipt.taskId}`
    : receipt.status === 'cancelled'
      ? `task-cancelled-${receipt.taskId}`
      : `task-result-${receipt.taskId}`;
  if (deps.messageRepo.getById?.(messageId)) return;
  const scopeId = receipt.scopeId ?? 'main';
  deps.messageRepo.append({
    id: messageId,
    sessionId: 'task-fallback',
    scopeId,
    role: 'assistant',
    content,
    artifactPath: receipt.artifactPath,
    createdAt: new Date().toISOString(),
  }, raw || content);
  deps.eventBus.emit('chat.done', {
    sessionId: 'task-fallback',
    scopeId, taskId: receipt.taskId,
    messageId,
    content,
    stopReason: 'end_turn',
  });
}

export class TaskCompletionCoordinator {
  private readonly handledIds = new Set<string>();
  private readonly notifiedExits = new Set<string>();
  private readonly unsubs: Array<() => void> = [];
  private retry?: NodeJS.Timeout;
  private backoff = 250;
  private inFlightAutoCount = 0;
  private consecutiveAutoTurns = 0;

  constructor(private readonly deps: TaskCompletionCoordinatorDeps) {}

  start(): void {
    if (this.unsubs.length > 0) return;
    this.unsubs.push(
      this.deps.eventBus.on('task.completed', ({ receipt, rawOutput }) => this.handleCompleted(receipt, rawOutput)),
      this.deps.eventBus.on('task.updated', (ev) => {
        if (ev.status === 'needs_human_check' || ev.status === 'cancelled') this.handleNonTerminalExit(ev.taskId, ev.status, ev.summary);
      }),
      this.deps.eventBus.on('task.cancelled', ({ taskId }) => { this.handleNonTerminalExit(taskId, 'cancelled'); }),
      this.deps.eventBus.on('chat.done', (ev) => {
        if (this.inFlightAutoCount === 0 && ev.sessionId !== 'task-fallback') this.consecutiveAutoTurns = 0;
      })
    );
    this.drain();
    this.notifyInterruptedTasks();
  }

  private notifyInterruptedTasks(): void {
    for (const task of this.deps.outbox.listActive?.() ?? []) {
      if (task.status === 'needs_human_check') this.handleNonTerminalExit(task.id, 'needs_human_check');
    }
  }

  private handleNonTerminalExit(taskId: string, status: 'needs_human_check' | 'cancelled', summary?: string): void {
    const key = `${status}:${taskId}`;
    if (this.notifiedExits.has(key)) return;
    let task: TaskRecord | null = null;
    try { task = this.deps.outbox.getById(taskId); }
    catch { return; }
    if (!shouldDeliverLifecycleNotice(task)) return;
    if (task.kind === 'temp-worker' || task.kind === 'mission-step') {
      this.deps.handleMissionNonTerminal?.(taskId, status);
      this.notifiedExits.add(key); return;
    }
    if (this.deps.handleMissionNonTerminal?.(taskId, status)) { this.notifiedExits.add(key); return; }
    if (status === 'cancelled' && /自动清理过期中断任务|已清理中断状态/.test(task.receipt?.summary ?? '')) return;
    this.notifiedExits.add(key);
    if (this.notifiedExits.size > 200) {
      const oldest = this.notifiedExits.values().next().value;
      if (oldest) this.notifiedExits.delete(oldest);
    }
    const originScope = readOriginScope(task);
    const baseScope = task.scopeId ?? 'main';
    const replyScope = originScope && originScope !== baseScope ? originScope : baseScope;
    const note = summary?.trim() || (status === 'cancelled' ? task.receipt?.summary?.trim() : undefined);
    const detail = status === 'needs_human_check'
      ? formatInterruptedNotice(task, summary)
      : `任务「${task.title}」已取消。${note && note !== 'Cancelled.' && note !== 'Task cancelled' ? note : ''}`;
    try {
      this.deps.deliverFallback({
        taskId: task.id, scopeId: replyScope, status, summary: detail, finishedAt: task.updatedAt || new Date().toISOString(),
      }, detail);
    } catch (err) {
      this.notifiedExits.delete(key);
      console.warn('[kith] Non-terminal exit notice failed', taskId, err instanceof Error ? err.message.slice(0, 80) : '');
    }
  }

  private drain(): void {
    try {
      for (const { receipt, rawOutput } of this.deps.outbox.listPendingDeliveries()) {
        this.handleCompleted(receipt, rawOutput, true);
      }
      if (!this.retry) this.backoff = 250;
    } catch { this.retryLater(); }
  }
  private retryLater(): void {
    if (this.retry || !this.unsubs.length) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.drain();
    }, this.backoff).unref();
    this.backoff = Math.min(30_000, this.backoff * 2);
  }
  dispose(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
    for (const off of this.unsubs.splice(0)) off();
  }
  private handleCompleted(receipt: TaskReceipt, rawOutput?: string, replay = false): void {
    this.deps.onTaskFinished?.();
    if (receipt.status !== 'done' && receipt.status !== 'failed') {
      if (replay && receipt.status === 'cancelled') this.deps.outbox.ackDelivery(receipt.taskId);
      return;
    }
    if (this.handledIds.has(receipt.taskId)) return;
    let task;
    try { task = this.deps.outbox.getById(receipt.taskId); }
    catch (err) {
      this.retryLater();
      console.warn('[kith] Outbox read transient failure; retry scheduled', receipt.taskId, err instanceof Error ? err.message.slice(0, 80) : '');
      return;
    }
    this.handledIds.add(receipt.taskId);
    if (this.handledIds.size > 200) {
      const oldest = this.handledIds.values().next().value;
      if (oldest) this.handledIds.delete(oldest);
    }

    const originScope = readOriginScope(task);
    const baseScope = receipt.scopeId ?? 'main';
    const replyScope = originScope && originScope !== baseScope ? originScope : baseScope;
    const replyReceipt: TaskReceipt = replyScope !== receipt.scopeId ? { ...receipt, scopeId: replyScope } : receipt;

    const ack = () => this.deps.outbox.ackDelivery(receipt.taskId);
    const settle = () => {
      const body = rawOutput ?? (receipt.artifactPath ? this.deps.readArtifact?.(receipt.artifactPath) ?? undefined : undefined);
      this.deps.onReceiptSettled?.(receipt, body, task?.payloadJson);
      return body;
    };
    const pushCompleted = (text?: string) => {
      if (task && !replay && shouldBroadcastTaskCompletion(task, replyReceipt)) {
        try { this.deps.notifyCompleted?.(task, replyReceipt, text); }
        catch (err) {
          console.warn('[kith] Non-critical completion notice warning', receipt.taskId, err instanceof Error ? err.message.slice(0, 80) : '');
        }
      }
    };
    const deliver = (worker?: TaskRecord, mission?: boolean) => {
      try {
        const body = settle();
        if (mission && task) this.deps.handleMissionCompleted?.(task, receipt, body);
        else if (worker) this.deps.deliverWorkerReceipt(worker, receipt, body);
        else {
          this.deps.deliverFallback(replyReceipt, body);
          pushCompleted(receipt.summary);
        }
        ack();
      } catch (err) {
        this.handledIds.delete(receipt.taskId);
        this.retryLater();
        console.warn('[kith] Task receipt delivery failed; pending retry preserved', receipt.taskId, err instanceof Error ? err.message.slice(0, 80) : '');
      }
    };
    if (task?.kind === 'workstream-step') return deliver(task);
    if (task && (task.kind === 'temp-worker' || task.kind === 'mission-step') && this.deps.handleMissionCompleted) {
      return deliver(undefined, true);
    }
    if (originScope && receipt.scopeId && originScope !== receipt.scopeId) {
      try { this.deps.recordScopeMirror?.(receipt, rawOutput); }
      catch (err) {
        console.warn('[kith] Non-critical scope mirror warning', receipt.taskId, err instanceof Error ? err.message.slice(0, 80) : '');
      }
    }
    const maxAuto = this.deps.maxConsecutiveAutoTurns ?? 5;
    if (replay || this.consecutiveAutoTurns >= maxAuto) {
      deliver();
      return;
    }
    this.consecutiveAutoTurns += 1;
    this.inFlightAutoCount += 1;

    const fullBody = receiptText(receipt, rawOutput);
    const body = fullBody.length > 6000 ? `${fullBody.slice(0, 6000)}\n...(已截断，完整产物见 ${receipt.artifactPath || '任务日志'})` : fullBody;
    const artifactNote = receipt.artifactPath ? `\nArtifact: ${receipt.artifactPath}` : '';
    const prompt =
      `[System Followup] Background task ${receipt.taskId} finished with status=${receipt.status}.\n` +
      `Result:\n${body}${artifactNote}\n\n` +
      `Present the verified result clearly to the user right now (include file/version lists or actionable options/links if present) and give ONE clear next step. Do NOT re-dispatch the same completed task unless the user asks.`;
    const shortSummary = receipt.summary.replace(/\s+/g, ' ').trim().slice(0, 140);
    const historyContent = `[后台任务回执 ${receipt.taskId} | ${receipt.status}] ${shortSummary}`;

    void this.deps
      .sendSystemFollowup(prompt, historyContent, replyReceipt)
      .then((res) => {
        const replyText = res && typeof res === 'object' && 'reply' in res
          ? String((res as { reply?: unknown }).reply ?? '').trim() : '';
        if (res && typeof res === 'object' && 'reply' in res && !replyText) {
          deliver();
        } else {
          try {
            settle();
            ack();
          } catch {
            deliver();
            return;
          }
          pushCompleted(replyText || receipt.summary);
        }
      })
      .catch(() => deliver())
      .finally(() => {
        this.inFlightAutoCount = Math.max(0, this.inFlightAutoCount - 1);
      });
  }
}

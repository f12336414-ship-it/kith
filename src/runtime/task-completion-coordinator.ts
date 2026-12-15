import type { EventBusPort } from '../contracts/events.js';
import type { MessageRepo, TaskRepo } from '../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';

export interface TaskCompletionCoordinatorDeps {
  eventBus: EventBusPort;
  outbox: Pick<TaskRepo, 'getById' | 'listPendingDeliveries' | 'ackDelivery'>;
  readArtifact?: (path: string) => string | null;
  deliverWorkerReceipt: (task: TaskRecord, receipt: TaskReceipt, rawOutput?: string) => void;
  onReceiptSettled?: (receipt: TaskReceipt, rawOutput?: string, taskPayloadJson?: string) => void;
  recordScopeMirror?: (receipt: TaskReceipt, rawOutput?: string) => void;
  sendSystemFollowup: (prompt: string, historyContent: string, receipt: TaskReceipt) => Promise<unknown>;
  deliverFallback: (receipt: TaskReceipt, rawOutput?: string) => void;
  notifyCompleted?: (task: TaskRecord, receipt: TaskReceipt, replyText?: string) => void;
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
  if (task.kind === 'workstream-step') return false;
  if (receipt.scopeId === 'ws:discovery' || task.scopeId === 'ws:discovery') return false;
  if (task.kind.startsWith('discovery-')) return false;
  if (task.capabilityCeiling?.previewOnly === true) return false;
  return true;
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
  const content = `后台任务 ${receipt.taskId} 已${receipt.status === 'done' ? '完成' : '结束'}：\n\n${body || '(无文本输出)'}`;
  const messageId = `task-result-${receipt.taskId}`;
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
      this.deps.eventBus.on('chat.done', (ev) => {
        if (this.inFlightAutoCount === 0 && ev.sessionId !== 'task-fallback') this.consecutiveAutoTurns = 0;
      })
    );
    this.drain();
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
    if (receipt.status !== 'done' && receipt.status !== 'failed') return;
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
    const deliver = (worker?: TaskRecord) => {
      try {
        const body = settle();
        if (worker) this.deps.deliverWorkerReceipt(worker, receipt, body);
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

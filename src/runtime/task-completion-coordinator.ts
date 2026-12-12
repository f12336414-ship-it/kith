import type { EventBusPort } from '../contracts/events.js';
import type { MessageRepo, TaskRepo } from '../contracts/ports.js';
import type { TaskReceipt } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';

export interface TaskCompletionCoordinatorDeps {
  eventBus: EventBusPort;
  outbox?: Pick<TaskRepo, 'listPendingDeliveries' | 'ackDelivery'>;
  readArtifact?: (path: string) => string | null;
  deliverWorkerReceipt?: (receipt: TaskReceipt, rawOutput?: string) => void;
  shouldAutoFollowup: (taskId: string) => boolean;
  sendSystemFollowup: (prompt: string, historyContent: string, receipt: TaskReceipt) => Promise<unknown>;
  deliverFallback?: (receipt: TaskReceipt, rawOutput?: string) => void;
  onTaskFinished?: () => void;
  maxConsecutiveAutoTurns?: number;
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
    for (const { receipt, rawOutput } of this.deps.outbox?.listPendingDeliveries() ?? []) {
      this.handleCompleted(receipt, rawOutput, true);
    }
  }

  dispose(): void {
    for (const off of this.unsubs.splice(0)) off();
  }

  private handleCompleted(receipt: TaskReceipt, rawOutput?: string, replay = false): void {
    this.deps.onTaskFinished?.();
    if (receipt.status !== 'done' && receipt.status !== 'failed') return;
    if (this.handledIds.has(receipt.taskId)) return;
    this.handledIds.add(receipt.taskId);
    if (this.handledIds.size > 200) {
      const oldest = this.handledIds.values().next().value;
      if (oldest) this.handledIds.delete(oldest);
    }

    const ack = () => this.deps.outbox?.ackDelivery(receipt.taskId);
    const deliver = (worker: boolean) => {
      try {
        const body = rawOutput ?? (receipt.artifactPath ? this.deps.readArtifact?.(receipt.artifactPath) ?? undefined : undefined);
        const persist = worker ? this.deps.deliverWorkerReceipt : this.deps.deliverFallback;
        if (!persist) return;
        persist(receipt, body);
        ack();
      } catch {
        this.handledIds.delete(receipt.taskId);
        console.warn('[kith] Task receipt pending delivery', receipt.taskId);
      }
    };
    if (!this.deps.shouldAutoFollowup(receipt.taskId)) return deliver(true);
    const maxAuto = this.deps.maxConsecutiveAutoTurns ?? 5;
    if (replay || this.consecutiveAutoTurns >= maxAuto) {
      deliver(false);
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
      .sendSystemFollowup(prompt, historyContent, receipt)
      .then((res) => {
        if (res && typeof res === 'object' && 'reply' in res && !String((res as { reply?: unknown }).reply ?? '').trim()) {
          deliver(false);
        } else ack();
      })
      .catch(() => deliver(false))
      .finally(() => {
        this.inFlightAutoCount = Math.max(0, this.inFlightAutoCount - 1);
      });
  }
}
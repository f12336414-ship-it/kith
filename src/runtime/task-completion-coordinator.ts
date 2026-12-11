import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { MessageRepo } from '../contracts/ports.js';
import type { TaskReceipt } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';

export interface TaskCompletionCoordinatorDeps {
  eventBus: EventBusPort;
  shouldAutoFollowup: (taskId: string) => boolean;
  sendSystemFollowup: (prompt: string, historyContent: string) => Promise<unknown>;
  deliverFallback?: (receipt: TaskReceipt, rawOutput?: string) => void;
  onTaskFinished?: () => void;
  maxConsecutiveAutoTurns?: number;
}

export function deliverTaskFallback(
  deps: { messageRepo: Pick<MessageRepo, 'append'>; eventBus: EventBusPort },
  receipt: TaskReceipt,
  rawOutput?: string
): void {
  const raw = redactSecrets((rawOutput || receipt.summary || '').trim());
  const body = raw.length > 3600 ? `${raw.slice(0, 3600)}\n\n…（完整内容见 ${receipt.artifactPath || '任务日志'}）` : raw;
  const content = `后台任务 ${receipt.taskId} 已${receipt.status === 'done' ? '完成' : '结束'}：\n\n${body || '(无文本输出)'}`;
  const messageId = randomUUID();
  deps.messageRepo.append({
    id: messageId,
    sessionId: 'task-fallback',
    scopeId: 'main',
    role: 'assistant',
    content,
    artifactPath: receipt.artifactPath,
    createdAt: new Date().toISOString(),
  });
  deps.eventBus.emit('chat.done', {
    sessionId: 'task-fallback',
    scopeId: 'main',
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
  }

  dispose(): void {
    for (const off of this.unsubs.splice(0)) off();
  }

  private handleCompleted(receipt: TaskReceipt, rawOutput?: string): void {
    this.deps.onTaskFinished?.();
    if (receipt.status !== 'done' && receipt.status !== 'failed') return;
    if (!this.deps.shouldAutoFollowup(receipt.taskId)) return;
    if (this.handledIds.has(receipt.taskId)) return;
    this.handledIds.add(receipt.taskId);
    if (this.handledIds.size > 200) {
      const oldest = this.handledIds.values().next().value;
      if (oldest) this.handledIds.delete(oldest);
    }

    const maxAuto = this.deps.maxConsecutiveAutoTurns ?? 5;
    if (this.consecutiveAutoTurns >= maxAuto) {
      this.deps.deliverFallback?.(receipt, rawOutput);
      return;
    }
    this.consecutiveAutoTurns += 1;
    this.inFlightAutoCount += 1;

    const fullBody = redactSecrets((rawOutput || receipt.summary || '').trim());
    const body = fullBody.length > 6000 ? `${fullBody.slice(0, 6000)}\n...(已截断，完整产物见 ${receipt.artifactPath || '任务日志'})` : fullBody;
    const artifactNote = receipt.artifactPath ? `\nArtifact: ${receipt.artifactPath}` : '';
    const prompt =
      `[System Followup] Background task ${receipt.taskId} finished with status=${receipt.status}.\n` +
      `Result:\n${body}${artifactNote}\n\n` +
      `Present the verified result clearly to the user right now (include file/version lists or actionable options/links if present) and give ONE clear next step. Do NOT re-dispatch the same completed task unless the user asks.`;
    const shortSummary = receipt.summary.replace(/\s+/g, ' ').trim().slice(0, 140);
    const historyContent = `[后台任务回执 ${receipt.taskId} | ${receipt.status}] ${shortSummary}`;

    void this.deps
      .sendSystemFollowup(prompt, historyContent)
      .then((res) => {
        if (res && typeof res === 'object' && 'reply' in res && !String((res as { reply?: unknown }).reply ?? '').trim()) {
          this.deps.deliverFallback?.(receipt, rawOutput);
        }
      })
      .catch((err) => {
        console.warn('[kith][task-followup] auto-followup failed, delivering fallback:', err instanceof Error ? err.message : err);
        this.deps.deliverFallback?.(receipt, rawOutput);
      })
      .finally(() => {
        this.inFlightAutoCount = Math.max(0, this.inFlightAutoCount - 1);
      });
  }
}
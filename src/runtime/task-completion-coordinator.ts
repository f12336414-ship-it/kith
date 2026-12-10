import type { EventBusPort } from '../contracts/events.js';
import type { TaskReceipt } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';

export interface TaskCompletionCoordinatorDeps {
  eventBus: EventBusPort;
  findWorkstreamByTaskId: (taskId: string) => string | null;
  sendSystemFollowup: (prompt: string, historyContent: string) => Promise<unknown>;
  onTaskFinished?: () => void;
  maxConsecutiveAutoTurns?: number;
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
      this.deps.eventBus.on('chat.done', () => {
        if (this.inFlightAutoCount === 0) this.consecutiveAutoTurns = 0;
      })
    );
  }

  dispose(): void {
    for (const off of this.unsubs.splice(0)) off();
  }

  private handleCompleted(receipt: TaskReceipt, rawOutput?: string): void {
    this.deps.onTaskFinished?.();
    if (receipt.status !== 'done' && receipt.status !== 'failed') return;
    if (this.deps.findWorkstreamByTaskId(receipt.taskId)) return;
    if (this.handledIds.has(receipt.taskId)) return;
    this.handledIds.add(receipt.taskId);
    if (this.handledIds.size > 200) {
      const oldest = this.handledIds.values().next().value;
      if (oldest) this.handledIds.delete(oldest);
    }

    const maxAuto = this.deps.maxConsecutiveAutoTurns ?? 3;
    if (this.consecutiveAutoTurns >= maxAuto) return;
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
      .catch(() => undefined)
      .finally(() => {
        this.inFlightAutoCount = Math.max(0, this.inFlightAutoCount - 1);
      });
  }
}
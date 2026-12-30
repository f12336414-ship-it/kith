import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../../contracts/events.js';
import type { AgentPromptResult, ObservabilityPort, TraceStep } from '../../contracts/ports.js';
import { redactSecrets } from '../../kernel/dlp.js';

export class ChatTurnTracker {
  readonly traceId = randomUUID().replace(/-/g, '');
  readonly startedIso = new Date().toISOString();
  readonly steps: TraceStep[] = [];
  readonly toolCalls: Array<{ id: string; title: string; status: string; timestamp: string }> = [];
  private thoughts = '';

  constructor(
    private readonly sessionId: string,
    private readonly messageId: string,
    private readonly eventBus: EventBusPort,
    private readonly observability?: ObservabilityPort,
    private readonly scopeId?: string
  ) {}

  emitRunning(stage: string, label: string, detail?: string): number {
    this.eventBus.emit('chat.route', {
      sessionId: this.sessionId,
      scopeId: this.scopeId,
      messageId: this.messageId,
      traceId: this.traceId,
      stage,
      label,
      status: 'running',
      detail,
    });
    return Date.now();
  }

  recordStep(stage: string, label: string, startedMs: number, detail?: string, meta?: Record<string, unknown>, status: 'done' | 'error' = 'done'): void {
    const endedMs = Date.now();
    const durationMs = Math.max(0, endedMs - startedMs);
    this.steps.push({
      stage,
      label,
      status,
      startedAt: new Date(startedMs).toISOString(),
      endedAt: new Date(endedMs).toISOString(),
      durationMs,
      detail,
      meta,
    });
    this.eventBus.emit('chat.route', {
      sessionId: this.sessionId,
      scopeId: this.scopeId,
      messageId: this.messageId,
      traceId: this.traceId,
      stage,
      label,
      status,
      durationMs,
      detail,
    });
  }

  addThought(delta: string): void {
    const safe = redactSecrets(delta);
    this.thoughts = `${this.thoughts}${safe}`.slice(-16_000);
    this.eventBus.emit('chat.thought', { sessionId: this.sessionId, scopeId: this.scopeId, messageId: this.messageId, delta: safe });
  }

  addTool(toolCallId: string, title: string, status: string): void {
    title = redactSecrets(title);
    this.toolCalls.push({ id: toolCallId, title, status, timestamp: new Date().toISOString() });
    this.eventBus.emit('chat.tool', { sessionId: this.sessionId, scopeId: this.scopeId, messageId: this.messageId, toolCallId, title, status });
  }

  finalize(engine: string, input: string, output: string, result?: AgentPromptResult, error?: string, promptInput?: string): string | undefined {
    const traceUrl = this.observability?.getTraceUrl(this.traceId);
    const endedAt = new Date().toISOString();
    const durationMs = result?.durationMs ?? Math.max(0, Date.now() - Date.parse(this.startedIso));
    if (this.observability) {
      const name = this.scopeId && this.scopeId !== 'main' ? `Kith Chat · ${this.scopeId}` : 'Kith Chat';
      void this.observability.recordTurnTrace({
        traceId: this.traceId,
        sessionId: this.sessionId,
        name,
        scopeId: this.scopeId,
        lane: 'chat',
        engine,
        model: result?.model,
        input: redactSecrets(input),
        promptInput: promptInput ? redactSecrets(promptInput) : undefined,
        output: redactSecrets(output),
        thoughts: this.thoughts || undefined,
        startedAt: this.startedIso,
        endedAt,
        durationMs,
        ttftMs: result?.ttftMs,
        inputTokens: result?.inputTokens,
        outputTokens: result?.outputTokens,
        thoughtTokens: result?.thoughtTokens,
        toolCalls: this.toolCalls,
        steps: this.steps,
        error: error ? redactSecrets(error) : undefined,
      }).then((r) => {
        if (!r.exported && r.error) console.warn('[kith][langfuse] chat trace dropped:', redactSecrets(r.error));
      }).catch(() => {});
    }
    return traceUrl;
  }
}

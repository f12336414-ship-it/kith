import { taskPin } from '../model-routing.js';
import type { ObservabilityPort } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import { redactSecrets } from '../../kernel/dlp.js';

export function emitTaskTrace(
  observability: ObservabilityPort | undefined,
  task: TaskRecord,
  payload: Record<string, unknown>,
  info: {
    engine: string;
    model?: string;
    startedIso: string;
    durationMs: number;
    ttftMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number;
    promptInput: string;
    output: string;
    thoughts?: string;
    toolCalls?: Array<{ id: string; title: string; status: string; timestamp: string }>;
    error?: string;
  }
): void {
  if (!observability) return;
  const project = typeof payload.project === 'string' && payload.project.trim() ? payload.project.trim() : undefined;
  const scopeId = task.scopeId ?? (project ? `ws:${project}` : undefined);
  void observability.recordTurnTrace({
    traceId: task.id,
    sessionId: scopeId || task.id,
    name: `Kith Task · ${task.title.slice(0, 60)}`,
    scopeId,
    lane: 'task',
    engine: info.engine,
    model: info.model,
    input: redactSecrets(`${task.title}\n${JSON.stringify(payload)}`),
    promptInput: redactSecrets(info.promptInput),
    output: info.output,
    thoughts: info.thoughts,
    startedAt: info.startedIso,
    endedAt: new Date().toISOString(),
    durationMs: info.durationMs,
    ttftMs: info.ttftMs,
    inputTokens: info.inputTokens,
    outputTokens: info.outputTokens,
    thoughtTokens: info.thoughtTokens,
    toolCalls: info.toolCalls ?? [],
    steps: [],
    metadata: { selection: taskPin(task), taskId: task.id, taskKind: task.kind, ...(project ? { project } : {}) },
    error: info.error,
  }).then((r) => {
    if (!r.exported && r.error) console.warn('[kith][langfuse] task trace dropped:', r.error);
  }).catch(() => {});
}

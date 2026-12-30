import type { SandboxExecRequest, SandboxExecResult, SandboxPort } from '../../contracts/ports.js';
import { recordUsage } from '../../domain/billing/billing-service.js';
import { redactSecrets } from '../../kernel/dlp.js';
import { resolveSafeSandboxWorkDir } from '../permissions/permission-paths.js';
import type { TaskApprovalGate } from '../permissions/task-approval-gate.js';
import { saveOutput, type TaskAttempt, type TaskOutcome, type ExecutionServices } from './task-executors.js';
import { emitTaskTrace } from './task-trace.js';

export async function executeSandboxTask(
  deps: ExecutionServices & { gate: Pick<TaskApprovalGate, 'authorizeToolCall' | 'getTaskSignal'>; sandbox: SandboxPort },
  attempt: TaskAttempt, payload: Record<string, unknown>, systemRequest?: SandboxExecRequest
): Promise<TaskOutcome> {
  const { task, traceEvents } = attempt;
  const signal = attempt.controller.signal;
  const requestedCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : undefined;
  const request: SandboxExecRequest = systemRequest ?? {
    workDir: resolveSafeSandboxWorkDir(deps.workspaceDir, requestedCwd, `sandbox/tasks/${task.id}`),
    workspaceRoot: deps.workspaceDir,
    command: String(payload.sandboxCommand),
    timeoutMs: typeof payload.timeoutMs === 'number' ? payload.timeoutMs : undefined,
    allowNetwork: Boolean(payload.allowNetwork),
  };
  const { signal: _callerSignal, scopeId: _scopeId, monitorPlatform: _monitorPlatform, ...approvalInput } = request;
  const approval = await deps.gate.authorizeToolCall(task.id, 'kith_sandbox_exec', approvalInput, attempt.attemptId);
  if (!approval.approved) return { ok: false, summary: approval.reason ?? 'Sandbox execution denied.' };

  let result: SandboxExecResult;
  const startedAt = Date.now();
  try {
    signal.throwIfAborted();
    (deps.lifecycle ?? deps.taskRepo).updateCheckpoint(task.id, JSON.stringify({
      stage: 'sandbox_exec', workDir: request.workDir, command: redactSecrets(request.command),
    }), attempt.attemptId);
    deps.eventBus.emit('task.progress', { taskId: task.id, scopeId: task.scopeId, stage: 'sandbox_exec', detail: `Running in ${deps.sandbox.name}` });
    if (!deps.gate.getTaskSignal(task.id, attempt.attemptId)) throw new Error('Task or plan no longer active');
    signal.throwIfAborted();
    result = await deps.sandbox.exec({ ...request, signal });
  } finally {
    approval.release?.();
  }
  const safeCombined = redactSecrets(
    `exitCode=${result.exitCode} timedOut=${result.timedOut}\n--- STDOUT ---\n${result.stdout}\n--- STDERR ---\n${result.stderr}`
  );
  const artifactPath = saveOutput(deps, task.id, 'sandbox-output.log', safeCombined);
  const engine = `sandbox:${deps.sandbox.name}`;
  const durationMs = Date.now() - startedAt;
  recordUsage(deps.billing, {
    lane: 'task', taskId: task.id, engine, billingMode: 'acp_subscription', turns: 1, toolCalls: 1, durationMs,
  });
  traceEvents.push({ step: 'sandbox', exitCode: result.exitCode, timedOut: result.timedOut, artifactPath });
  const ok = result.exitCode === 0 && !result.timedOut;
  emitTaskTrace(deps.observability, task, payload, {
    engine, startedIso: new Date(startedAt).toISOString(), durationMs, promptInput: request.command,
    output: safeCombined, error: ok ? undefined : `exitCode=${result.exitCode}`,
  });
  return { ok, summary: safeCombined.slice(0, 500), rawOutput: safeCombined, artifactPath, sandboxResult: result };
}

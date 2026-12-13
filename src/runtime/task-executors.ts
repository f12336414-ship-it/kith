import { taskPin } from './model-routing.js';
import { recordUsage } from '../domain/billing/billing-service.js';
import { TaskToolBudget } from './task-tool-budget.js';
import { TaskPlatforms } from './task-platforms.js';
import type { PlatformStep, TaskRecord } from '../contracts/types.js';
import { redactSecrets, shouldOffloadArtifact } from '../kernel/dlp.js';
import { classifyTaskEffort } from '../kernel/effort-router.js';
import { resolveSafeSandboxWorkDir, resolveSafeWorkerCwd } from './permission-paths.js';
import type { ActiveTaskContext, TaskApprovalGate } from './task-approval-gate.js';
import type { EventBusPort } from '../contracts/events.js';
import type {
  AgentEnginePort, AgentPromptCallbacks, AgentPromptResult, SandboxExecRequest, SandboxExecResult,
  ExternalActionRecord, BillingRecorderPort, CapabilityServerPort, ExternalMcpPort, MaintenancePort,
  ObservabilityPort, ProjectMemoryPort, SandboxPort, SkillLoaderPort, TaskRepo,
} from '../contracts/ports.js';
import { needsShellRecovery, TASK_TOOL_GUIDANCE } from './task-shell.js';
import { combineTurns, isNormalStop, recoverEmptyWorkerReply, workerFailure } from './model-turn.js';
import { emitTaskTrace } from './task-trace.js';
import { workerInstructions, type StepContextDeps } from './workstream-context.js';
import { formatScopedLessonsSection, stripWorkstreamNextBlock } from './workstream-protocol.js';

interface ExecutionServices {
  workspaceDir: string;
  billing: BillingRecorderPort;
  maintenance: Pick<MaintenancePort, 'offloadArtifact' | 'rewriteInlineImages'>;
  taskRepo: Pick<TaskRepo, 'updateCheckpoint'>;
  eventBus: EventBusPort;
  observability?: ObservabilityPort;
}

export interface WorkerServices extends ExecutionServices, StepContextDeps {
  listTaskActions?: (taskId: string) => ExternalActionRecord[];
  engine: AgentEnginePort;
  capabilityServer: CapabilityServerPort;
  externalMcps: Pick<ExternalMcpPort, 'getServersForLane'>;
  skills: Pick<SkillLoaderPort, 'readSkill'>;
  memory: Pick<ProjectMemoryPort, 'readCore' | 'listLessons'>;
  taskToolNames?: string[];
  extraAllowedCwdRoots?: string[];
  canonicalizePath?: (target: string) => string;
  getLocalToolsSummary?: () => string;
}

export interface TaskOutcome {
  execution?: import('../contracts/model-types.js').ModelPin;
  cancelled?: boolean;
  platformIssues?: PlatformStep[];
  ok: boolean;
  summary: string;
  artifactPath?: string;
  rawOutput?: string;
  sandboxResult?: SandboxExecResult;
}

type TaskAttempt = ActiveTaskContext & { controller: AbortController };

function saveOutput(deps: Pick<ExecutionServices, 'maintenance'>, taskId: string, filename: string, output: string): string | undefined {
  if (!shouldOffloadArtifact(output)) return undefined;
  try {
    return deps.maintenance.offloadArtifact(taskId, filename, output);
  } catch (err) {
    console.warn('[kith] Could not store task output artifact:', taskId, redactSecrets(String(err)));
    return undefined;
  }
}

export async function executeSandboxTask(
  deps: ExecutionServices & { gate: Pick<TaskApprovalGate, 'authorizeToolCall'>; sandbox: SandboxPort },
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
  const { signal: _callerSignal, ...approvalInput } = request;
  const approval = await deps.gate.authorizeToolCall(task.id, 'kith_sandbox_exec', approvalInput);
  if (!approval.approved) return { ok: false, summary: approval.reason ?? 'Sandbox execution denied.' };

  let result: SandboxExecResult;
  const startedAt = Date.now();
  try {
    signal.throwIfAborted();
    deps.taskRepo.updateCheckpoint(task.id, JSON.stringify({
      stage: 'sandbox_exec', workDir: request.workDir, command: redactSecrets(request.command),
    }));
    deps.eventBus.emit('task.progress', { taskId: task.id, scopeId: task.scopeId, stage: 'sandbox_exec', detail: `Running in ${deps.sandbox.name}` });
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

const DIAG_WEB_RE = /browser|web|csdn|twitter|\bx\b|网页|浏览器|登录|发帖|发布/i;

function resolveTaskMcpTags(task: TaskRecord, payload: Record<string, unknown>): string[] | undefined {
  if (Array.isArray(payload.mcpTags)) return payload.mcpTags.filter((s): s is string => typeof s === 'string');
  if ((task.kind === 'diagnostics' || task.kind === 'email') && !DIAG_WEB_RE.test(task.title)) return [];
  return undefined;
}

export async function executeWorkerTask(
  deps: WorkerServices & { gate: Pick<TaskApprovalGate, 'requestPermission' | 'extendBudget'> },
  attempt: TaskAttempt, payload: Record<string, unknown>
): Promise<TaskOutcome> {
  const { task, traceEvents, controller } = attempt;
  const { signal } = controller;
  const requestedCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : undefined;
  const cwd = resolveSafeWorkerCwd(deps.workspaceDir, requestedCwd, deps.extraAllowedCwdRoots, deps.canonicalizePath);
  const allowedWriteRoots = cwd === deps.workspaceDir ? [cwd] : [deps.workspaceDir, cwd];
  attempt.allowedWriteRoots = allowedWriteRoots;
  attempt.cwd = cwd;

  const skillIds = Array.isArray(payload.skillIds) ? payload.skillIds.filter((id): id is string => typeof id === 'string') : [];
  const loadedSkills = skillIds.map((id) => deps.skills.readSkill(id)).filter((skill) => skill !== null);
  const mcpServers = [
    deps.capabilityServer.getMcpServerConfig('task', { taskId: task.id }),
    ...deps.externalMcps.getServersForLane('task', resolveTaskMcpTags(task, payload)),
  ];
  const pin = taskPin(task);
  delete payload._model;
  const platforms = new TaskPlatforms(task, task.kind === 'workstream-step' && Array.isArray(payload.platforms) ? payload.platforms : [],
    deps.eventBus, deps.taskRepo, traceEvents, deps.listTaskActions && (() => deps.listTaskActions!(task.id)));
  attempt.platforms = platforms;
  const budget = new TaskToolBudget(payload.maxToolSteps, (used, extra) =>
    deps.gate.extendBudget(attempt, used, extra, platforms.summary()), traceEvents,
    () => controller.abort(new Error('已停止追加工具额度')));
  const session = await deps.engine.createSession({
    lane: 'task', taskId: task.id, scopeId: task.scopeId, pin, cwd, mcpServers, signal,
    onPermission: async (req, providerSignal) => {
      platforms.observe(req);
      if (!await budget.permit(req.toolCallId)) return { outcome: 'cancelled', reason: 'Budget paused' };
      return deps.gate.requestPermission(task, attempt.resourceKeys, req, traceEvents, attempt.onLocksReleased, allowedWriteRoots,
        providerSignal ? AbortSignal.any([signal, providerSignal]) : signal, cwd);
    },
  });
  const engine = session.engine ?? deps.engine.name;
  if (pin) traceEvents.push({ step: 'model', ...pin });
  let close: Promise<void> | undefined;
  const closeSession = () => {
    close ??= Promise.resolve().then(() => session.close()).catch(() => undefined);
    return close;
  };
  const onAbort = () => {
    void Promise.resolve().then(() => session.cancel()).catch(() => undefined);
    void closeSession();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const objectiveChars = typeof payload.objective === 'string' ? payload.objective.length : task.title.length;
    const effort = classifyTaskEffort(task.kind, task.title, task.queueProfile, objectiveChars);
    const effortModel = await session.setEffort?.(effort.tier);
    signal.throwIfAborted();
    traceEvents.push({ step: 'effort', tier: effort.tier, model: effortModel, reason: effort.reason });

    const localTools = deps.getLocalToolsSummary?.().trim();
    const slug = typeof payload.project === 'string' ? payload.project.trim() : '';
    const lessons = slug ? formatScopedLessonsSection(slug, deps.memory.listLessons()) : null;
    const promptText = [
      `Execute Task [${task.id}] (${task.kind}): ${task.title}`,
      `Payload: ${JSON.stringify(payload)}`,
      `Use these Task Lane capabilities: ${deps.taskToolNames?.join(', ') || 'kith-core tools'}.`,
      TASK_TOOL_GUIDANCE,
      'Use browser automation for browser-only workflows. Request login with waitForCompletion=true for required QR codes, credentials or CAPTCHA.',
      'All isolated commands, external email sends and changes outside your work area require their own approval. Use the provided Kith tools for internal data, credentials and configuration.',
      'When sharing screenshots or QR codes for the user to view or scan, save them under workspace/artifacts/ and embed Markdown image syntax ![description](/api/artifacts?path=<relPath>&raw=1) instead of raw file:// paths.',
      'External Action Idempotency (MANDATORY): Before any external publish/post/submit (X, CSDN, cnblogs, etc.), ALWAYS call kith_action_reserve first; if allowed=false (confirmed/uncertain/reserved), STOP and reconcile—NEVER re-post. After submitting, wait >=15s and hard-reload/verify live before calling kith_action_finish(confirmed|uncertain|failed_safe). Never blindly retry an uncertain submit.',
      ...(process.env.KITH_BROWSER_MODE?.trim().toLowerCase() === 'windows-host'
        ? ['Browser File Upload (Windows Host): The active Chrome runs natively on Windows. Before passing any WSL path (/home/...) to browser-use file upload inputs, convert it via wslpath -w <path> (e.g. \\\\wsl.localhost\\Ubuntu\\...).']
        : []),
      `Initial budget: ${budget.increment} distinct tool calls. Kith will ask for budget approval when needed.`,
      ...(localTools && localTools !== 'none' ? [`Installed Local CLIs (availability only): ${localTools}`] : []),
      ...workerInstructions(task, payload, deps),
      ...(lessons ? [lessons] : []),
      ...loadedSkills.map((skill) => `### ${skill.name}\n${skill.content}`),
    ].join('\n\n');

    const startedAt = Date.now();
    const toolCalls: Array<{ id: string; title: string; status: string; timestamp: string }> = [];
    let anonymousCalls = 0;
    let streamedText = '';
    let thoughts = '';
    let thoughtBuf = '';
    let lastThoughtAt = 0;
    let thoughtSteps = 0;
    const callbacks: AgentPromptCallbacks = {
      onTextDelta: (delta) => { streamedText = (streamedText + delta).slice(0, 128_000); },
      onToolUpdate: (id, title, status) => {
        if (signal.aborted) return;
        const now = new Date().toISOString();
        const detail = platforms.prefix() + redactSecrets(`${title} (${status})`);
        const callId = id || `tc_${++anonymousCalls}`;
        if (!engine.startsWith('api:') && !budget.observe(callId, session)) return;
        if (toolCalls.length < 640) {
          traceEvents.push({ step: 'tool', at: now, title: platforms.prefix() + redactSecrets(title), status });
          toolCalls.push({ id: callId, title: redactSecrets(title), status, timestamp: now });
        }
        deps.taskRepo.updateCheckpoint(task.id, JSON.stringify({ stage: 'tool', detail, updatedAt: now }));
        deps.eventBus.emit('task.progress', { taskId: task.id, scopeId: task.scopeId, stage: 'tool', detail });
      },
      onThoughtDelta: (delta) => {
        if (!delta || signal.aborted) return;
        thoughts = (thoughts + delta).slice(-16_000);
        thoughtBuf = (thoughtBuf + delta).slice(-4000);
        const now = Date.now();
        if (now - lastThoughtAt < 2500 || thoughtBuf.trim().length < 24) return;
        const detail = redactSecrets(thoughtBuf).replace(/\s+/g, ' ').trim().slice(0, 90);
        thoughtBuf = '';
        lastThoughtAt = now;
        if (!detail) return;
        if (thoughtSteps++ < 15) traceEvents.push({ step: 'thought', at: new Date(now).toISOString(), detail });
        deps.eventBus.emit('task.progress', { taskId: task.id, scopeId: task.scopeId, stage: 'thought', detail });
      },
    };

    let onPromptAbort: () => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      onPromptAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onPromptAbort, { once: true });
    });
    let result: AgentPromptResult;
    let recoveryTurns = 0;
    let promptError: string | undefined;
    try {
      result = await budget.run(session, promptText, callbacks, interrupted, signal);
      const retry = !budget.declined && isNormalStop(result) && !signal.aborted && needsShellRecovery(traceEvents, result.text);
      if (retry) {
        traceEvents.push({ step: 'shell_recovery' });
        const prompt = `刚才的宿主命令已自动拦截，没有执行。请核实未完成部分。禁止重试脚本、重复提交或重做已完成的动作。若无法完成，直接说明缺少的能力。\n${TASK_TOOL_GUIDANCE}`;
        result = combineTurns(result, await budget.run(session, prompt, callbacks, interrupted, signal));
      } else if (!budget.declined && !result.text.trim() && isNormalStop(result) && !signal.aborted) {
        recoveryTurns++;
        result = await Promise.race([recoverEmptyWorkerReply(session, result, callbacks, traceEvents), interrupted]);
      }
    } catch (err) {
      promptError = redactSecrets(err instanceof Error ? err.message : String(err));
      result = {
        text: streamedText, stopReason: signal.aborted ? 'cancelled' : 'error',
        toolCalls: budget.count, durationMs: Date.now() - startedAt,
      };
    } finally {
      signal.removeEventListener('abort', onPromptAbort);
    }
    recordUsage(deps.billing, {
      lane: 'task', taskId: task.id, engine, model: result.model,
      billingMode: engine.startsWith('acp:') ? 'acp_subscription' : 'api_token',
      inputTokens: result.inputTokens, outputTokens: result.outputTokens, turns: budget.turns + recoveryTurns, toolCalls: result.toolCalls,
      durationMs: result.durationMs,
    });
    const redacted = redactSecrets(result.text);
    const rawOutput = deps.maintenance.rewriteInlineImages ? deps.maintenance.rewriteInlineImages(redacted, task.id) : redacted;
    const summary = task.kind === 'workstream-step' ? stripWorkstreamNextBlock(rawOutput) : rawOutput;
    const failure = workerFailure(result, signal, promptError)
      ?? (needsShellRecovery(traceEvents, result.text) ? '脚本未执行，改用受控工具后仍受阻。' + summary : undefined);
    const artifactPath = saveOutput(deps, task.id, 'result.md', rawOutput);
    emitTaskTrace(deps.observability, task, payload, {
      engine, model: result.model, startedIso: new Date(startedAt).toISOString(),
      durationMs: result.durationMs, ttftMs: result.ttftMs, inputTokens: result.inputTokens,
      outputTokens: result.outputTokens, thoughtTokens: result.thoughtTokens, promptInput: promptText,
      output: rawOutput, thoughts: redactSecrets(thoughts) || undefined, toolCalls, error: failure,
    });
    traceEvents.push({ step: failure ? 'worker_failed' : 'worker_done', stopReason: result.stopReason, toolCalls: result.toolCalls, artifactPath });
    const issues = platforms.issues();
    const context = failure || issues.length ? platforms.summary() : '';
    return { ok: !failure && !budget.declined, cancelled: budget.declined, platformIssues: issues.length ? issues : undefined,
      execution: pin && { ...pin, model: result.model ?? pin.model }, summary: context + (failure ?? summary), artifactPath, rawOutput };
  } finally {
    signal.removeEventListener('abort', onAbort);
    await closeSession();
  }
}

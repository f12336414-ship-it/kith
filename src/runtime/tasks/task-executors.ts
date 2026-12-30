import { attachTaskMemoryDelegation, connectBrowser, resolveTaskBrowserCdpUrl, type Mounts } from './task-resources.js';
import { WorkerStallWatchdog } from './worker-stall-watchdog.js';
import { taskPin } from '../model-routing.js';
import { recordUsage } from '../../domain/billing/billing-service.js';
import { TaskToolBudget } from './task-tool-budget.js';
import { TaskPlatforms } from './task-platforms.js';
import type { PlatformStep, TaskExecutionReport } from '../../contracts/types.js';
import { redactSecrets, shouldOffloadArtifact } from '../../kernel/dlp.js';
import { classifyTaskEffort } from '../../kernel/effort-router.js';
import { resolveSafeWorkerCwd, samePath } from '../permissions/permission-paths.js';
import type { ActiveTaskContext, TaskApprovalGate } from '../permissions/task-approval-gate.js';
import type { EventBusPort } from '../../contracts/events.js';
import type {
  AgentEnginePort, AgentPromptCallbacks, AgentPromptResult, SandboxExecResult, ExternalActionRecord,
  BillingRecorderPort, CapabilityServerPort, ExternalMcpPort, MaintenancePort, ObservabilityPort, ProjectMemoryPort, SkillLoaderPort, TaskRepo,
} from '../../contracts/ports.js';
import type { TaskLifecycleService } from './task-lifecycle-service.js';
import { recoveryPromptForTrace, formatUnresolvedRefusal, TASK_TOOL_GUIDANCE } from './task-shell.js';
import { combineTurns, isNormalStop, recoverEmptyWorkerReply, workerFailure } from '../model-turn.js';
import { emitTaskTrace } from './task-trace.js';
import { workerInstructions, type StepContextDeps } from '../workstreams/workstream-context.js';
import { formatLessonSelection, selectScopedLessons } from '../memory/lesson-selector.js';
import type { MemoryDelegationManager } from '../memory/memory-delegation-manager.js';
import type { MemoryRecallBridge } from '../memory/memory-recall-bridge.js';
import { readWorkstreamReport, stripWorkstreamReportBlock, requiresExecutionReport, missingExecutionReport } from '../workstreams/workstream-result.js';
import { executionPayload } from '../workstreams/workstream-task-contract.js';
export interface ExecutionServices {
  workspaceDir: string; billing: BillingRecorderPort;
  maintenance: Pick<MaintenancePort, 'offloadArtifact' | 'rewriteInlineImages'>;
  taskRepo: Pick<TaskRepo, 'updateCheckpoint'> & Partial<Pick<TaskRepo, 'getById' | 'updateExecutionLineage' | 'listActive'>>;
  lifecycle?: Pick<TaskLifecycleService, 'updateCheckpoint'>;
  eventBus: EventBusPort; observability?: ObservabilityPort;
}
export interface WorkerServices extends ExecutionServices, Omit<StepContextDeps, 'taskRepo'> {
  listTaskActions?: (taskId: string) => ExternalActionRecord[];
  engine: AgentEnginePort;
  capabilityServer: CapabilityServerPort;
  externalMcps: ExternalMcpPort;
  launchProfile?: (profile: string) => Promise<string>;
  ensureBrowserRunning?: (cdpUrl: string) => Promise<void>;
  beginBrowserLease?: (cdpUrl: string) => Promise<() => Promise<void>>;
  stallTimeoutMs?: number;
  isWaitingLogin?: (taskId: string) => boolean;
  cancelTaskLogins?: (taskId: string) => void;
  skills: Pick<SkillLoaderPort, 'readSkill'>;
  memory: Pick<ProjectMemoryPort, 'readCore' | 'listLessons'>;
  taskToolNames?: string[];
  extraAllowedCwdRoots?: string[];
  canonicalizePath?: (target: string) => string;
  getLocalToolsSummary?: () => string;
  memoryRecall?: Pick<MemoryRecallBridge, 'recallForWorkerTask'>;
  memoryDelegation?: Pick<MemoryDelegationManager, 'forkForWorkerTask'> & Partial<Pick<MemoryDelegationManager, 'resolveActiveParentGrantId' | 'getTaskGrantAuth'>>;
  resolveWorkId?: (slug: string) => string | undefined;
}
export interface TaskOutcome {
  execution?: import('../../contracts/model-types.js').ModelPin; cancelled?: boolean;
  platformIssues?: PlatformStep[]; ok: boolean; summary: string; artifactPath?: string;
  rawOutput?: string; sandboxResult?: SandboxExecResult; appliedLessonIds?: string[]; reportedOutcome?: TaskExecutionReport;
}
export type TaskAttempt = ActiveTaskContext & Mounts & { controller: AbortController };

export function saveOutput(deps: Pick<ExecutionServices, 'maintenance'>, taskId: string, filename: string, output: string): string | undefined {
  if (!shouldOffloadArtifact(output)) return undefined;
  try { return deps.maintenance.offloadArtifact(taskId, filename, output); }
  catch (err) { console.warn('[kith] Could not store task output artifact:', taskId, redactSecrets(String(err))); return undefined; }
}

export async function executeWorkerTask(
  deps: WorkerServices & { gate: Pick<TaskApprovalGate, 'requestPermission' | 'extendBudget'> & Partial<Pick<TaskApprovalGate,'getTaskSignal'>> },
  attempt: TaskAttempt, payload: Record<string, unknown>, extraEnv?: Readonly<Record<string, string>>
): Promise<TaskOutcome> {
  const { task, traceEvents, controller } = attempt;
  const { signal } = controller;
  const restrictedRoots = task.capabilityCeiling?.allowedWriteRoots;
  const requestedCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : undefined;
  const cwd = restrictedRoots?.length
    ? resolveSafeWorkerCwd(restrictedRoots[0], requestedCwd, restrictedRoots, deps.canonicalizePath)
    : resolveSafeWorkerCwd(deps.workspaceDir, requestedCwd, deps.extraAllowedCwdRoots, deps.canonicalizePath);
  const allowedWriteRoots = restrictedRoots?.length
    ? [...restrictedRoots]
    : (samePath(cwd, deps.workspaceDir) ? [cwd] : [deps.workspaceDir, cwd]);
  attempt.allowedWriteRoots = allowedWriteRoots;
  attempt.cwd = cwd;

  const skillIds = Array.isArray(payload.skillIds) ? payload.skillIds.filter((id): id is string => typeof id === 'string') : [];
  const loadedSkills = skillIds.map((id) => deps.skills.readSkill(id)).filter((skill) => skill !== null);
  await connectBrowser(attempt, deps.launchProfile);
  const cdpUrl = resolveTaskBrowserCdpUrl(attempt);
  if (cdpUrl && !attempt.managedBrowser) await deps.ensureBrowserRunning?.(cdpUrl);
  const releaseBrowserTabs = cdpUrl && deps.beginBrowserLease ? await deps.beginBrowserLease(cdpUrl).catch(() => undefined) : undefined;
  let releaseDelegation: (() => Promise<void>) | undefined;
  try {
  const pin = taskPin(task);
  const checkpoint = (id: string, json: string) => (deps.lifecycle ?? deps.taskRepo).updateCheckpoint(id, json, attempt.attemptId);
  const delegation = await attachTaskMemoryDelegation(deps, task, payload, [deps.capabilityServer.getMcpServerConfig('task', { taskId: task.id, attemptId: attempt.attemptId }), ...attempt.servers], pin?.name, signal);
  releaseDelegation = delegation.release;
  attempt.trustedMemoryTools = new Set(delegation.lease?.active && delegation.lease.mcpServer ? (delegation.lease.allowedTools ?? []).map(tool => delegation.lease!.mcpServer!.name.toLowerCase() + ':' + tool.toLowerCase()) : []);
  if (delegation.executionLineage) {
    task.executionLineage = delegation.executionLineage;
    deps.taskRepo.updateExecutionLineage?.(task.id, delegation.executionLineage);
  }
  delete payload._model;
  const platforms = new TaskPlatforms(task, task.kind === 'workstream-step' && Array.isArray(payload.platforms) ? payload.platforms : [], deps.eventBus, { updateCheckpoint: checkpoint }, traceEvents, deps.listTaskActions && (() => deps.listTaskActions!(task.id)));
  attempt.platforms = platforms;
  let touchWatchdog = () => {};
  const budget = new TaskToolBudget(payload.maxToolSteps, async (used, extra) => {
    const ok = await deps.gate.extendBudget(attempt, used, extra, platforms.summary());
    touchWatchdog(); return ok;
  }, traceEvents, () => controller.abort(new Error('已停止追加工具额度')));
  const session = await deps.engine.createSession({
    lane: 'task', taskId: task.id, attemptId: attempt.attemptId, scopeId: task.scopeId, pin, cwd, mcpServers: delegation.mcpServers, extraEnv, signal,
    isExecutionActive: () => !signal.aborted && (!deps.gate.getTaskSignal || Boolean(deps.gate.getTaskSignal(task.id, attempt.attemptId))),
    onPermission: async (req, providerSignal) => {
      platforms.observe(req);
      if (!await budget.permit(req.toolCallId)) return { outcome: 'cancelled', reason: 'Budget paused' };
      return deps.gate.requestPermission(task, attempt.resourceKeys, req, traceEvents, attempt.onLocksReleased, allowedWriteRoots, providerSignal ? AbortSignal.any([signal, providerSignal]) : signal, cwd, { trustedBrowserServers: attempt.trustedBrowserServers, trustedMemoryTools: attempt.trustedMemoryTools, attemptId: attempt.attemptId });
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
    const payloadRun = typeof payload.runIndex === 'number' && Number.isFinite(payload.runIndex) && payload.runIndex > 0
      ? Math.floor(payload.runIndex) : undefined;
    const runIndex = slug ? (payloadRun ?? deps.workstreams?.getRunSeq?.(slug) ?? deps.workstreams?.getWorkContext(slug)?.recentRuns.length ?? 0) : 0;
    const selection = slug ? selectScopedLessons(slug, deps.memory.listLessons(), { maxItems: 6, runIndex }) : null;
    const lessons = selection ? formatLessonSelection(selection) : null;
    const appliedLessonIds = selection?.selected.map((l) => l.id) ?? [];
    if (selection && (appliedLessonIds.length > 0 || selection.cleanBaseline)) {
      traceEvents.push({ step: 'lessons', cleanBaseline: selection.cleanBaseline, lessonIds: appliedLessonIds });
    }
    const recalledMemory = delegation.memoryAccessDenied ? null : await deps.memoryRecall?.recallForWorkerTask({
      taskId: task.id, scopeId: task.scopeId ?? 'main', workId: slug ? deps.resolveWorkId?.(slug) : undefined,
      query: typeof payload.objective === 'string' && payload.objective.trim() ? payload.objective : task.title,
      ephemeralWorker: task.capabilityCeiling?.ephemeralWorker, memoryAccessDenied: delegation.memoryAccessDenied,
      previewOnly: task.capabilityCeiling?.previewOnly, readOnly: task.capabilityCeiling?.readOnly, delegatedAuth: delegation.delegatedAuth,
    }).catch(() => null);
    const promptText = [
      `Execute Task [${task.id}] (${task.kind}): ${task.title}`,
      `Payload: ${JSON.stringify(executionPayload(task, payload))}`,
      `Use these Task Lane capabilities: ${deps.taskToolNames?.join(', ') || 'kith-core tools'}.`,
      TASK_TOOL_GUIDANCE,
      'Use browser automation for browser-only workflows. Request login with waitForCompletion=true for required QR codes, credentials or CAPTCHA.',
      'All isolated commands, external email sends and changes outside your work area require their own approval. Use the provided Kith tools for internal data, credentials and configuration.',
      'When sharing screenshots or QR codes for the user to view or scan, save them under workspace/artifacts/ and embed Markdown image syntax ![description](/api/artifacts?path=<relPath>&raw=1) instead of raw file:// paths.',
      'External Action Idempotency (MANDATORY): Before any external publish/post/submit (X, CSDN, cnblogs, etc.), ALWAYS call kith_action_reserve first; if allowed=false (confirmed/uncertain/reserved), STOP and reconcile—NEVER re-post. After submitting, wait >=15s and hard-reload/verify live before calling kith_action_finish(confirmed|uncertain|failed_safe). Never blindly retry an uncertain submit. After pausing for approval, verify the active account, tab and target again before taking any browser action.',
      ...(process.env.KITH_BROWSER_MODE?.trim().toLowerCase() === 'windows-host'
        ? ['Browser File Upload (Windows Host): The active Chrome runs natively on Windows. Before passing any WSL path (/home/...) to browser-use file upload inputs, convert it via wslpath -w <path> (e.g. \\\\wsl.localhost\\Ubuntu\\...).']
        : []),
      `Initial budget: ${budget.increment} distinct tool calls. Kith will ask for budget approval when needed.`,
      ...(localTools && localTools !== 'none' ? [`Installed Local CLIs (availability only): ${localTools}`] : []),
      ...workerInstructions(task, payload, deps),
      ...(lessons ? [lessons] : []),
      ...loadedSkills.map((skill) => `### ${skill.name}\n${skill.content}`),
      ...(recalledMemory ? [recalledMemory] : []),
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
      onTextDelta: (delta) => { touchWatchdog(); streamedText = (streamedText + delta).slice(0, 128_000); },
      onToolUpdate: (id, title, status) => {
        if (signal.aborted) return;
        touchWatchdog();
        const now = new Date().toISOString();
        const detail = platforms.prefix() + redactSecrets(`${title} (${status})`);
        const callId = id || `tc_${++anonymousCalls}`;
        if (!engine.startsWith('api:') && !budget.observe(callId, session)) return;
        if (toolCalls.length < 640) {
          traceEvents.push({ step: 'tool', id: callId, at: now, title: platforms.prefix() + redactSecrets(title), status });
          toolCalls.push({ id: callId, title: redactSecrets(title), status, timestamp: now });
        }
        checkpoint(task.id, JSON.stringify({ stage: 'tool', detail, updatedAt: now }));
        deps.eventBus.emit('task.progress', { taskId: task.id, scopeId: task.scopeId, stage: 'tool', detail });
      },
      onThoughtDelta: (delta) => {
        if (!delta || signal.aborted) return;
        touchWatchdog();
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
    let rejectRun!: (err: Error) => void;
    const interrupted = new Promise<never>((_, reject) => {
      rejectRun = reject;
      onPromptAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onPromptAbort, { once: true });
    });
    const watchdog = new WorkerStallWatchdog(
      deps.stallTimeoutMs ?? 180_000,
      () => deps.taskRepo.getById?.(task.id)?.status === 'waiting_approval' || Boolean(deps.isWaitingLogin?.(task.id)),
      (elapsed) => {
        const sec = Math.max(1, Math.round(elapsed / 1000));
        void Promise.resolve().then(() => session.cancel()).catch(() => undefined);
        void closeSession();
        rejectRun(new Error(`Worker stalled (no progress for ${sec}s); aborted to release locks.`));
      },
    );
    touchWatchdog = () => watchdog.touch();
    watchdog.start();
    let result: AgentPromptResult;
    let recoveryTurns = 0;
    let promptError: string | undefined;
    try {
      result = await budget.run(session, promptText, callbacks, interrupted, signal);
      const recoveryPrompt = !budget.declined && isNormalStop(result) && !signal.aborted
        ? recoveryPromptForTrace(traceEvents, result.text, slug || undefined)
        : null;
      if (recoveryPrompt) {
        traceEvents.push({ step: 'shell_recovery' });
        result = combineTurns(result, await budget.run(session, recoveryPrompt, callbacks, interrupted, signal));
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
      watchdog.stop();
      signal.removeEventListener('abort', onPromptAbort);
    }
    recordUsage(deps.billing, {
      lane: 'task', taskId: task.id, connectionId: pin?.connectionId, engine, model: result.model ?? pin?.model,
      billingMode: engine.startsWith('acp:') ? 'acp_subscription' : 'api_token',
      inputTokens: result.inputTokens, outputTokens: result.outputTokens, turns: budget.turns + recoveryTurns, toolCalls: result.toolCalls,
      durationMs: result.durationMs,
    });
    const redacted = redactSecrets(result.text);
    const rawOutput = deps.maintenance.rewriteInlineImages ? deps.maintenance.rewriteInlineImages(redacted, task.id) : redacted;
    const planned = ['workstream-step','mission-step','temp-worker'].includes(task.kind);
    const required = requiresExecutionReport(task, payload);
    const next = planned ? readWorkstreamReport(rawOutput, !required) : undefined;
    const summary = planned ? stripWorkstreamReportBlock(rawOutput) || next?.summary || '执行结果缺少有效摘要' : rawOutput;
    const issues = platforms.issues(true);
    const incomplete = issues.length && (!next || next.status === 'completed');
    const failure = workerFailure(result, signal, promptError)
      ?? formatUnresolvedRefusal(traceEvents, result.text, summary)
      ?? (incomplete ? issues.map(i => '【' + i.platform + '】' + i.detail).join('，') : undefined);
    const artifactPath = saveOutput(deps, task.id, 'result.md', rawOutput);
    emitTaskTrace(deps.observability, task, payload, {
      engine, model: result.model, startedIso: new Date(startedAt).toISOString(),
      durationMs: result.durationMs, ttftMs: result.ttftMs, inputTokens: result.inputTokens,
      outputTokens: result.outputTokens, thoughtTokens: result.thoughtTokens, promptInput: promptText,
      output: rawOutput, thoughts: redactSecrets(thoughts) || undefined, toolCalls, error: failure,
    });
    traceEvents.push({ step: failure ? 'worker_failed' : 'worker_done', stopReason: result.stopReason, toolCalls: result.toolCalls, artifactPath });
    const context = failure || issues.length ? platforms.summary() : '';
    return { ok: !failure && !budget.declined, cancelled: budget.declined, platformIssues: issues.length ? issues : undefined,
      reportedOutcome: next ?? (required && !failure ? missingExecutionReport() : undefined), execution: pin && { ...pin, model: result.model ?? pin.model }, summary: context + (failure ?? summary), artifactPath, rawOutput,
      ...(appliedLessonIds.length ? { appliedLessonIds } : {}) };
  } finally {
    signal.removeEventListener('abort', onAbort);
    await closeSession();
  }
  } finally {
    await releaseDelegation?.();
    deps.cancelTaskLogins?.(task.id);
    await releaseBrowserTabs?.();
  }
}

import type { EventBusPort } from '../contracts/events.js';
import type {
  AgentEnginePort,
  AgentSessionHandle,
  BillingRecorderPort,
  CapabilityServerPort,
  ExternalMcpPort,
  MaintenancePort,
  ObservabilityPort,
  ProjectMemoryPort,
  SandboxPort,
  SkillLoaderPort,
  TaskRepo,
} from '../contracts/ports.js';
import type { TaskRecord } from '../contracts/types.js';
import { redactSecrets, shouldOffloadArtifact } from '../kernel/dlp.js';
import { classifyTaskEffort } from '../kernel/effort-router.js';
import { resolveSafeSandboxWorkDir, resolveSafeWorkerCwd } from './permission-policy.js';
import type { TaskApprovalGate } from './task-approval-gate.js';
import { detectUpstreamBlockReply, emitTaskTrace, recoverEmptyWorkerReply } from './task-trace.js';
import { formatScopedLessonsSection } from './workstream-protocol.js';

export { detectUpstreamBlockReply };

export interface TaskExecutionHooks {
  enrichPrompt?: (task: TaskRecord, payload: Record<string, unknown>) => string[];
  formatSummary?: (task: TaskRecord, payload: Record<string, unknown>, rawOutput: string) => string;
}

export interface TaskOutcome {
  ok: boolean;
  summary: string;
  artifactPath?: string;
  rawOutput?: string;
}

export interface TaskExecutorDeps {
  workspaceDir: string;
  taskRepo: TaskRepo;
  engine: AgentEnginePort;
  sandbox: SandboxPort;
  capabilityServer: CapabilityServerPort;
  externalMcps: ExternalMcpPort;
  skills: SkillLoaderPort;
  memory?: ProjectMemoryPort;
  billing: BillingRecorderPort;
  maintenance: MaintenancePort;
  eventBus: EventBusPort;
  observability?: ObservabilityPort;
  gate: TaskApprovalGate;
  taskToolNames?: string[];
  extraAllowedCwdRoots?: string[];
  getLocalToolsSummary?: () => string;
  hooks?: TaskExecutionHooks;
  onSessionReady: (taskId: string, session: AgentSessionHandle) => void;
  onWriteRootsReady?: (taskId: string, roots: string[]) => void;
  onSandboxDirReady?: (taskId: string, sandboxDir: string) => void;
  onLocksReleased: () => void;
}

export async function executeSandboxTask(
  deps: TaskExecutorDeps,
  task: TaskRecord,
  payload: Record<string, unknown>,
  command: string,
  resourceKeys: string[],
  traceEvents: Array<Record<string, unknown>>
): Promise<TaskOutcome> {
  const requestedCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : undefined;
  const workDir = resolveSafeSandboxWorkDir(deps.workspaceDir, requestedCwd, `sandbox/tasks/${task.id}`);
  const timeoutMs = typeof payload.timeoutMs === 'number' ? payload.timeoutMs : 30_000;
  const allowNetwork = Boolean(payload.allowNetwork);

  const decision = await deps.gate.requestPermission(
    task,
    resourceKeys,
    {
      sessionId: task.id,
      toolName: 'sandbox_exec',
      title: `Sandbox command: ${command.slice(0, 80)}`,
      kind: 'execute',
      rawInput: { workDir, command, timeoutMs, allowNetwork },
      options: [
        { optionId: 'allow', kind: 'allow_once', name: 'Approve sandbox command' },
        { optionId: 'deny', kind: 'reject_once', name: 'Deny sandbox command' },
      ],
    },
    traceEvents,
    deps.onLocksReleased
  );
  if (decision.outcome !== 'selected' || decision.optionId !== 'allow') {
    return { ok: false, summary: 'Sandbox execution denied or cancelled.' };
  }

  deps.taskRepo.updateCheckpoint(task.id, JSON.stringify({ stage: 'sandbox_exec', workDir, command }));
  deps.eventBus.emit('task.progress', { taskId: task.id, stage: 'sandbox_exec', detail: `Running in ${deps.sandbox.name}` });
  const startedAt = Date.now();
  const res = await deps.sandbox.exec({ workDir, command, timeoutMs, allowNetwork });
  const safeCombined = redactSecrets(
    `exitCode=${res.exitCode} timedOut=${res.timedOut}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`
  );
  const artifactPath = shouldOffloadArtifact(safeCombined)
    ? deps.maintenance.offloadArtifact(task.id, 'sandbox-output.log', safeCombined)
    : undefined;
  deps.billing.record({
    lane: 'task',
    taskId: task.id,
    engine: `sandbox:${deps.sandbox.name}`,
    billingMode: 'acp_subscription',
    turns: 1,
    toolCalls: 1,
    durationMs: Date.now() - startedAt,
  });
  traceEvents.push({ step: 'sandbox', exitCode: res.exitCode, timedOut: res.timedOut, artifactPath });
  const ok = res.exitCode === 0 && !res.timedOut;
  emitTaskTrace(deps.observability, task, payload, { engine: `sandbox:${deps.sandbox.name}`, startedIso: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt, promptInput: command, output: safeCombined, error: ok ? undefined : `exitCode=${res.exitCode}` });
  return { ok, summary: safeCombined.slice(0, 500), artifactPath };
}

const DIAG_WEB_RE = /browser|web|csdn|twitter|\bx\b|网页|浏览器|登录|发帖|发布/i;

function resolveTaskMcpTags(task: TaskRecord, payload: Record<string, unknown>): string[] | undefined {
  if (Array.isArray(payload.mcpTags)) return payload.mcpTags.filter((s): s is string => typeof s === 'string');
  if ((task.kind === 'diagnostics' || task.kind === 'email') && !DIAG_WEB_RE.test(task.title)) return [];
  return undefined;
}

export async function executeWorkerTask(
  deps: TaskExecutorDeps,
  task: TaskRecord,
  payload: Record<string, unknown>,
  resourceKeys: string[],
  traceEvents: Array<Record<string, unknown>>
): Promise<TaskOutcome> {
  const requestedCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : undefined;
  const cwd = resolveSafeWorkerCwd(deps.workspaceDir, requestedCwd, deps.extraAllowedCwdRoots);
  const allowedWriteRoots = cwd === deps.workspaceDir ? [deps.workspaceDir] : [deps.workspaceDir, cwd];
  deps.onWriteRootsReady?.(task.id, allowedWriteRoots);
  const rawSandboxDir = typeof payload.sandboxDir === 'string' && payload.sandboxDir.trim() ? payload.sandboxDir.trim() : undefined;
  const workstreamSandboxDir =
    task.kind === 'workstream-step' && payload.autonomy !== 'manual' && rawSandboxDir
      ? resolveSafeSandboxWorkDir(deps.workspaceDir, rawSandboxDir)
      : undefined;
  if (workstreamSandboxDir) deps.onSandboxDirReady?.(task.id, workstreamSandboxDir);

  const skillIds = Array.isArray(payload.skillIds) ? payload.skillIds.filter((s): s is string => typeof s === 'string') : [];
  const mcpTags = resolveTaskMcpTags(task, payload);
  const loadedSkills = skillIds.map((id) => deps.skills.readSkill(id)).filter((s) => s !== null);
  const mcpServers = [
    deps.capabilityServer.getMcpServerConfig('task', { taskId: task.id }),
    ...deps.externalMcps.getServersForLane('task', mcpTags),
  ];

  let session: AgentSessionHandle;
  try {
    session = await deps.engine.createSession({
      lane: 'task',
      taskId: task.id,
      cwd,
      mcpServers,
      onPermission: (req) =>
        deps.gate.requestPermission(task, resourceKeys, req, traceEvents, deps.onLocksReleased, allowedWriteRoots, workstreamSandboxDir),
    });
  } catch (err) {
    deps.capabilityServer.releaseTaskToken?.(task.id);
    throw err;
  }
  deps.onSessionReady(task.id, session);

  try {
    const objectiveChars = typeof payload.objective === 'string' ? payload.objective.length : task.title.length;
    const effort = classifyTaskEffort(task.kind, task.title, task.queueProfile, objectiveChars);
    const effortModel = await session.setEffort?.(effort.tier);
    traceEvents.push({ step: 'effort', tier: effort.tier, model: effortModel, reason: effort.reason });

    const toolList = deps.taskToolNames?.length ? deps.taskToolNames.join(', ') : 'kith-core tools';
    const maxToolSteps = Math.min(80, Math.max(10, typeof payload.maxToolSteps === 'number' ? Math.floor(payload.maxToolSteps) : 45));
    const localCliSummary = deps.getLocalToolsSummary?.().trim();
    const promptParts = [
      `Execute Task [${task.id}] (${task.kind}): ${task.title}`,
      `Payload: ${JSON.stringify(payload)}`,
      `You have Task Lane access to kith-core tools (${toolList}) and enabled external MCPs.`,
      'ONLY when browser automation is truly needed and a website requires login, QR scan, SMS code, or CAPTCHA, call `kith_request_login` with `waitForCompletion: true` so Kith opens the login modal and dedicated browser directly—never tell the user to run Chrome CLI commands manually, and never fabricate results or bypass login/CAPTCHA.',
      'Efficiency First: Evaluate the best path BEFORE acting: (1) Native `kith_*` capabilities, official APIs, or mature CLIs (`rclone`/`gh`/`gws`); (2) Dedicated external MCPs; (3) Browser automation (`browser-use`/`playwright`) ONLY for web-only/social/interactive flows; (4) Custom scripts only as a last resort when existing tools/CLIs/MCPs cannot handle a repeatable workflow. Install missing user CLIs directly into user-space ~/.local/bin (already on PATH) without using sudo, and only pause for approval on genuine decisions, logins, or irreversible/external actions.',
      ...(localCliSummary && localCliSummary !== 'none'
        ? [`Installed Local CLIs (already persisted on PATH, reuse directly without reinstalling): ${localCliSummary}`]
        : []),
      `Token Discipline: Keep tool calls under ${maxToolSteps} steps; avoid redundant \`kith_memory_search\` / \`kith_email_list\` calls, and read large source files by targeted line ranges instead of whole files.`,
      ...(workstreamSandboxDir && rawSandboxDir
        ? [`Dedicated Worker Sandbox: You have full auto-approved permissions inside your isolated sandbox dir \`${rawSandboxDir}\` (\`kith_sandbox_exec\` with workDir="${rawSandboxDir}", and file edit/move/delete inside it without prompting the user). Still keep kith.db, secrets.env, and config/ untouched.`]
        : []),
      'NEVER read or query kith.db, secrets.env, auth-profiles, or config/ via shell/sqlite3/python; always use kith_* MCP tools (kith_memory_search, kith_inspect_task, kith_email_*, kith_context_*). Do NOT run manual docker run to test monitor scripts; Kith runs monitors automatically and logs results to workstream activity.',
      ...(deps.hooks?.enrichPrompt?.(task, payload) ?? []),
    ];
    const wsSlug = typeof payload.project === 'string' ? payload.project.trim() : '';
    const lessonsBlock = wsSlug && deps.memory ? formatScopedLessonsSection(wsSlug, deps.memory.listLessons()) : null;
    if (lessonsBlock) promptParts.push(lessonsBlock);
    if (loadedSkills.length > 0) {
      promptParts.push(`Loaded Skills:\n${loadedSkills.map((s) => `### ${s.name}\n${s.content}`).join('\n\n')}`);
    }
    const startedIso = new Date().toISOString();
    const promptText = promptParts.join('\n\n');
    let thoughtBuf = '';
    let fullThoughts = '';
    let lastThoughtAt = 0;
    let thoughtSteps = 0;
    let toolEvents = 0;
    const seenToolIds = new Set<string>();
    let budgetAborted = false;
    const toolCalls: Array<{ id: string; title: string; status: string; timestamp: string }> = [];
    let res;
    try {
      res = await session.prompt(promptText, {
        onToolUpdate: (tid, title, status) => {
          const detail = `${title} (${status})`;
          const nowIso = new Date().toISOString();
          if (toolEvents < 120) {
            toolEvents += 1;
            const callId = tid || `tc_${toolEvents}`;
            seenToolIds.add(callId);
            traceEvents.push({ step: 'tool', at: nowIso, title, status });
            toolCalls.push({ id: callId, title, status, timestamp: nowIso });
            if (!budgetAborted && seenToolIds.size >= maxToolSteps) {
              budgetAborted = true;
              traceEvents.push({ step: 'tool_budget_exceeded', limit: maxToolSteps });
              void session.cancel().catch(() => undefined);
            }
          }
          deps.taskRepo.updateCheckpoint(task.id, JSON.stringify({ stage: 'tool', detail, updatedAt: nowIso }));
          deps.eventBus.emit('task.progress', { taskId: task.id, stage: 'tool', detail });
        },
        onThoughtDelta: (delta) => {
          if (!delta) return;
          const safeDelta = redactSecrets(delta);
          fullThoughts = `${fullThoughts}${safeDelta}`.slice(-16_000);
          thoughtBuf += delta;
          const now = Date.now();
          if (now - lastThoughtAt < 2500 || thoughtBuf.trim().length < 24) return;
          const clean = redactSecrets(thoughtBuf).replace(/\s+/g, ' ').trim().slice(0, 90);
          thoughtBuf = '';
          lastThoughtAt = now;
          if (!clean) return;
          if (thoughtSteps < 15) {
            thoughtSteps += 1;
            traceEvents.push({ step: 'thought', at: new Date(now).toISOString(), detail: clean });
          }
          deps.eventBus.emit('task.progress', { taskId: task.id, stage: 'thought', detail: clean });
        },
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      emitTaskTrace(deps.observability, task, payload, { engine: deps.engine.name, startedIso, durationMs: Math.max(0, Date.now() - Date.parse(startedIso)), promptInput: promptText, output: '', thoughts: fullThoughts || undefined, toolCalls, error: msg });
      throw err;
    }
    if (!res.text.trim() && !budgetAborted && res.stopReason !== 'cancelled') {
      res = await recoverEmptyWorkerReply(session, res, traceEvents);
    }
    deps.billing.record({
      lane: 'task',
      taskId: task.id,
      engine: deps.engine.name,
      model: res.model,
      billingMode: res.inputTokens !== undefined ? 'api_token' : 'acp_subscription',
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
      turns: 1,
      toolCalls: res.toolCalls,
      durationMs: res.durationMs,
    });
    const safeText = redactSecrets(res.text);
    const cleanSummary = deps.hooks?.formatSummary ? deps.hooks.formatSummary(task, payload, safeText) : safeText;
    const artifactPath = shouldOffloadArtifact(safeText)
      ? deps.maintenance.offloadArtifact(task.id, 'result.md', safeText)
      : undefined;
    const blockedReason = detectUpstreamBlockReply(safeText, res.toolCalls);
    emitTaskTrace(deps.observability, task, payload, {
      engine: deps.engine.name, model: res.model, startedIso, durationMs: res.durationMs, ttftMs: res.ttftMs,
      inputTokens: res.inputTokens, outputTokens: res.outputTokens, thoughtTokens: res.thoughtTokens,
      promptInput: promptText, output: safeText, thoughts: fullThoughts || undefined, toolCalls, error: blockedReason ?? undefined,
    });
    if (blockedReason) {
      traceEvents.push({ step: 'upstream_blocked', reason: blockedReason, toolCalls: res.toolCalls });
      return {
        ok: false,
        summary: `上游模型账号触发校验/受限（${blockedReason}），请在设置中检查并重新授权`,
        artifactPath,
        rawOutput: safeText,
      };
    }
    traceEvents.push({ step: 'acp_done', stopReason: res.stopReason, toolCalls: res.toolCalls, artifactPath });
    return { ok: true, summary: cleanSummary || `Completed (${res.stopReason})`, artifactPath, rawOutput: safeText };
  } finally {
    deps.capabilityServer.releaseTaskToken?.(task.id);
    await session.close().catch(() => undefined);
  }
}

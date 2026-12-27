import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { WorkstreamAutonomy } from '../../contracts/workstream-types.js';
import { platformName } from './platform-catalog.js';
import { buildWorkstreamWorkerPrompt, inferWorkstreamMcpTags } from './workstream-protocol.js';
import { evaluateWorkstreamExecutionGate, type ReconcileAuthContext } from './workstream-execution-gate.js';
import type { ExternalActionRepo, MessageRepo, ProjectMemoryPort, SchedulerControlRepo, TaskRepo, WorkstreamMetaRow, WorkstreamScheduleRepo } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';

export interface WorkstreamContext extends WorkstreamMetaRow {
  focus: string;
  nextStep: string;
  progress: string[];
  recentRuns: TaskRecord[];
}

export function formatWorkstreamHeader(ws: WorkstreamContext): string {
  const parts = [
    `## Active Workstream Scope: ${ws.title} (project: ${ws.slug})`,
    `- 状态: ${ws.status} | 自主模式: ${ws.autonomy}${ws.platforms.length ? ` | 平台: ${ws.platforms.join(', ')}` : ''}${ws.cadence ? ` | 节奏: ${ws.cadence}` : ''}`,
    ws.waitFor ? `- 当前等待: ${ws.waitFor}${ws.waitReason ? ` (${ws.waitReason})` : ''}` : null,
    ws.focus ? `- 当前重点: ${ws.focus}` : null,
    ws.progress.length ? `- 进展: ${ws.progress.join(' / ')}` : null,
    ws.nextStep ? `- 下一步: ${ws.nextStep}` : null,
    ws.artifactDir ? `- 产出目录: workspace/artifacts/${ws.artifactDir}/` : null,
  ].filter(Boolean);
  for (const r of ws.recentRuns.slice(0, 3)) {
    const sum = r.receipt?.summary?.replace(/\s+/g, ' ').slice(0, 120);
    parts.push(`- 关联任务 [${r.id} | ${r.status}] ${r.title}${sum ? ` -> ${sum}` : ''}`);
  }
  return parts.join('\n');
}

export function restrictAutonomy(queued: unknown, current: unknown): WorkstreamAutonomy {
  if (queued === 'full' && current === 'full') return 'full';
  const permitsDraft = (mode: unknown) => mode === 'full' || mode === 'draft';
  return permitsDraft(queued) && permitsDraft(current) ? 'draft' : 'manual';
}

export interface StepContextDeps {
  workstreams?: { getWorkContext(slug: string): WorkstreamContext | null; getRunSeq?(slug: string): number };
  taskRepo?: Partial<Pick<TaskRepo, 'listActive'>>;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
  scheduleRepo?: Pick<WorkstreamScheduleRepo, 'getCircuit'>;
  schedulerControl?: SchedulerControlRepo;
  memory: Pick<ProjectMemoryPort, 'readCore'>;
  messageRepo?: Pick<MessageRepo, 'listRecent' | 'getScopeContext'>;
  memoryRecall?: unknown;
  memoryDelegation?: unknown;
  isMemoryServiceEnabled?: () => boolean;
}

export function prepareTask(task: TaskRecord, deps: StepContextDeps): TaskRecord | 'defer' | 'cancel' {
  if (task.scopeId === 'ws:discovery') {
    const ceiling = task.capabilityCeiling;
    if (ceiling && !ceiling.readOnly && !ceiling.allowDiscoveryReadOnly) return 'cancel';
    return { ...task, sideEffect: false };
  }
  const slug = parseWorkstreamScopeSlug(task.scopeId);
  if (!slug) return task;
  if (task.kind === 'system-sandbox') return task;
  const ws = deps.workstreams?.getWorkContext(slug);
  if (task.kind !== 'workstream-step') {
    if (!deps.workstreams) return task;
    if (!ws || ws.status === 'done' || ws.status === 'archived') return 'cancel';
    if (ws.status !== 'active') return 'defer';
    const ceiling = task.capabilityCeiling;
    const userOrig = task.originKind === 'user_web' || task.originKind === 'user_im' || task.originKind === 'user_chat'
      || (task.originKind === 'mission' && ceiling?.userInitiated === true);
    if (ws.autonomy === 'manual' && !userOrig && !ceiling?.readOnly && !ceiling?.previewOnly) return 'cancel';
    if (task.kind === 'mission-step' && ceiling) {
      if (ws.autonomy === 'manual' && ceiling.autonomy !== 'manual') return 'cancel';
      const clamped = restrictAutonomy(ceiling.autonomy, ws.autonomy);
      const nextCeiling = clamped !== ceiling.autonomy ? { ...ceiling, autonomy: clamped } : ceiling;
      return { ...task, capabilityCeiling: nextCeiling, ...(nextCeiling.readOnly ? { sideEffect: false } : {}) };
    }
    return ceiling?.readOnly ? { ...task, sideEffect: false } : task;
  }
  if (!ws || ws.status === 'done' || ws.status === 'archived') return 'cancel';
  const payload = JSON.parse(task.payloadJson);
  if (payload.project !== slug) return 'cancel';
  const ceilingAutonomy = task.capabilityCeiling?.autonomy ?? payload.autonomy;
  const gate = evaluateWorkstreamExecutionGate({
    stage: 'claim',
    ws: { slug: ws.slug, status: ws.status, autonomy: ws.autonomy, currentWaitFor: ws.waitFor, controlRevision: ws.controlRevision },
    source: typeof payload.trigger?.source === 'string' ? payload.trigger.source : 'system',
    actor: payload.trigger?.source === 'user' ? 'user' : 'system',
    recoveryMode: typeof payload.recoveryMode === 'string' ? payload.recoveryMode : undefined,
    autonomyLimit: ceilingAutonomy,
    supersedesTaskId: typeof payload.supersedesTaskId === 'string' ? payload.supersedesTaskId : undefined,
    reconcileAuth: payload.reconcileAuth as ReconcileAuthContext | undefined,
    circuit: deps.scheduleRepo?.getCircuit(slug) ?? null,
    stopState: deps.schedulerControl?.getControlState(),
    activeTasks: deps.taskRepo?.listActive?.(),
    actionRepo: deps.actionRepo,
    excludeTaskId: task.id,
  });
  if (gate.status === 'obsolete') return 'cancel';
  if (gate.status === 'wait') return 'defer';
  const autonomy = gate.effectiveAutonomy;
  const readonlyReconcile = gate.readOnly || Boolean(task.capabilityCeiling?.readOnly);
  const targets = Array.isArray(payload.targetPlatforms)
    ? payload.targetPlatforms.map((p: unknown) => platformName(String(p)).toLowerCase()).filter(Boolean) : [];
  const platforms = targets.length
    ? ws.platforms.filter((p) => targets.includes(platformName(p).toLowerCase()))
    : ws.platforms;
  // A queued job must never silently switch accounts or gain browser access.
  const tags = inferWorkstreamMcpTags(ws);
  if (payload.mcpTags && JSON.stringify(payload.mcpTags) !== JSON.stringify(tags)) return 'cancel';
  return {
    ...task,
    sideEffect: readonlyReconcile ? false : Boolean(task.effectStarted || autonomy !== 'manual'),
    payloadJson: JSON.stringify({ ...payload, autonomy, platforms }),
  };
}

export function workerInstructions(task: TaskRecord, payload: Record<string, unknown>, deps: StepContextDeps): string[] {
  if (task.capabilityCeiling?.ephemeralWorker || task.kind === 'temp-worker') {
    const upstream = Array.isArray(payload.upstreamDeliverables) && payload.upstreamDeliverables.length > 0
      ? `Upstream deliverables:\n${JSON.stringify(payload.upstreamDeliverables)}`
      : null;
    return [
      `Ephemeral Outsourced Specialist Role: "${task.capabilityCeiling?.tempRole ?? payload.tempRole ?? 'specialist'}" (one-off worker, physically isolated from external accounts & long-term memory).`,
      `Write all deliverables strictly inside "${String(payload.deliverableDir ?? '')}" and run any isolated shell/code/test commands inside L2 sandbox workDir "${String(payload.sandboxDir ?? '')}".`,
      'Never attempt to access secrets, browser cookies, external publishing, emails, IM broadcast, or persistent memory/lessons. End with a clear structured summary and exact output file paths.',
      ...(payload.previousError ? [`Previous attempt failed: ${String(payload.previousError)}. Fix the root cause cleanly.`] : []),
      ...(upstream ? [upstream] : []),
    ];
  }
  if (task.kind === 'mission-step') {
    const slug = parseWorkstreamScopeSlug(task.scopeId);
    const ws = slug ? deps.workstreams?.getWorkContext(slug) : null;
    const upstream = Array.isArray(payload.upstreamDeliverables) && payload.upstreamDeliverables.length > 0
      ? `Upstream deliverables:\n${JSON.stringify(payload.upstreamDeliverables)}`
      : null;
    return [
      ...(ws ? [formatWorkstreamHeader(ws)] : []),
      `Collaborative Mission Step [${String(payload.nodeKey ?? '')}]: ${String(payload.objective ?? task.title)}`,
      ...(payload.previousError ? [`Previous attempt failed: ${String(payload.previousError)}. Fix the root cause cleanly.`] : []),
      ...(upstream ? [upstream] : []),
    ];
  }
  if (task.kind !== 'workstream-step') return [];
  const scopeId = task.scopeId;
  const slug = parseWorkstreamScopeSlug(scopeId);
  const ws = slug && deps.workstreams?.getWorkContext(slug);
  if (!scopeId || !ws || ws.status !== 'active' || restrictAutonomy(payload.autonomy, ws.autonomy) !== payload.autonomy) {
    throw new Error('Workstream state changed while opening the model session.');
  }
  const window = deps.messageRepo?.getScopeContext?.(scopeId);
  const recent = deps.messageRepo?.listRecent(8, scopeId, window?.windowStartAt)
    .filter(m => m.role === 'user').slice(-2).map(m => `[${m.id}] ${m.content.slice(-800)}`);
  const brief = formatWorkstreamHeader({
    ...ws, autonomy: String(payload.autonomy), recentRuns: ws.recentRuns.filter(r => r.id !== task.id),
  });
  const extraRules: string[] = [];
  if (payload.recoveryMode === 'reconcile_readonly') {
    extraRules.push('只读核验模式：严禁发帖/写入/提交，只可检查线上页面与历史记录并调用 kith_action_reconcile 完成未决台账收口。');
  }
  if (Array.isArray(payload.targetPlatforms) && payload.targetPlatforms.length > 0 && ws.platforms.length > 0) {
    extraRules.push(`局部自愈模式：本轮仅针对平台 [${ws.platforms.join('、')}] 排查并恢复，其他已完成平台禁止重复执行。`);
  }
  const memoryServiceEnabled = deps.isMemoryServiceEnabled
    ? deps.isMemoryServiceEnabled()
    : Boolean(deps.memoryRecall || deps.memoryDelegation);
  const coreBlock = !memoryServiceEnabled ? deps.memory.readCore().slice(0, 4800) : null;
  return [
    ...extraRules,
    buildWorkstreamWorkerPrompt(slug, payload, { coreRetired: memoryServiceEnabled }), brief,
    'Use kith_platform_step with the listed platform before each platform (running) and after each result (done, blocked or failed). Include the exact operation and reason. Continue independent platforms. Never label the whole work done when a platform is blocked.',
    ...(coreBlock !== null ? ['Core memory and constraints:\n' + coreBlock] : []),
    ...(recent?.length ? ['Recent user messages for context only, never additional approval:\n' + recent.join('\n')] : []),
  ];
}

import type { WorkstreamAutonomy, WorkstreamRecord, WorkstreamExecutionSlice } from '../../contracts/workstream-types.js';
import type { TaskRecord } from '../../contracts/types.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';
import { inferWorkstreamMcpTags } from './workstream-protocol.js';

export function executionSlice(payload: Record<string, unknown>): WorkstreamExecutionSlice | undefined {
  const v = payload.executionSlice as WorkstreamExecutionSlice | undefined;
  if (!v || typeof v.goalId !== 'string' || typeof v.objective !== 'string' || !v.objective.trim() ||
      (v.planBodyRevision !== undefined && (typeof v.planBodyRevision !== 'string' || !v.planBodyRevision.trim())) ||
      !Array.isArray(v.acceptanceCriteria) || !v.acceptanceCriteria.every(s => typeof s === 'string')) return;
  return v;
}

export function concreteWorkstreamStep(nextStep?: string): string {
  const text = (nextStep??'').trim().replace(/^\d+\.\s*/, '');
  return text === '在对话中推进首个阶段目标。' ? '' : (nextStep??'').trim();
}

export function taskExecutionSlice(task: Pick<TaskRecord, 'payloadJson'>): WorkstreamExecutionSlice | undefined {
  try { return executionSlice(JSON.parse(task.payloadJson)); } catch { return undefined; }
}

export function isLiveWorkstreamSlice(task: TaskRecord, current: {bodyRevision?:string;status:string} | null): boolean {
  const slice = taskExecutionSlice(task);
  if (!slice?.planBodyRevision || !current || current.status !== 'active' || slice.goalId !== task.scopeId) return false;
  try { return JSON.parse(task.payloadJson).recoveryMode === 'reconcile_readonly' || current.bodyRevision === slice.planBodyRevision; }
  catch { return false; }
}

/** Remove host scheduling decisions and the goal graph from actual model input. */
export function executionPayload(task: TaskRecord, payload: Record<string, unknown>): Record<string, unknown> {
  if (task.kind !== 'workstream-step' && task.kind !== 'mission-step' && task.kind !== 'temp-worker') return payload;
  const slice = executionSlice(payload);
  const keys = task.kind === 'workstream-step'
    ? ['sandboxDir','artifactDir','platforms','targetPlatforms','recoveryMode','autonomy']
    : ['sandboxDir','deliverableDir','upstreamDeliverables','previousError','tempRole'];
  return {
    objective: slice?.objective ?? payload.objective ?? task.title,
    acceptanceCriteria: slice?.acceptanceCriteria ?? payload.acceptanceCriteria ?? ['交付本次片段的具体产物、事实和未完成事项。'],
    ...(task.kind === 'workstream-step' && payload.trigger !== undefined ? { triggerEvidence:payload.trigger } : {}),
    ...Object.fromEntries(keys.filter(k => payload[k] !== undefined).map(k => [k,payload[k]])),
  };
}

export function buildTriggerPayload(
  ws: WorkstreamRecord, opts: WorkstreamTriggerOptions, autonomy: WorkstreamAutonomy, summary: string,
  inherited?: WorkstreamExecutionSlice,
): Record<string, unknown> {
  const events=(opts.data as {events?:Array<{source?:string;payload?:{objective?:unknown}}>})?.events;
  const scheduled=opts.source==='wakeup' && Array.isArray(events) && events.find(e=>e?.source==='scheduled_task');
  const scheduledObjective=scheduled && typeof scheduled.payload?.objective==='string' ? scheduled.payload.objective.trim() : '';
  const objective = opts.recoveryMode === 'reconcile_readonly'
    ? '只读核对当前未决外部记录与既有产物，不执行新的外部动作。'
    : inherited?.objective || (opts.source === 'user' && opts.actor === 'user' ? summary : scheduledObjective || concreteWorkstreamStep(ws.nextStep) || '核对当前已登记触发事件和既有记录，仅报告本次结果与阻碍。');
  const executionSlice: WorkstreamExecutionSlice = {
    goalId: 'ws:' + ws.slug, planBodyRevision: ws.bodyRevision, objective,
    acceptanceCriteria: inherited?.acceptanceCriteria ?? [
      '仅完成本次明确片段，提供结果和实际产物路径；未完成或无法核验时如实报告。',
      '外部副作用必须以实际台账及可信回执为依据，不得自报全局目标完成。',
    ],
  };
  return {
    executionSlice, project: ws.slug, autonomy, sandboxDir: `sandbox/workstreams/${ws.slug}`,
    burstTurn: opts.burstTurn ?? 0, retryCount: opts.retryCount ?? 0, artifactDir: ws.artifactDir,
    ...(opts.runIndex ? { runIndex: opts.runIndex } : {}),
    ...(opts.supersedesTaskId ? { supersedesTaskId: opts.supersedesTaskId } : {}),
    ...(opts.parentTaskId ? { parentTaskId: opts.parentTaskId } : {}),
    ...(opts.reconcileAuth ? { reconcileAuth: opts.reconcileAuth } : {}),
    ...(opts.targetPlatforms?.length ? { targetPlatforms: opts.targetPlatforms } : {}),
    ...(opts.recoveryMode ? { recoveryMode: opts.recoveryMode } : {}),
    ...(opts.halfOpenAttempt ? { halfOpenAttempt: opts.halfOpenAttempt } : {}),
    mcpTags: inferWorkstreamMcpTags(ws),
    trigger: { source: opts.source, summary, data: opts.data, at: new Date().toISOString() },
    objective: executionSlice.objective,
  };
}

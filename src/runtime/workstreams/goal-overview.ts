import type { GoalOverview } from '../../contracts/goal-overview.js';
import type { MissionDetailRecord } from '../../contracts/mission-types.js';
import type { WorkstreamRecord } from '../../contracts/workstream-types.js';
import { taskExecutionSlice, concreteWorkstreamStep } from './workstream-task-contract.js';

const RUNNING = new Set(['queued','running','waiting_approval','needs_human_check']);
const STOPPED = new Set(['done','archived','cancelled','failed']);
const compact = (s: string) => s.replace(/\s+/g,' ').trim().slice(0,600);

export function buildGoalOverview(workstreams: WorkstreamRecord[], missions: MissionDetailRecord[]): GoalOverview[] {
  const goals = workstreams.map((ws): GoalOverview => {
    const id = 'ws:' + ws.slug;
    const configuredStep = concreteWorkstreamStep(ws.nextStep);
    const registered = Boolean(configuredStep || ws.nextWakeup || ws.monitor || ws.businessHealth?.some(h=>h.planId && h.status!=='paused'));
    const own = ws.recentRuns.filter(t => t.kind === 'workstream-step' && t.scopeId === id);
    const current = own.find(t => RUNNING.has(t.status));
    const lastTask = own.find(t => t.receipt);
    const last = lastTask?.receipt;
    const alreadyDelivered = lastTask && ws.waitFor==='user' && ws.waitReason?.startsWith('本次片段已提交')
      && taskExecutionSlice(lastTask)?.planBodyRevision === ws.bodyRevision;
    const nextStep = alreadyDelivered ? '' : configuredStep;
    const waiting = current?.status === 'waiting_approval' ? '等待核对本次操作。'
      : current?.status === 'needs_human_check' ? '执行结果需人工核对。'
      : ['waiting_user','circuit_open'].includes(ws.phase) ? ws.waitReason || '等待协调层或用户决定。' : undefined;
    const busy = current?.status === 'queued' || current?.status === 'running' || current?.status === 'waiting_approval';
    return {
      id, kind:'workstream', scopeId:id, title:ws.title, objective:ws.focus, status:ws.status, updatedAt:ws.updatedAt, revision:ws.revision,
      progress:{completed:ws.goalReceiptCount ?? own.filter(t=>t.status==='done' && t.receipt?.status==='done' && (t.receipt.reportedOutcome?.status==='completed' || (!taskExecutionSlice(t)&&!t.receipt.reportedOutcome))).length, total:ws.goalRunCount ?? own.length,
        ...(last ? {latest:{summary:compact(last.summary),at:last.finishedAt}} : {})},
      ...(current ? {current:{id:current.id,title:taskExecutionSlice(current)?.objective ?? current.title,status:current.status}} : {}),
      ...(!STOPPED.has(ws.status) && nextStep ? {next:{title:nextStep, ...(ws.nextWakeup ? {at:ws.nextWakeup.wakeAtIso} : {})}} : {}),
      ...(waiting ? {pendingDecision:waiting} : {}),
      plan:{id,kind:'recurring',state:!registered && !current && ws.phase==='ready' ? 'unplanned' : ws.phase,revision:ws.controlRevision},
      actions:{canTrigger:ws.status==='active'&&!busy&&registered,canPause:ws.status==='active',canResume:ws.status==='paused'},
    };
  });
  const workstreamIds = new Set(goals.map(g=>g.id));
  for (const {mission:m,nodes} of missions) {
    const current = nodes.find(n => n.status === 'running' || String(n.status) === 'needs_review');
    const done = nodes.filter(n => n.status==='done');
    const completeKeys = new Set(done.map(n=>n.nodeKey));
    const next = nodes.find(n => n.status==='pending' && n.dependsOn.every(k=>completeKeys.has(k)));
    const last = [...done].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))[0];
    goals.push({
      id:m.id,kind:'mission',scopeId:m.originScopeId,title:m.title,objective:m.goal,status:m.status,updatedAt:m.updatedAt,
      ...(workstreamIds.has(m.originScopeId)?{parentGoalId:m.originScopeId}:{}),
      progress:{completed:done.length,total:nodes.length,...(last?.outputSummary ? {latest:{summary:compact(last.outputSummary),at:last.finishedAt??last.updatedAt}}:{})},
      ...(current?{current:{id:current.id,title:current.title,status:current.status}}:{}),
      ...(!STOPPED.has(m.status)&&next?{next:{title:next.title}}:{}),
      ...(m.status==='paused'||m.status==='failed'?{pendingDecision:m.failureReason||'计划步骤需核对。'}:{}),
      plan:{id:m.id,kind:'finite',state:nodes.length?m.status:'unplanned'},
      actions:{canTrigger:false,canPause:false,canResume:false},
    });
  }
  return goals;
}

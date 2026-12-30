import type { TaskExecutionReport, TaskReceipt, TaskRecord } from '../../contracts/types.js';

export const EXECUTION_REPORT_INSTRUCTION =
  'End with one fenced kith-result JSON observation: {"status":"completed","summary":"actual output and evidence"} | {"status":"incomplete","summary":"unmet criteria"} | {"status":"blocked","summary":"observed blocker","blocker":"user|time|monitor|login:<site>|capability"}. Report what this fragment produced, never a next goal or future schedule.';
const RESULT_BLOCK_RE = /```kith-result\r?\n([\s\S]*?)\r?\n```/g;
const allowedBlocker = (value: unknown): string =>
  typeof value === 'string' && /^(?:time|monitor|capability|login(?::[\w.-]{1,64})?)$/.test(value.trim()) ? value.trim() : 'user';

/** Read observations, not global plan changes. Historical kith-next blocks can
 * describe an incomplete fragment or blocker but their schedule/goal is ignored. */
export function readWorkstreamReport(text: string, allowHistorical = true): TaskExecutionReport | undefined {
  const last = [...text.matchAll(RESULT_BLOCK_RE)].at(-1)?.[1];
  if (last) {
    try {
      const v = JSON.parse(last) as Record<string, unknown>;
      if (!v || typeof v !== 'object' || Object.keys(v).some(k => !['status','summary','blocker'].includes(k)) ||
          typeof v.summary !== 'string' || !v.summary.trim()) return;
      const summary = v.summary.trim().slice(0,600);
      if (v.status === 'completed' || v.status === 'incomplete') return Object.hasOwn(v,'blocker') ? undefined : {status:v.status,summary};
      if (v.status === 'blocked') return {status:'blocked',summary,blocker:allowedBlocker(v.blocker)};
    } catch {}
    return;
  }
  if (!allowHistorical) return;
  // Decode the historical wire format without ever retaining its scheduling fields.
  const old = [...text.matchAll(/```kith-next\r?\n([\s\S]*?)\r?\n```/g)].at(-1)?.[1];
  if (!old) return;
  try {
    const legacy = JSON.parse(old) as Record<string,unknown>;
    if (!legacy || typeof legacy !== 'object') return;
    if (legacy.action === 'done' && typeof legacy.summary === 'string') return {status:'completed',summary:legacy.summary.slice(0,600)};
    if (legacy.action === 'continue') return {status:'incomplete',summary:'当前已分配片段尚未完成'};
    if ((legacy.action === 'ask_user' || legacy.action === 'wait') && typeof legacy.reason === 'string')
      return {status:'blocked',summary:legacy.reason.slice(0,600),blocker:legacy.action==='wait'?allowedBlocker(legacy.waitFor):'user'};
  } catch {}
}

export function stripWorkstreamReportBlock(text: string): string {
  return text.replace(/\r?\n?```kith-(?:next|result)\r?\n[\s\S]*?\r?\n```\s*/g, '').trim();
}

/** Only newly issued coordinator execution contracts require the new report.
 * Historical task rows and ordinary user work remain readable. */
export function requiresExecutionReport(task: Pick<TaskRecord,'kind'|'payloadJson'>, payload?: Record<string,unknown>): boolean {
  try {
    const p = payload ?? JSON.parse(task.payloadJson);
    return task.kind === 'workstream-step' ? Object.hasOwn(p,'executionSlice')
      : ['mission-step','temp-worker'].includes(task.kind) && Object.hasOwn(p,'acceptanceCriteria');
  } catch { return ['workstream-step','mission-step','temp-worker'].includes(task.kind); }
}
export const missingExecutionReport = (): TaskExecutionReport => ({
  status:'blocked',blocker:'user',summary:'执行者未提交符合本次契约的结果报告，需协调层核对实际产物和未完成事项。',
});
export function executionReportForTask(task: TaskRecord, receipt: TaskReceipt, rawOutput: string): TaskExecutionReport | undefined {
  const required = requiresExecutionReport(task);
  if (receipt.reportedOutcome !== undefined) {
    // Never turn a malformed persisted outcome into success via the old parser.
    return readWorkstreamReport('```kith-result\n'+JSON.stringify(receipt.reportedOutcome)+'\n```',false) ?? missingExecutionReport();
  }
  return readWorkstreamReport(rawOutput,!required) ?? (required ? missingExecutionReport() : undefined);
}

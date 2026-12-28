import type { TaskExecutionReport } from '../../contracts/types.js';

const RESULT_BLOCK_RE = /```kith-result\r?\n([\s\S]*?)\r?\n```/g;
const allowedBlocker = (value: unknown): string =>
  typeof value === 'string' && /^(?:time|monitor|capability|login(?::[\w.-]{1,64})?)$/.test(value.trim()) ? value.trim() : 'user';

/** Read observations, not global plan changes. Historical kith-next blocks can
 * describe an incomplete fragment or blocker but their schedule/goal is ignored. */
export function readWorkstreamReport(text: string): TaskExecutionReport | undefined {
  const last = [...text.matchAll(RESULT_BLOCK_RE)].at(-1)?.[1];
  if (last) {
    try {
      const v = JSON.parse(last) as Record<string, unknown>;
      if (!v || typeof v !== 'object' || Object.keys(v).some(k => !['status','summary','blocker'].includes(k)) ||
          typeof v.summary !== 'string' || !v.summary.trim()) return;
      const summary = v.summary.trim().slice(0,600);
      if (v.status === 'completed' || v.status === 'incomplete') return {status:v.status,summary};
      if (v.status === 'blocked') return {status:'blocked',summary,blocker:allowedBlocker(v.blocker)};
    } catch {}
    return;
  }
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

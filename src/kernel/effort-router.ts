import type { EffortTier, TaskQueueProfile } from '../contracts/types.js';

export interface EffortDecision {
  tier: EffortTier;
  reason: string;
}

const DEEP_CHAT_RE =
  /(架构|系统设计|方案设计|重构|根因|深度分析|全面评估|安全审计|并发|死锁|性能优化|算法|长文|完整实现|architecture|refactor|root cause|deep dive|trade-off|benchmark|security audit)/i;
const SIMPLE_CHAT_RE =
  /(进度|状态|你好|在吗|谢谢|取消|停止|确认|批准|放行|行|可以|ok|yes|no|hi|hello)/i;
const DEEP_TASK_RE =
  /(code|edit|refactor|architect|debug|audit|research|write|article|draft|深度|重构|排查|起草|撰写|梳理)/i;
const ROUTINE_WS_RE = /(新邮件|邮件|巡检|通知|状态|监控|email|monitor|notify|check|status)/i;

/**
 * Classifies a Chat Lane user turn into low / medium / high reasoning effort.
 */
export function classifyChatEffort(userText: string, activeTaskCount = 0): EffortDecision {
  const trimmed = userText.trim();
  const len = trimmed.length;
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0).length;

  if (len >= 220 || trimmed.includes('```') || DEEP_CHAT_RE.test(trimmed) || nonEmptyLines >= 4) {
    return { tier: 'high', reason: 'complex/deep turn' };
  }
  if (len <= 28 || (len <= 60 && SIMPLE_CHAT_RE.test(trimmed))) {
    return { tier: 'low', reason: activeTaskCount > 0 ? 'quick check/ack' : 'short turn' };
  }
  return { tier: 'medium', reason: 'standard discussion' };
}

/**
 * Classifies a background Task Lane job into low / medium / high reasoning effort.
 */
export function classifyTaskEffort(
  kind: string,
  title: string,
  queueProfile: TaskQueueProfile,
  objectiveChars = 0
): EffortDecision {
  const summary = `${kind} ${title}`;
  if (queueProfile === 'heavy' || objectiveChars > 1800 || DEEP_TASK_RE.test(summary)) {
    return { tier: 'high', reason: queueProfile === 'heavy' ? 'heavy queue' : 'deep execution' };
  }
  if (queueProfile === 'fast' && objectiveChars <= 300 && title.trim().length <= 60) {
    return { tier: 'low', reason: 'lightweight fast task' };
  }
  if (kind === 'workstream-step' && ROUTINE_WS_RE.test(title)) {
    return { tier: 'low', reason: 'routine workstream check' };
  }
  return { tier: 'medium', reason: 'routine workspace task' };
}

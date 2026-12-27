import { wakeInstant } from '../../contracts/wakeup.js';
import type { ExternalActionRecord, ExternalActionRepo } from '../../contracts/external-action-types.js';
import type { ModelChoice, ModelPin } from '../../contracts/model-types.js';
import type { CircuitReason, WorkstreamMetaRow } from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import type { WorkstreamAutonomy, WorkstreamRecord } from '../../contracts/workstream-types.js';
import { taskPin } from '../model-routing.js';
import { platformName } from './platform-catalog.js';
import { inferWorkstreamMcpTags } from './workstream-protocol.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';
import { collectLiveTaskIds, partitionPendingActions } from './workstream-state-machine.js';
import { parseWorkstreamTaskMeta } from './workstream-human-check.js';

export const TRANSIENT_FAILURE_RE =
  /ACP connection closed|Worker stalled|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|terminated|502|503|504|Bad Gateway|Service Unavailable|Target closed|CDP|browser.*disconnect|MCP.*closed/i;
const MODEL_LIMIT_RE =
  /429|Quota Exceeded|Rate Limit|Verification Required|Account\s+(?:Restricted|Suspended|Locked)|Authentication\s+(?:Required|Failed)|上游模型账号触发校验|Invalid\s+token/i;
const BUDGET_EXHAUSTED_RE = /Task tool budget exhausted|工具调用额度/i;
export const LOGIN_REQUIRED_RE = /login|登录|验证码|captcha|qr|扫码/i;

export type RecoveryDecision =
  | { action: 'retry'; delayMs: number; options: WorkstreamTriggerOptions; logSummary: string }
  | { action: 'circuit_open'; cause: CircuitReason; reason: string; halfOpenDelayMs?: number; logSummary: string };

export interface FailureRecoveryContext {
  ws: WorkstreamRecord;
  task: TaskRecord;
  receipt?: TaskReceipt;
  summary: string;
  burstTurn: number;
  retryCount: number;
  pendingActions: readonly ExternalActionRecord[];
  retryBaseMs: number;
  halfOpenDelayMs: number;
  isHalfOpenRun: boolean;
  failoverModel?: (pin: ModelPin, reason: string, scopeId?: string) => ModelChoice | null;
}

function recoverablePlatforms(receipt?: TaskReceipt): string[] {
  const issues = receipt?.platformIssues ?? [];
  const names: string[] = [];
  for (const item of issues) {
    if (LOGIN_REQUIRED_RE.test(item.detail)) continue;
    const canon = platformName(item.platform);
    if (canon && !names.includes(canon)) names.push(canon);
  }
  return names;
}

export function planFailureRecovery(ctx: FailureRecoveryContext): RecoveryDecision {
  const { ws, task, receipt, summary, burstTurn, retryCount, pendingActions, retryBaseMs, halfOpenDelayMs, isHalfOpenRun } = ctx;

  if (pendingActions.length > 0) {
    const ids = pendingActions.map((a) => `${platformName(a.platform)}:${a.id}`).join(', ');
    if (retryCount === 0) {
      return {
        action: 'retry',
        delayMs: 5_000,
        logSummary: `检测到未决外发记录（${ids}），自动派发只读核验任务收口`,
        options: {
          source: 'retry',
          autonomyLimit: 'manual',
          recoveryMode: 'reconcile_readonly',
          burstTurn,
          retryCount: 1,
          summary: `检测到未决外发记录（${ids}）。严禁重复发布或写入！请仅用只读浏览器或只读接口核对线上状态，并调用 kith_action_reconcile(confirmed|failed_safe) 完成台账收口。`,
        },
      };
    }
    return {
      action: 'circuit_open',
      cause: 'effect_started',
      reason: `未决外发记录待核实（${ids}）：${summary.slice(0, 90)}`,
      logSummary: `只读核验未完全收口（${ids}），已熔断等待人工核对`,
    };
  }

  if (MODEL_LIMIT_RE.test(summary) && !task.effectStarted) {
    const pin = receipt?.execution ?? taskPin(task);
    const isRateLimit = /429|Rate Limit|Quota/i.test(summary);
    if (retryCount < 2) {
      const backup = pin ? ctx.failoverModel?.(pin, summary, `ws:${ws.slug}`) : null;
      if (backup) {
        return {
          action: 'retry',
          delayMs: 2_000,
          logSummary: `主连接「${pin?.name ?? '默认'}」受限，自动切换备用模型 ${backup.model || backup.connectionId} 续跑`,
          options: {
            source: 'retry',
            autonomyLimit: ws.autonomy,
            recoveryMode: 'model_failover',
            modelChoice: backup,
            burstTurn,
            retryCount: retryCount + 1,
            summary: `原模型连接受限，已自动切换至备用连接（${backup.model || backup.connectionId}），请先核实已有产出后继续未完成步骤。`,
          },
        };
      }
      if (isRateLimit) {
        return {
          action: 'retry',
          delayMs: retryBaseMs * (retryCount + 1),
          logSummary: `模型限流且暂无可用备用连接，退避重试（第 ${retryCount + 1} 次）`,
          options: {
            source: 'retry',
            autonomyLimit: ws.autonomy,
            recoveryMode: 'transient',
            burstTurn,
            retryCount: retryCount + 1,
            summary: '上游模型临时限流，请核实已有进度后继续未完成步骤。',
          },
        };
      }
    }
    return {
      action: 'circuit_open',
      cause: 'transient',
      halfOpenDelayMs: !isHalfOpenRun && isRateLimit ? halfOpenDelayMs : undefined,
      reason: `模型配额或校验受限：${summary.slice(0, 100)}`,
      logSummary: '主备模型均受限，已熔断保护',
    };
  }

  if (LOGIN_REQUIRED_RE.test(summary)) {
    return {
      action: 'circuit_open',
      cause: 'failed',
      reason: `需要人工登录或验证后继续：${summary.slice(0, 100)}`,
      logSummary: '遇到登录或验证码拦截，等待人工完成后恢复',
    };
  }

  const targetPlatforms = recoverablePlatforms(receipt);
  if (targetPlatforms.length > 0 && retryCount < 1) {
    return {
      action: 'retry',
      delayMs: retryBaseMs,
      logSummary: `多平台局部受阻，仅针对【${targetPlatforms.join('、')}】自动重试修复`,
      options: {
        source: 'retry',
        autonomyLimit: ws.autonomy,
        recoveryMode: 'platform_subset',
        targetPlatforms,
        burstTurn,
        retryCount: 1,
        summary: `仅恢复异常平台（${targetPlatforms.join('、')}），已完成平台保持不动。`,
      },
    };
  }

  if (BUDGET_EXHAUSTED_RE.test(summary) && retryCount < 1) {
    return {
      action: 'retry',
      delayMs: 5_000,
      logSummary: '工具调用步数耗尽，自动按断点拆小任务续跑 1 次',
      options: {
        source: 'retry',
        autonomyLimit: ws.autonomy,
        recoveryMode: 'budget_split',
        burstTurn,
        retryCount: 1,
        summary: '上一轮达到工具步数上限，请先检查已有产物、kith_action_list 与进展，只完成下一个最小闭环目标并登记下次唤醒。',
      },
    };
  }

  if (task.effectStarted) {
    return {
      action: 'circuit_open',
      cause: 'effect_started',
      reason: `已产生外部副作用，执行失败后自动熔断：${summary.slice(0, 100)}`,
      logSummary: '任务已触发外部操作且失败，按安全规则熔断防重',
    };
  }

  if (TRANSIENT_FAILURE_RE.test(summary)) {
    if (retryCount < 2) {
      const prompt = retryCount === 0
        ? '上次后台连接断开，核实已有产出和外部状态后继续未完成步骤。'
        : '连续出现连接断开，请改用更稳定的内置工具/API 或分步只读核查后继续推进。';
      return {
        action: 'retry',
        delayMs: retryBaseMs * (retryCount + 1),
        logSummary: `检测到瞬时链路故障，安排第 ${retryCount + 1} 次自动退避恢复`,
        options: {
          source: 'retry',
          autonomyLimit: ws.autonomy,
          recoveryMode: 'transient',
          burstTurn,
          retryCount: retryCount + 1,
          summary: prompt,
        },
      };
    }
    return {
      action: 'circuit_open',
      cause: 'transient',
      halfOpenDelayMs: isHalfOpenRun ? undefined : halfOpenDelayMs,
      reason: `连续瞬时故障已自动熔断：${summary.slice(0, 100)}`,
      logSummary: isHalfOpenRun ? '半开探活仍失败，保持熔断等待介入' : '瞬时故障重试达上限，已熔断并预约冷却后半开探活',
    };
  }

  return {
    action: 'circuit_open',
    cause: 'failed',
    reason: `执行失败已自动熔断：${summary.slice(0, 100)}`,
    logSummary: '执行失败超出可自愈范围，已熔断',
  };
}

export function planPartialPlatformRecovery(
  ws: WorkstreamRecord,
  receipt: TaskReceipt,
  burstTurn: number,
  retryCount: number,
  pendingActions: readonly ExternalActionRecord[],
  delayMs: number
): { delayMs: number; options: WorkstreamTriggerOptions; logSummary: string } | null {
  if (retryCount >= 1 || pendingActions.length > 0) return null;
  const targetPlatforms = recoverablePlatforms(receipt);
  if (targetPlatforms.length === 0) return null;
  return {
    delayMs,
    logSummary: `部分平台受阻，自动局部重试【${targetPlatforms.join('、')}】`,
    options: {
      source: 'retry',
      autonomyLimit: ws.autonomy,
      recoveryMode: 'platform_subset',
      targetPlatforms,
      burstTurn,
      retryCount: 1,
      summary: `仅重跑受阻平台（${targetPlatforms.join('、')}），已完成平台保持不动。`,
    },
  };
}

export function pendingScopeActions(
  repo: Pick<ExternalActionRepo, 'listRecent'> | undefined,
  slug: string,
  liveTasks?: readonly Pick<TaskRecord, 'id' | 'status' | 'scopeId'>[],
  excludeTaskId?: string,
): ExternalActionRecord[] {
  const scopeId = `ws:${slug}`;
  const raw = (repo?.listRecent({ scopeId, statuses: ['reserved', 'uncertain'], limit: 100 }) ?? [])
    .filter((a) => a.scopeId === scopeId && (a.status === 'reserved' || a.status === 'uncertain'));
  return partitionPendingActions(raw, collectLiveTaskIds(liveTasks, scopeId, excludeTaskId)).unresolvedActions;
}
export function isHalfOpenTask(task: TaskRecord): boolean { return parseWorkstreamTaskMeta(task).isHalfOpen; }
export function isReconcileTask(task: TaskRecord): boolean { return parseWorkstreamTaskMeta(task).isReadOnlyReconcile; }

export function buildTriggerPayload(
  ws: WorkstreamRecord, opts: WorkstreamTriggerOptions, autonomy: WorkstreamAutonomy, summary: string
): Record<string, unknown> {
  return {
    project: ws.slug, autonomy, sandboxDir: `sandbox/workstreams/${ws.slug}`,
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
    objective: summary,
  };
}

export function resolveWaitWakeAt(
  act: { waitFor: string; wakeAtIso?: string },
  ws: WorkstreamRecord,
  fallbackMs: number
): { ok: true; wakeAt?: string; autoFilled?: boolean } | { ok: false } {
  if (act.waitFor !== 'time' && !act.wakeAtIso) return { ok: true };
  if (!act.wakeAtIso && !ws.nextWakeup) return { ok: true, wakeAt: new Date(Date.now() + fallbackMs).toISOString(), autoFilled: true };
  try { return { ok: true, wakeAt: wakeInstant(act.wakeAtIso ?? ws.nextWakeup?.wakeAtIso ?? '') }; }
  catch { return { ok: false }; }
}

export function matchesLoginWait(ws: WorkstreamMetaRow, site: string, scopeId?: string): boolean {
  if (scopeId && scopeId !== 'main' && scopeId !== `ws:${ws.slug}`) return false;
  if (!ws.waitFor) return false;
  const wf = ws.waitFor.toLowerCase();
  const s = site.toLowerCase();
  const canonSite = platformName(site).toLowerCase();
  if (wf === 'login') return true;
  if (!wf.startsWith('login')) return false;
  const target = wf.replace(/^login:?/, '').trim();
  const canonTarget = target ? platformName(target).toLowerCase() : '';
  return Boolean(target && (s.includes(target) || target.includes(s) || (canonTarget && canonSite === canonTarget)))
    || ws.keywords.some((k) => s.includes(k))
    || ws.platforms.some((p) => { const pl = p.toLowerCase(); return s.includes(pl) || pl === canonSite; });
}

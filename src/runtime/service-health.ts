import type {
  BusinessHealthRow,
  BusinessHealthStatus,
  EventInboxRecord,
  EventSubscriptionRecord,
  ExternalActionRecord,
  MonitorPlanRecord,
} from '../contracts/ports.js';
import type { WorkstreamRecord } from '../contracts/workstream-types.js';
import { platformName } from './platform-catalog.js';

function normPlat(raw?: string): string {
  const name = raw ? platformName(raw) : '';
  return name.toLowerCase();
}

export function buildBusinessHealth(
  ws: Pick<WorkstreamRecord, 'slug' | 'platforms' | 'status'>,
  plans: readonly MonitorPlanRecord[],
  subscriptions: readonly EventSubscriptionRecord[],
  pendingEvents: readonly EventInboxRecord[],
  uncertainActions: readonly ExternalActionRecord[] = [],
  nowMs = Date.now(),
): BusinessHealthRow[] {
  const ordered: string[] = [];
  const add = (raw?: string) => {
    const clean = raw ? platformName(raw) : '';
    if (clean && !ordered.some((x) => x.toLowerCase() === clean.toLowerCase())) ordered.push(clean);
  };
  for (const p of ws.platforms) add(p);
  for (const p of plans) add(p.platform);
  for (const s of subscriptions) if (s.platform) add(s.platform);

  return ordered.map((label) => {
    const key = label.toLowerCase();
    const platPlans = plans.filter((p) => normPlat(p.platform) === key);
    const platSubs = subscriptions.filter((s) => s.enabled && normPlat(s.platform) === key);
    const activePlan = platPlans.find((p) => p.status === 'active' || p.status === 'error') ?? platPlans[0];
    const platEvents = pendingEvents.filter((e) => normPlat(e.platform) === key);
    const needsCheckEvents = platEvents.filter((e) => e.status === 'needs_check');
    const platUncertain = uncertainActions.filter((a) => normPlat(a.platform) === key);
    const oldestPendingAt = platEvents.map((e) => e.discoveredAt).sort()[0];
    const backlogStaleMin = oldestPendingAt ? Math.floor((nowMs - Date.parse(oldestPendingAt)) / 60_000) : 0;
    const monitorConfigured = platPlans.some((p) => p.status === 'active' || p.status === 'error') || platSubs.length > 0;

    let status: BusinessHealthStatus = 'ok';
    let detail: string | undefined;

    if (!activePlan && platSubs.length === 0) {
      status = 'unconfigured';
      detail = '未配置巡检计划或事件订阅';
    } else if (platPlans.length > 0 && platPlans.every((p) => p.status === 'paused' || p.status === 'disabled') && platSubs.length === 0) {
      status = 'paused';
      detail = '巡检已暂停';
    } else if (activePlan && (activePlan.status === 'error' || activePlan.consecutiveFailures >= 2)) {
      status = 'error';
      detail = activePlan.lastError || `连续失败 ${activePlan.consecutiveFailures} 次`;
    } else if (activePlan && activePlan.status === 'active' && Date.parse(activePlan.nextRunAt) < nowMs - activePlan.intervalSec * 2500) {
      status = 'error';
      detail = '已错过两次以上巡检周期';
    } else if (needsCheckEvents.length > 0) {
      status = 'error';
      detail = `有 ${needsCheckEvents.length} 条事件待人工核实`;
    } else if (backlogStaleMin >= 30) {
      status = 'error';
      detail = `事件积压已超过 ${backlogStaleMin} 分钟`;
    } else if (platEvents.length > 0 || platUncertain.length > 0) {
      status = 'processing';
      detail = platUncertain.length > 0 ? `有 ${platUncertain.length} 条外发结果待核实` : `待处理事件 ${platEvents.length} 条`;
    } else if (activePlan?.lastCheckAt) {
      detail = '巡检正常';
    } else {
      detail = platSubs.length > 0 ? '订阅监听中' : '等待首次巡检';
    }

    return {
      platform: label,
      planId: activePlan?.id,
      planName: activePlan?.name,
      monitorConfigured,
      status,
      lastCheckAt: activePlan?.lastCheckAt,
      lastSuccessAt: activePlan?.lastSuccessAt,
      consecutiveFailures: activePlan?.consecutiveFailures ?? 0,
      pendingEvents: platEvents.length,
      oldestPendingAt,
      detail,
    };
  });
}

import type {
  BusinessHealthRow,
  BusinessHealthStatus,
  EventInboxRecord,
  EventSubscriptionRecord,
  ExternalActionRecord,
  MonitorPlanRecord,
} from '../../contracts/ports.js';
import type { WorkstreamPlatformHealth, WorkstreamRecord } from '../../contracts/workstream-types.js';
import { isEmailPlatform, matchesEmailAccountError, platformName } from './platform-catalog.js';

function normPlat(raw?: string): string {
  const name = raw ? platformName(raw) : '';
  return name.toLowerCase();
}

function matchesPlatform(target?: string, label?: string): boolean {
  if (!target || !label) return false;
  return normPlat(target) === normPlat(label) || (isEmailPlatform(target) && isEmailPlatform(label));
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
  const add = (raw?: string, fromPlanOrSub = false) => {
    const clean = raw ? platformName(raw) : '';
    if (!clean) return;
    if (fromPlanOrSub && isEmailPlatform(clean) && ordered.some((x) => isEmailPlatform(x))) return;
    if (!ordered.some((x) => x.toLowerCase() === clean.toLowerCase())) ordered.push(clean);
  };
  for (const p of ws.platforms) add(p, false);
  for (const p of plans) add(p.platform, true);
  for (const s of subscriptions) if (s.platform) add(s.platform, true);

  return ordered.map((label) => {
    const platPlans = plans.filter((p) => matchesPlatform(p.platform, label));
    const platSubs = subscriptions.filter((s) => s.enabled && matchesPlatform(s.platform, label));
    const activePlan = platPlans.find((p) => p.status === 'active' || p.status === 'error') ?? platPlans[0];
    const platEvents = pendingEvents.filter((e) => matchesPlatform(e.platform, label));
    const needsCheckEvents = platEvents.filter((e) => e.status === 'needs_check');
    const platUncertain = uncertainActions.filter((a) => matchesPlatform(a.platform, label));
    const oldestPendingAt = platEvents.map((e) => e.discoveredAt).sort()[0];
    const backlogStaleMin = oldestPendingAt ? Math.floor((nowMs - Date.parse(oldestPendingAt)) / 60_000) : 0;
    const monitorConfigured = platPlans.some((p) => p.status === 'active' || p.status === 'error') || platSubs.length > 0;
    const emailGeneric = label.toLowerCase() === 'email' || label === '邮箱';
    const affectsThis = !activePlan || !isEmailPlatform(activePlan.platform) || emailGeneric
      || matchesEmailAccountError(label, activePlan.lastError);

    let status: BusinessHealthStatus = 'ok';
    let detail: string | undefined;

    if (ws.status === 'paused' || ws.status === 'done' || ws.status === 'archived') {
      status = 'paused';
      detail = '工位已暂停';
    } else if (!activePlan && platSubs.length === 0) {
      status = 'unconfigured';
      detail = '未配置巡检计划或事件订阅';
    } else if (platPlans.length > 0 && platPlans.every((p) => p.status === 'paused' || p.status === 'disabled') && platSubs.length === 0) {
      status = 'paused';
      detail = '巡检已暂停';
    } else if (activePlan && affectsThis && (activePlan.status === 'error' || activePlan.consecutiveFailures >= 2 || (activePlan.consecutiveFailures >= 1 && Boolean(activePlan.lastError)))) {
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
      needsCheckCount: needsCheckEvents.length,
      unresolvedActionCount: platUncertain.length,
      oldestPendingAt,
      detail,
    };
  });
}

export function mergeBusinessHealthIntoPlatformHealth(
  platformHealth: readonly WorkstreamPlatformHealth[],
  businessHealth?: readonly BusinessHealthRow[],
): WorkstreamPlatformHealth[] {
  if (!businessHealth?.length) return [...platformHealth];
  const map = new Map<string, WorkstreamPlatformHealth>();
  const ordered: string[] = [];
  for (const item of platformHealth) {
    const k = item.platform.toLowerCase();
    map.set(k, { ...item });
    ordered.push(k);
  }
  for (const bh of businessHealth) {
    const k = bh.platform.toLowerCase();
    let cur = map.get(k);
    if (!cur && bh.status === 'unconfigured') continue;
    if (!cur) {
      cur = { platform: bh.platform, status: 'idle' };
      map.set(k, cur);
      ordered.push(k);
    }
    if (bh.status === 'error') {
      if (cur.status !== 'error') {
        map.set(k, { ...cur, status: 'error', detail: bh.detail || cur.detail, updatedAt: bh.lastCheckAt || cur.updatedAt });
      }
    } else if (bh.status === 'processing') {
      if (cur.status === 'idle' || cur.status === 'ok') {
        const nextStatus = cur.uncertainActionId || (bh.unresolvedActionCount ?? 0) > 0 ? 'warn' : 'running';
        map.set(k, { ...cur, status: nextStatus, detail: bh.detail || cur.detail, updatedAt: bh.lastCheckAt || cur.updatedAt });
      }
    } else if (bh.status === 'ok' && (bh.lastCheckAt || bh.lastSuccessAt || bh.monitorConfigured)) {
      if (cur.status === 'idle') {
        map.set(k, { ...cur, status: 'ok', detail: bh.detail || '巡检正常', updatedAt: bh.lastCheckAt || bh.lastSuccessAt || cur.updatedAt });
      }
    }
  }
  return ordered.map((k) => map.get(k)!);
}

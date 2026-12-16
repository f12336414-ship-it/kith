import { workstreamScopeId } from '../contracts/context-types.js';
import type {
  EventInboxRepo, EventSubscriptionRepo, ExternalActionRepo, MessageRepo, MonitorPlanRepo,
} from '../contracts/ports.js';
import type {
  WorkstreamActivityItem, WorkstreamDetailRecord, WorkstreamRecord,
} from '../contracts/workstream-types.js';
import { buildBusinessHealth, mergeBusinessHealthIntoPlatformHealth } from './service-health.js';
import type { WorkstreamActivityTracker } from './workstream-activity.js';
import { buildPlatformHealth, buildWorkstreamDiagnosis, extractRecoveryEvents } from './workstream-diagnostics.js';
import { historicalActivityStatus } from './workstream-mapper.js';
import { classifyWorkstreamMood } from './workstream-state-machine.js';

export interface WorkstreamViewDeps {
  actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
  monitorRepo?: MonitorPlanRepo;
  subscriptionRepo?: EventSubscriptionRepo;
  eventRepo?: EventInboxRepo;
  activity?: WorkstreamActivityTracker;
  messageRepo?: MessageRepo;
}

/** Collect unresolved external actions scoped to a single workstream. */
function pendingActionsForScope(deps: WorkstreamViewDeps, scopeId: string) {
  return (deps.actionRepo?.listRecent({ scopeId, statuses: ['reserved', 'uncertain'], limit: 100 }) ?? [])
    .filter((a) => a.scopeId === scopeId && (a.status === 'reserved' || a.status === 'uncertain'));
}

/** Enrich a projected workstream record with latest activity, platform/business health, and diagnosis. */
export function enrichWorkstreamView(deps: WorkstreamViewDeps, ws: WorkstreamRecord, chatMessageCount: number): WorkstreamRecord {
  let latest = deps.activity?.getLatest(ws.slug);
  if (!latest && ws.recentRuns.length > 0) {
    const r = ws.recentRuns[0];
    latest = {
      id: `hist-${r.id}`, slug: ws.slug, kind: r.receipt ? 'receipt' : 'task_status', taskId: r.id,
      status: historicalActivityStatus(r),
      summary: r.receipt?.summary ? r.receipt.summary.replace(/\s+/g, ' ').slice(0, 140) : r.title,
      at: r.receipt?.finishedAt || r.updatedAt,
    };
  }
  const pending = pendingActionsForScope(deps, workstreamScopeId(ws.slug));
  const readTrace = deps.activity ? (r: WorkstreamRecord['recentRuns'][number]) => deps.activity!.readTaskTrace(r) : undefined;
  const businessHealth = deps.monitorRepo && deps.subscriptionRepo && deps.eventRepo
    ? buildBusinessHealth(
        ws, deps.monitorRepo.listPlans(ws.slug), deps.subscriptionRepo.listSubscriptions(ws.slug),
        deps.eventRepo.listPendingBySlug(ws.slug), pending,
      )
    : undefined;
  const platformHealth = mergeBusinessHealthIntoPlatformHealth(buildPlatformHealth(ws, pending, readTrace), businessHealth);
  const diagnosis = buildWorkstreamDiagnosis(ws, platformHealth, pending, []);
  const mood = classifyWorkstreamMood(ws, platformHealth, businessHealth, diagnosis);
  return { ...ws, latestActivity: latest, chatMessageCount, platformHealth, businessHealth, diagnosis, mood };
}

/** Assemble the full detail view (messages, activity timeline, monitor plans, events) for one workstream. */
export function buildWorkstreamDetailView(deps: WorkstreamViewDeps, ws: WorkstreamRecord): WorkstreamDetailRecord {
  const scopeId = workstreamScopeId(ws.slug);
  const chatMessages = (deps.messageRepo?.listRecent(60, scopeId) ?? []).map((m) => ({
    id: m.id, role: m.role, content: m.content, artifactPath: m.artifactPath, createdAt: m.createdAt,
  }));
  const scopeCtx = deps.messageRepo?.getScopeContext?.(scopeId);
  const live = deps.activity?.listForSlug(ws.slug, 40) ?? [];
  const seenTasks = new Set(live.filter((a) => a.taskId && a.kind === 'receipt').map((a) => a.taskId));
  const historical: WorkstreamActivityItem[] = ws.recentRuns
    .filter((r) => !seenTasks.has(r.id))
    .map((r) => ({
      id: `hist-${r.id}`, slug: ws.slug, kind: r.receipt ? 'receipt' : 'task_status', taskId: r.id,
      status: historicalActivityStatus(r),
      summary: r.receipt?.summary ? r.receipt.summary.slice(0, 180) : `[${r.status}] ${r.title}`,
      detail: r.receipt?.artifactPath, at: r.receipt?.finishedAt || r.updatedAt,
    }));
  const readTrace = deps.activity ? (r: WorkstreamRecord['recentRuns'][number]) => deps.activity!.readTaskTrace(r) : undefined;
  const recovery = extractRecoveryEvents(ws.slug, ws.recentRuns, readTrace);
  const seenIds = new Set<string>();
  const activity = [...live, ...recovery, ...historical]
    .filter((item) => !seenIds.has(item.id) && Boolean(seenIds.add(item.id) || true))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 60);
  const pending = pendingActionsForScope(deps, scopeId);
  const diagnosis = buildWorkstreamDiagnosis(ws, ws.platformHealth ?? [], pending, recovery);
  const mood = classifyWorkstreamMood(ws, ws.platformHealth ?? [], ws.businessHealth ?? [], diagnosis);
  const monitorPlans = deps.monitorRepo?.listPlans(ws.slug);
  const subscriptions = deps.subscriptionRepo?.listSubscriptions(ws.slug);
  const pendingEvents = deps.eventRepo?.listBySlug(ws.slug, { limit: 30 });
  return {
    workstream: { ...ws, diagnosis, mood }, scopeId, chatMessages,
    scopeSummary: scopeCtx?.summaryText || undefined, scopeSummaryUpdatedAt: scopeCtx?.updatedAt,
    activity, lastMonitor: monitorPlans?.length ? (deps.activity?.getLastMonitor(ws.slug) ?? null) : null,
    monitorPlans, subscriptions, pendingEvents,
  };
}

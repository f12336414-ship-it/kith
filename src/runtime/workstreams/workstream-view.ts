import { workstreamScopeId } from '../../contracts/context-types.js';
import type {
  EventInboxRepo, EventSubscriptionRepo, ExternalActionRepo, MessageRepo, MonitorPlanRepo, TaskQueryPort,
} from '../../contracts/ports.js';
import type {
  WorkstreamActivityItem, WorkstreamDetailRecord, WorkstreamRecord,
} from '../../contracts/workstream-types.js';
import { buildBusinessHealth, mergeBusinessHealthIntoPlatformHealth } from './service-health.js';
import type { WorkstreamActivityTracker } from './workstream-activity.js';
import { buildPlatformHealth, buildWorkstreamDiagnosis, extractRecoveryEvents } from './workstream-diagnostics.js';
import { historicalActivityStatus } from './workstream-mapper.js';
import {
  classifyWorkstreamMood,
  collectLiveTaskIds,
  listScopeUnverifiedActions,
  partitionPendingActions,
  resolveWorkstreamStatusLabel,
} from './workstream-state-machine.js';
import { deriveWorkstreamRuntimeState } from './workstream-state-projection.js';

export interface WorkstreamViewDeps {
  tasks?: Pick<TaskQueryPort, 'listActiveTasks'>;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listUnverifiedByScope'>;
  monitorRepo?: MonitorPlanRepo;
  subscriptionRepo?: EventSubscriptionRepo;
  eventRepo?: EventInboxRepo;
  activity?: WorkstreamActivityTracker;
  messageRepo?: MessageRepo;
}

/** Partition scoped pending external actions into live in-flight locks vs. unresolved records. */
function partitionScopeActions(deps: WorkstreamViewDeps, ws: Pick<WorkstreamRecord, 'slug' | 'recentRuns'>) {
  const scopeId = workstreamScopeId(ws.slug);
  const raw = listScopeUnverifiedActions(deps.actionRepo, scopeId);
  const liveTaskIds = collectLiveTaskIds([...(deps.tasks?.listActiveTasks() ?? []), ...ws.recentRuns], scopeId);
  return partitionPendingActions(raw, liveTaskIds);
}

/** Enrich a projected workstream record in one single pass (health, diagnosis, mood, canonical label). */
export function enrichWorkstreamView(
  deps: WorkstreamViewDeps,
  ws: WorkstreamRecord,
  chatMessageCount: number,
  recoveryEvents: readonly WorkstreamActivityItem[] = [],
  scopedActions?: ReturnType<typeof partitionScopeActions>,
): WorkstreamRecord {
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
  const { inFlightActions, unresolvedActions } = scopedActions ?? partitionScopeActions(deps, ws);
  const readTrace = deps.activity ? (r: WorkstreamRecord['recentRuns'][number]) => deps.activity!.readTaskTrace(r) : undefined;
  const businessHealth = deps.monitorRepo && deps.subscriptionRepo && deps.eventRepo
    ? buildBusinessHealth(
        ws, deps.monitorRepo.listPlans(ws.slug), deps.subscriptionRepo.listSubscriptions(ws.slug),
        deps.eventRepo.listPendingBySlug(ws.slug), unresolvedActions,
      )
    : undefined;
  const platformHealth = mergeBusinessHealthIntoPlatformHealth(
    buildPlatformHealth(ws, unresolvedActions, readTrace, inFlightActions),
    businessHealth,
  );
  const hasRecurringMonitor = Boolean(
    ws.monitor
    || deps.monitorRepo?.listPlans(ws.slug).some((p) => p.status === 'active' || p.status === 'error')
    || deps.subscriptionRepo?.listSubscriptions(ws.slug).some((s) => s.enabled),
  );
  const runtimeState = deriveWorkstreamRuntimeState({
    status: ws.status,
    autonomy: ws.autonomy,
    rawWaitFor: ws.waitFor,
    waitReason: ws.waitReason,
    circuit: ws.circuit ?? null,
    recentRuns: ws.recentRuns,
    activeRunCount: ws.activeRunCount,
    hasRunningTask: ws.phase === 'running',
    hasScheduledWakeup: Boolean(ws.nextWakeup),
    hasRecurringMonitor,
    unverifiedActionCount: unresolvedActions.length,
  });
  const diagnosis = buildWorkstreamDiagnosis(ws, platformHealth, unresolvedActions, recoveryEvents);
  const mood = classifyWorkstreamMood(ws, platformHealth, businessHealth, diagnosis);
  const statusLabel = resolveWorkstreamStatusLabel(mood, diagnosis, platformHealth);
  return { ...ws, runtimeState, latestActivity: latest, chatMessageCount, platformHealth, businessHealth, diagnosis, mood, statusLabel };
}

/** Assemble the full detail view (messages, activity timeline, monitor plans, events) in one projection pass. */
export function buildWorkstreamDetailView(
  deps: WorkstreamViewDeps,
  ws: WorkstreamRecord,
  chatMessageCount = ws.chatMessageCount ?? 0,
): WorkstreamDetailRecord {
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
  const scoped = partitionScopeActions(deps, ws);
  const enriched = enrichWorkstreamView(deps, ws, chatMessageCount, recovery, scoped);
  const monitorPlans = deps.monitorRepo?.listPlans(ws.slug);
  const subscriptions = deps.subscriptionRepo?.listSubscriptions(ws.slug);
  const pendingEvents = deps.eventRepo?.listBySlug(ws.slug, { limit: 30 });
  return {
    workstream: enriched, scopeId, chatMessages,
    scopeSummary: scopeCtx?.summaryText || undefined, scopeSummaryUpdatedAt: scopeCtx?.updatedAt,
    activity, lastMonitor: monitorPlans?.length ? (deps.activity?.getLastMonitor(ws.slug) ?? null) : null,
    monitorPlans, subscriptions, pendingEvents, unverifiedActions: scoped.unresolvedActions,
  };
}

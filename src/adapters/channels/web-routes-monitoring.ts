import { parseMonitorLocalSchedule } from '../../contracts/monitor-calendar.js';
import type {
  EventInboxRepo,
  EventSubscriptionRepo,
  HumanEventDecision,
  MonitorPlanRecord,
  MonitorPlanRepo,
  MonitorPlanStatus,
  UpsertMonitorPlanInput,
  UpsertSubscriptionInput,
} from '../../contracts/ports.js';
import type { WorkstreamDetailRecord } from '../../contracts/workstream-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface MonitoringRoutesDeps {
  monitors: MonitorPlanRepo;
  subscriptions: EventSubscriptionRepo;
  events: EventInboxRepo;
  getDetail(slug: string): WorkstreamDetailRecord | null;
  runPlanNow(planId: string): Promise<{ plan: MonitorPlanRecord; inserted: number; deduplicated: number; error?: string }>;
  onEventRequeued?(slug: string): void;
  onPlanChanged?(slug: string): void;
}

const VALID_KINDS = new Set(['builtin_email', 'l2_script', 'scheduled_task']);
const VALID_STATUSES = new Set<MonitorPlanStatus>(['active', 'paused', 'error', 'disabled']);
const VALID_HUMAN_DECISIONS = new Set<HumanEventDecision>(['verified', 'queued', 'dismissed']);

export function createMonitoringRoutes(deps: MonitoringRoutesDeps): WebRouteModule {
  return {
    name: 'monitoring',
    async handle({ method, url, readJson, sendJson, ownerSessionKey }) {
      const p = url.pathname;
      const humanMutation = (method === 'POST' && /^\/api\/workstreams\/[^/]+\/(?:plans(?:\/[^/]+\/run)?|subscriptions|events\/[^/]+\/resolve)$/.test(p)) ||
        (method === 'PATCH' && /^\/api\/workstreams\/[^/]+\/plans\/[^/]+$/.test(p)) ||
        (method === 'DELETE' && /^\/api\/workstreams\/[^/]+\/(?:plans|subscriptions)\/[^/]+$/.test(p));
      if (humanMutation && !ownerSessionKey) throw new HttpError(403, '修改监控、订阅或人工核验事件需要已配对的用户会话。');

      const getMatch = /^\/api\/workstreams\/([^/]+)\/monitoring$/.exec(p);
      if (method === 'GET' && getMatch) {
        const slug = decodePathParam(getMatch[1]);
        const detail = deps.getDetail(slug);
        if (!detail) throw new HttpError(404, 'Workstream not found');
        sendJson(200, {
          slug,
          businessHealth: detail.workstream.businessHealth ?? [],
          plans: deps.monitors.listPlans(slug),
          subscriptions: deps.subscriptions.listSubscriptions(slug),
          events: deps.events.listBySlug(slug, { limit: 40 }),
        });
        return true;
      }

      const planListMatch = /^\/api\/workstreams\/([^/]+)\/plans$/.exec(p);
      if (method === 'POST' && planListMatch) {
        const slug = decodePathParam(planListMatch[1]);
        const body = await readJson();
        const kind = String(body.kind ?? 'l2_script');
        if (!VALID_KINDS.has(kind)) throw new HttpError(400, 'Invalid monitor plan kind');
        const status = body.status ? String(body.status) as MonitorPlanStatus : undefined;
        if (status && !VALID_STATUSES.has(status)) throw new HttpError(400, 'Invalid plan status');
        let daily: Pick<UpsertMonitorPlanInput,'scheduleLocalTime'|'scheduleTimeZone'> = {};
        if (body.scheduleLocalTime !== undefined || body.scheduleTimeZone !== undefined) {
          if (body.scheduleLocalTime === null && body.scheduleTimeZone === null) daily={scheduleLocalTime:null,scheduleTimeZone:null};
          else {
            if (kind!=='scheduled_task') throw new HttpError(400,'Daily schedule is only valid for scheduled_task');
            try { daily=parseMonitorLocalSchedule(body.scheduleLocalTime,body.scheduleTimeZone); }
            catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Invalid daily schedule'); }
          }
        }
        const input: UpsertMonitorPlanInput = { ...daily,
          id: typeof body.id === 'string' ? body.id : undefined,
          slug,
          name: String(body.name ?? '').trim(),
          platform: String(body.platform ?? 'general').trim(),
          kind: kind as UpsertMonitorPlanInput['kind'],
          target: String(body.target ?? '').trim(),
          eventType: String(body.eventType ?? 'comment.new').trim(),
          intervalSec: typeof body.intervalSec === 'number' ? body.intervalSec : undefined,
          priority: typeof body.priority === 'number' ? Math.max(0, Math.min(3, Math.round(body.priority))) as 0 | 1 | 2 | 3 : undefined,
          allowNetwork: typeof body.allowNetwork === 'boolean' ? body.allowNetwork : undefined,
          configJson: typeof body.configJson === 'string' ? body.configJson : undefined,
          status,
        };
        if (!input.name || !input.target) throw new HttpError(400, 'name and target are required');
        const plan=deps.monitors.upsertPlan(input,slug); deps.onPlanChanged?.(slug);
        sendJson(200,{plan});
        return true;
      }

      const planRunMatch = /^\/api\/workstreams\/([^/]+)\/plans\/([^/]+)\/run$/.exec(p);
      if (method === 'POST' && planRunMatch) {
        const plan = deps.monitors.getPlan(decodePathParam(planRunMatch[2]));
        if (!plan || plan.slug !== decodePathParam(planRunMatch[1])) throw new HttpError(404, 'Plan not found');
        sendJson(200, await deps.runPlanNow(plan.id));
        return true;
      }

      const planStatusMatch = /^\/api\/workstreams\/([^/]+)\/plans\/([^/]+)$/.exec(p);
      if (planStatusMatch) {
        const slug = decodePathParam(planStatusMatch[1]);
        const planId = decodePathParam(planStatusMatch[2]);
        const existing = deps.monitors.getPlan(planId);
        if (!existing || existing.slug !== slug) throw new HttpError(404, 'Plan not found');
        if (method === 'PATCH') {
          const body = await readJson();
          const status = String(body.status ?? '') as MonitorPlanStatus;
          if (!VALID_STATUSES.has(status)) throw new HttpError(400, 'Invalid plan status');
          const plan=deps.monitors.setPlanStatus(planId,status,status==='active'&&existing.kind!=='scheduled_task'?new Date().toISOString():undefined);
          deps.onPlanChanged?.(slug); sendJson(200,{plan});
          return true;
        }
        if (method === 'DELETE') {
          const deleted=deps.monitors.deletePlan(planId); if(deleted) deps.onPlanChanged?.(slug);
          sendJson(200,{deleted});
          return true;
        }
      }

      const subMatch = /^\/api\/workstreams\/([^/]+)\/subscriptions$/.exec(p);
      if (method === 'POST' && subMatch) {
        const slug = decodePathParam(subMatch[1]);
        const body = await readJson();
        const input: UpsertSubscriptionInput = {
          id: typeof body.id === 'string' ? body.id : undefined,
          source: String(body.source ?? 'email').trim(),
          eventType: String(body.eventType ?? '').trim(),
          platform: typeof body.platform === 'string' ? body.platform.trim() || undefined : undefined,
          matchPattern: typeof body.matchPattern === 'string' ? body.matchPattern.trim() || undefined : undefined,
          targetSlug: slug,
          priority: typeof body.priority === 'number' ? Math.max(0, Math.min(3, Math.round(body.priority))) as 0 | 1 | 2 | 3 : 1,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
        };
        if (!input.eventType) throw new HttpError(400, 'eventType is required');
        sendJson(200, { subscription: deps.subscriptions.upsertSubscription(input, slug) });
        return true;
      }

      if (method === 'GET' && p === '/api/monitoring/audit') {
        const slug = url.searchParams.get('slug')?.trim() || undefined;
        sendJson(200, { items: deps.events.auditEvents?.(slug) ?? [] });
        return true;
      }

      const eventResolveMatch = /^\/api\/workstreams\/([^/]+)\/events\/([^/]+)\/resolve$/.exec(p);
      if (method === 'POST' && eventResolveMatch) {
        const slug = decodePathParam(eventResolveMatch[1]);
        const eventId = decodePathParam(eventResolveMatch[2]);
        const body = await readJson();
        const decision = String(body.decision ?? '').trim() as HumanEventDecision;
        if (!VALID_HUMAN_DECISIONS.has(decision)) throw new HttpError(400, 'Invalid decision (expected verified|queued|dismissed)');
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 240) : undefined;
        const resolved = deps.events.resolveHumanCheck?.(slug, eventId, decision, note);
        if (!resolved) throw new HttpError(404, 'Pending needs_check event not found');
        if (decision === 'queued') deps.onEventRequeued?.(slug);
        sendJson(200, { event: resolved });
        return true;
      }

      const subDelMatch = /^\/api\/workstreams\/([^/]+)\/subscriptions\/([^/]+)$/.exec(p);
      if (method === 'DELETE' && subDelMatch) {
        const slug = decodePathParam(subDelMatch[1]);
        const id = decodePathParam(subDelMatch[2]);
        const owned = deps.subscriptions.listSubscriptions(slug).some(sub => sub.id === id);
        sendJson(200, { deleted: owned && deps.subscriptions.deleteSubscription(id, slug) });
        return true;
      }

      return false;
    },
  };
}

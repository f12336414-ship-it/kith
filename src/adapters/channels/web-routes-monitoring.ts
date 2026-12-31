import { parseMonitorLocalSchedule } from '../../contracts/monitor-calendar.js';
import type {
  EventInboxRepo, EventSubscriptionRepo, ExternalActionFinishInput, ExternalActionRecord, ExternalActionRepo,
  HumanEventDecision, MonitorPlanRecord, MonitorPlanRepo, MonitorPlanStatus, TaskRepo,
  UpsertMonitorPlanInput, UpsertSubscriptionInput,
} from '../../contracts/ports.js';
import type { WorkstreamDetailRecord } from '../../contracts/workstream-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface ConfirmVerificationInput {
  taskId?: string; operationKey?: string; actionId?: string;
  outcome: 'confirmed' | 'failed_safe';
  actor?: string; note?: string; externalUrl?: string; externalId?: string;
}

export interface ConfirmVerificationResult {
  ok: boolean; reason?: string; settled?: boolean; taskSettled?: boolean; workstreamSettled?: boolean;
  remainingHumanChecks?: number; remainingPendingActions?: number; verification?: unknown;
}

export interface MonitoringRoutesDeps {
  monitors: MonitorPlanRepo;
  subscriptions: EventSubscriptionRepo;
  events: EventInboxRepo;
  actions?: Pick<ExternalActionRepo, 'getById' | 'finish'>;
  tasks?: Pick<TaskRepo, 'getById'>;
  getDetail(slug: string): WorkstreamDetailRecord | null;
  runPlanNow(planId: string): Promise<{ plan: MonitorPlanRecord; inserted: number; deduplicated: number; error?: string }>;
  confirmVerification?(slug: string, input: ConfirmVerificationInput): ConfirmVerificationResult;
  reconcileMainAction?(input: ExternalActionFinishInput, owner: { taskId: string; scopeId: string }): { updated: boolean; action: ExternalActionRecord | null };
  onEventRequeued?(slug: string): void;
  onPlanChanged?(slug: string): void;
}

const VALID_KINDS = new Set(['builtin_email', 'l2_script', 'scheduled_task']);
const VALID_STATUSES = new Set<MonitorPlanStatus>(['active', 'paused', 'error', 'disabled']);
const VALID_HUMAN_DECISIONS = new Set<HumanEventDecision>(['verified', 'queued', 'dismissed']);
const VERIFY_ERR_MESSAGES: Record<string, string> = {
  action_scope_mismatch: '外发记录不属于当前工位作用域。',
  task_scope_mismatch: '任务不属于当前工位作用域。',
  action_task_mismatch: '外发记录与指定任务归属不一致，请刷新后核对对应任务再确认。',
  action_not_reconcilable: '该外发记录当前不可核验或已完成可信核验，请刷新查看。',
  task_not_awaiting_human_check: '该任务当前不处于待人工核验状态。',
};

function parseOptionalHttpUrl(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new HttpError(400, 'externalUrl 必须是有效的 http(s) 链接。');
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) throw new Error('invalid');
    return trimmed;
  } catch { throw new HttpError(400, 'externalUrl 必须是有效的 http(s) 链接。'); }
}

function parseOptionalString(raw: unknown, field: string, maxLen = 200): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new HttpError(400, `${field} 必须是字符串。`);
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) throw new HttpError(400, `${field} 长度不能超过 ${maxLen}。`);
  return trimmed;
}

function parseVerificationPayload(body: Record<string, unknown>) {
  if (body.outcome !== 'confirmed' && body.outcome !== 'failed_safe') {
    throw new HttpError(400, 'outcome 必须为 confirmed 或 failed_safe。');
  }
  if (typeof body.note !== 'string' || !body.note.trim() || body.note.length > 500) {
    throw new HttpError(400, '请填写非空核验依据 note（不超过 500 字）。');
  }
  return {
    outcome: body.outcome as 'confirmed' | 'failed_safe', note: body.note.trim(),
    actionId: parseOptionalString(body.actionId, 'actionId'),
    taskId: parseOptionalString(body.taskId, 'taskId'),
    operationKey: parseOptionalString(body.operationKey, 'operationKey'),
    externalUrl: parseOptionalHttpUrl(body.externalUrl),
    externalId: parseOptionalString(body.externalId, 'externalId'),
  };
}

function assertConfirmResultOk(res: ConfirmVerificationResult): void {
  if (res.ok) return;
  if (res.reason === 'not_found') throw new HttpError(404, '未找到对应工位。');
  if (res.reason === 'mail_owner_review_required') {
    throw new HttpError(409, '受控邮件外发记录请前往「设置 → 目标与授权（邮件委托）」页面人工核验。');
  }
  throw new HttpError(409, VERIFY_ERR_MESSAGES[res.reason ?? ''] ?? `人工核验失败：${res.reason ?? 'unknown'}`);
}

export function createMonitoringRoutes(deps: MonitoringRoutesDeps): WebRouteModule {
  return {
    name: 'monitoring',
    async handle({ method, url, readJson, sendJson, ownerSessionKey }) {
      const p = url.pathname;
      const humanMutation = (method === 'POST' && (
        /^\/api\/workstreams\/[^/]+\/(?:plans(?:\/[^/]+\/run)?|subscriptions|events\/[^/]+\/resolve|verifications\/confirm)$/.test(p)
        || /^\/api\/actions\/[^/]+\/reconcile$/.test(p)
      )) ||
        (method === 'PATCH' && /^\/api\/workstreams\/[^/]+\/plans\/[^/]+$/.test(p)) ||
        (method === 'DELETE' && /^\/api\/workstreams\/[^/]+\/(?:plans|subscriptions)\/[^/]+$/.test(p));
      if (humanMutation && !ownerSessionKey) throw new HttpError(403, '修改监控、订阅或人工核验操作需要已配对的用户会话。');

      const getMatch = /^\/api\/workstreams\/([^/]+)\/monitoring$/.exec(p);
      if (method === 'GET' && getMatch) {
        const slug = decodePathParam(getMatch[1]);
        const detail = deps.getDetail(slug);
        if (!detail) throw new HttpError(404, 'Workstream not found');
        sendJson(200, {
          slug,
          businessHealth: detail.workstream.businessHealth ?? [],
          unverifiedActions: detail.unverifiedActions ?? [],
          plans: deps.monitors.listPlans(slug),
          subscriptions: deps.subscriptions.listSubscriptions(slug),
          events: deps.events.listBySlug(slug, { limit: 40 }),
        });
        return true;
      }

      const verifyMatch = /^\/api\/workstreams\/([^/]+)\/verifications\/confirm$/.exec(p);
      if (method === 'POST' && verifyMatch) {
        if (!deps.confirmVerification) throw new HttpError(503, '工位人工核验服务未启用。');
        const slug = decodePathParam(verifyMatch[1]);
        const payload = parseVerificationPayload(await readJson(8192));
        const res = deps.confirmVerification(slug, { ...payload, actor: 'user' });
        assertConfirmResultOk(res);
        sendJson(200, {
          ok: true, settled: Boolean(res.settled), taskSettled: Boolean(res.taskSettled ?? res.settled),
          workstreamSettled: Boolean(res.workstreamSettled), remainingHumanChecks: res.remainingHumanChecks ?? 0,
          remainingPendingActions: res.remainingPendingActions ?? 0, verification: res.verification,
        });
        return true;
      }

      const actionReconcileMatch = /^\/api\/actions\/([^/]+)\/reconcile$/.exec(p);
      if (method === 'POST' && actionReconcileMatch) {
        if (!deps.actions) throw new HttpError(503, '外发台账核验服务未启用。');
        const actionId = decodePathParam(actionReconcileMatch[1]);
        const payload = parseVerificationPayload(await readJson(8192));
        const act = deps.actions.getById(actionId);
        if (!act) throw new HttpError(404, '未找到对应外发记录。');
        if (act.platform === 'email' && act.actionType === 'send') {
          throw new HttpError(409, '受控邮件外发记录请前往「设置 → 目标与授权（邮件委托）」页面人工核验。');
        }
        if (act.scopeId.startsWith('ws:')) {
          if (!deps.confirmVerification) throw new HttpError(503, '工位人工核验服务未启用。');
          const res = deps.confirmVerification(act.scopeId.slice(3), {
            actionId: act.id, taskId: act.taskId, outcome: payload.outcome, note: payload.note,
            externalUrl: payload.externalUrl, externalId: payload.externalId, actor: 'user',
          });
          assertConfirmResultOk(res);
          sendJson(200, {
            ok: true, settled: Boolean(res.settled), taskSettled: Boolean(res.taskSettled ?? res.settled),
            workstreamSettled: Boolean(res.workstreamSettled), remainingHumanChecks: res.remainingHumanChecks ?? 0,
            remainingPendingActions: res.remainingPendingActions ?? 0, verification: res.verification,
            action: deps.actions.getById(act.id),
          });
          return true;
        }
        const owner = { taskId: act.taskId || 'manual_verify', scopeId: act.scopeId };
        const finishInput = { actionId: act.id, status: payload.outcome, note: payload.note, externalUrl: payload.externalUrl, externalId: payload.externalId };
        const reconciled = deps.reconcileMainAction
          ? deps.reconcileMainAction(finishInput, owner)
          : (() => { const action = deps.actions!.finish(finishInput, owner, 'uncertain', 'user_reconcile'); return { updated: Boolean(action), action }; })();
        if (!reconciled.updated || !reconciled.action) throw new HttpError(409, '该外发记录当前不可核验或已完成可信核验，请刷新查看。');
        sendJson(200, { ok: true, action: reconciled.action });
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

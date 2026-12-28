// Human-only management plane. Nothing in this module is registered as an agent tool.
import type { LocalExecutionConstraintRepo } from '../../contracts/memory-constraints.js';
import type { ExternalActionRepo } from '../../contracts/external-action-types.js';
import { randomUUID } from 'node:crypto';
import {
  mailAddress, normalizeMailMandateSpec, type MailMandateManagement, type MailMandateSpec,
} from '../../contracts/mail-mandates.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface MailMandateManagementDeps {
  store: MailMandateManagement;
  localConstraints: Pick<LocalExecutionConstraintRepo, 'upsert' | 'listActive'>;
  clearPermissionGrants?: () => void;
  actions: Pick<ExternalActionRepo, 'getById' | 'listRecent' | 'finish'>;
  senderIdentity(selector: string): { id: string; email: string };
  scopeAvailable(scopeId: string): boolean;
  now?: () => number;
}

const BASE = '/api/mail-mandates';
const DRAFT_TTL = 5 * 60_000;
const DRAFT_KEYS = new Set([
  'scopeId', 'accountId', 'recipients', 'expiresAt', 'dailyLimit', 'timeZone', 'weekdays',
  'startMinute', 'endMinute', 'softCriteria',
]);
function exactKeys(body: Record<string, unknown>, keys: Set<string>) {
  if (Object.keys(body).some(k => !keys.has(k))) throw new HttpError(400, '未知的字段；请重新生成授权预览。');
}

export function createMailMandateRoutes(d: MailMandateManagementDeps): WebRouteModule {
  const now = d.now ?? Date.now;
  // One pending snapshot per paired browser. Neither a refresh nor an API call can widen it.
  const previews = new Map<string, { token: string; spec: MailMandateSpec; deadline: number }>();
  function resolveSender(id: unknown) {
    if (typeof id !== 'string' || !id.trim()) throw new HttpError(400, '请选择已绑定的发件账号。');
    try {
      const account = d.senderIdentity(id);
      if (account.id === id) return mailAddress(account.email);
    } catch { /* Do not default to a different sender. */ }
    throw new HttpError(409, '发件账号不存在或已变更，请重新预览。');
  }
  return {
    name: 'mail-mandates',
    async handle(ctx) {
      const { method, url, readJson, sendJson, ownerSessionKey: owner } = ctx;
      const p = url.pathname;
      if (p !== BASE && !p.startsWith(BASE + '/')) return false;
      if (!ctx.authenticated || !owner) throw new HttpError(403, '仅已配对的本机浏览器可管理邮件委托。');
      ctx.res.setHeader('Cache-Control', 'no-store');
      if (p === BASE && method === 'GET') {
        const unresolved = d.actions.listRecent({ platform: 'email', status: 'uncertain', limit: 100 })
          .filter(row => row.actionType === 'send' && row.taskId)
          .map(({ id, taskId, scopeId, account, targetHint, title, updatedAt }) => ({ id, taskId, scopeId, account, targetHint, title, updatedAt }));
        const restrictions = d.localConstraints.listActive().filter(row => row.actionKey === 'mail');
        // Owner-only, bounded execution receipts. Do not expose content hashes, subjects,
        // recipients, provider identifiers, notes, credentials or transport details.
        const receipts = d.actions.listRecent({ platform: 'email', limit: 100 })
          .filter(row => row.actionType === 'send' && row.taskId)
          .map(({ id, taskId, scopeId, account, status, dispatchPhase, evidenceSource, updatedAt }) =>
            ({ id, taskId, scopeId, account, status, dispatchPhase, evidenceSource, updatedAt }));
        sendJson(200, { mandates: d.store.list(), unresolved, restrictions, receipts });
        return true;
      }
      if (p === BASE + '/restrictions' && method === 'POST') {
        const body = await readJson(2048);
        exactKeys(body, new Set(['scopeId', 'accountId', 'effect']));
        if (typeof body.scopeId !== 'string' || (body.scopeId !== 'global' && !d.scopeAvailable(body.scopeId))
          || (body.effect !== 'forbid' && body.effect !== 'ask')) throw new HttpError(400, '请选择有效的邮件限制范围与方式。');
        const scopeKey = body.scopeId;
        const account = body.accountId === undefined ? undefined : resolveSender(body.accountId).toLowerCase();
        const effect = body.effect;
        const previous = d.localConstraints.listActive().find(r => r.actionKey === 'mail' && r.scopeKey === scopeKey
          && r.mailTarget && r.mailTarget.account === account && r.effect === effect);
        const restriction = previous ?? d.localConstraints.upsert({
          scopeKey, actionKey: 'mail', mailTarget: account ? { account } : {}, effect,
          sourceText: '邮件执行限制：' + scopeKey + (account ? ' / 发件账号 ' + account : '') + (effect === 'forbid' ? ' / 禁止发送' : ' / 逐封确认'),
          sourceMessageId: 'owner-web:mail-restrict:' + randomUUID(),
        });
        d.clearPermissionGrants?.();
        sendJson(201, { restriction });
        return true;
      }
      if (p === BASE + '/preview' && method === 'POST') {
        const body = await readJson(16_384);
        exactKeys(body, DRAFT_KEYS);
        const sender = resolveSender(body.accountId);
        let spec: MailMandateSpec;
        try { spec = normalizeMailMandateSpec({ ...body, sender }, new Date(now())); }
        catch (error) { throw new HttpError(400, error instanceof Error ? error.message : '委托条件无效。'); }
        if (!d.scopeAvailable(spec.scopeId)) throw new HttpError(400, '请选择有效的工作范围。');
        const t = now();
        for (const [key, preview] of previews) if (preview.deadline <= t) previews.delete(key);
        const snapshot = { token: randomUUID(), spec, deadline: Math.min(t + DRAFT_TTL, Date.parse(spec.expiresAt)) };
        previews.set(owner, snapshot);
        sendJson(200, { previewId: snapshot.token, validUntil: new Date(snapshot.deadline).toISOString(), spec });
        return true;
      }
      if (p === BASE + '/issue' && method === 'POST') {
        const body = await readJson(1024);
        exactKeys(body, new Set(['previewId']));
        const snapshot = previews.get(owner);
        if (!snapshot || snapshot.token !== body.previewId || snapshot.deadline <= now()) {
          throw new HttpError(409, '预览已失效或不属于当前会话，请重新核对。');
        }
        previews.delete(owner);
        if (resolveSender(snapshot.spec.accountId) !== snapshot.spec.sender
            || !d.scopeAvailable(snapshot.spec.scopeId)) throw new HttpError(409, '发件账号或委托范围已变更，请重新预览。');
        try {
          const mandate = d.store.issue(snapshot.spec, 'owner-web:issue:' + snapshot.token);
          sendJson(201, { mandate });
        } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : '无法签发委托。'); }
        return true;
      }
      const reconcile = /^\/api\/mail-mandates\/unresolved\/([^/]+)\/resolve$/.exec(p);
      if (reconcile && method === 'POST') {
        const b = await readJson(4096);
        exactKeys(b, new Set(['status', 'evidence']));
        if ((b.status !== 'confirmed' && b.status !== 'failed_safe')
            || typeof b.evidence !== 'string' || !b.evidence.trim() || b.evidence.length > 500) {
          throw new HttpError(400, '请检查发件记录或收件方回执后，选择核验结果并填写依据。');
        }
        const row = d.actions.getById(decodePathParam(reconcile[1]));
        if (!row?.taskId || row.platform !== 'email' || row.actionType !== 'send' || row.status !== 'uncertain') {
          throw new HttpError(409, '仅可核验处于待查状态的受控邮件。');
        }
        const finished = d.actions.finish({ actionId: row.id, status: b.status, note: b.evidence.trim() },
          { taskId: row.taskId, scopeId: row.scopeId }, 'uncertain', 'user_reconcile');
        if (!finished) throw new HttpError(409, '邮件状态已变更，请刷新后再查看。');
        sendJson(200, { status: finished.status });
        return true;
      }
      const match = /^\/api\/mail-mandates\/([^/]+)\/revoke$/.exec(p);
      if (match && method === 'POST') {
        const body = await readJson(1024);
        exactKeys(body, new Set(['expectedVersion']));
        if (typeof body.expectedVersion !== 'number' || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion <= 0) {
          throw new HttpError(400, '必须指定当前委托版本。');
        }
        try {
          const mandate = d.store.revoke(decodePathParam(match[1]), body.expectedVersion, 'owner-web:revoke:' + randomUUID());
          sendJson(200, { mandate });
        } catch (e) { throw new HttpError(409, e instanceof Error ? e.message : '委托已变更，请刷新。'); }
        return true;
      }
      throw new HttpError(404, '未找到邮件委托操作。');
    },
  };
}

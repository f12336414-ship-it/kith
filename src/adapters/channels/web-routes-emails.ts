import { EMAIL_PROVIDER_PRESETS } from '../../contracts/email-presets.js';
import type { EmailAccountConfig, EmailPort, EmailAccountsPort } from '../../contracts/email-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface EmailRoutesDeps {
  bindings: EmailAccountsPort;
  email: EmailPort;
}

export function createEmailRoutes(deps: EmailRoutesDeps): WebRouteModule {
  const { bindings } = deps;
  return {
    name: 'emails',
    async handle({ method, url, readJson, sendJson, ownerSessionKey }) {
      const p = url.pathname;
      // Do not let a program token redirect a user's already-authorized sender or credentials.
      if ((p === '/api/emails' || p.startsWith('/api/emails/')) && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) && !ownerSessionKey) {
        throw new HttpError(403, '变更或测试邮箱绑定需要已配对的本机浏览器。');
      }

      if (method === 'GET' && p === '/api/emails') {
        sendJson(200, {
          accounts: bindings.views(),
          presets: EMAIL_PROVIDER_PRESETS,
        });
        return true;
      }

      if (method === 'POST' && p === '/api/emails') {
        const body = await readJson();
        const rawAcct = body.account && typeof body.account === 'object' && !Array.isArray(body.account)
          ? (body.account as Record<string, unknown>)
          : body;
        const pw = typeof body.password === 'string' ? body.password.trim() : '';
        const saved = bindings.save(rawAcct, pw);
        if ('error' in saved) throw new HttpError(saved.status, saved.error);
        const accounts = bindings.views();
        sendJson(200, { ok: true, account: accounts.find(a => a.id === saved.id), accounts });
        return true;
      }

      if (method === 'POST' && /^\/api\/emails\/[^/]+\/default$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        if (!bindings.setDefault(id)) sendJson(404, { error: 'Email account not found.' });
        else sendJson(200, { ok: true, accounts: bindings.views() });
        return true;
      }

      if (method === 'DELETE' && /^\/api\/emails\/[^/]+$/.test(p)) {
        if (!bindings.remove(decodePathParam(p.split('/')[3]))) sendJson(404, { error: 'Email account not found.' });
        else sendJson(200, { ok: true, deleted: true, accounts: bindings.views() });
        return true;
      }

      if (method === 'POST' && p === '/api/emails/test') {
        const body = await readJson();
        const accountId = typeof body.accountId === 'string' && body.accountId.trim() ? body.accountId.trim() : undefined;
        const account = body.account && typeof body.account === 'object' && !Array.isArray(body.account)
          ? (body.account as Partial<EmailAccountConfig>)
          : undefined;
        const password = typeof body.password === 'string' ? body.password : undefined;
        const key = accountId && bindings.views().find(a => a.id === accountId)?.secretKey;
        const result = await deps.email.testAccount({ accountId, account, password });
        if (result.ok && accountId && key) bindings.markVerified(accountId, key);
        sendJson(200, { result, accounts: bindings.views() });
        return true;
      }

      return false;
    },
  };
}

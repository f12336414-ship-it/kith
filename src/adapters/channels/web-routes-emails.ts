import {
  EMAIL_PROVIDER_PRESETS,
  detectEmailProviderByAddress,
  getEmailProviderPreset,
  isEmailProviderId,
  isValidEmailAddress,
  normalizeMailPort,
  sanitizeMailHost,
} from '../../contracts/email-presets.js';
import { MAX_EMAIL_ACCOUNTS, type EmailAccountConfig, type EmailPort, type EmailProviderId } from '../../contracts/email-types.js';
import type { SecretsPort, SettingsPort } from '../../contracts/ports.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export type EmailUiAccountView = EmailAccountConfig & {
  hasPassword: boolean;
  maskedPassword?: string;
};

export interface EmailRoutesDeps {
  settings: SettingsPort;
  secrets: SecretsPort;
  email: EmailPort;
}

function enrichEmailAccounts(settings: SettingsPort, secrets: SecretsPort): EmailUiAccountView[] {
  const accounts = settings.get().emails ?? [];
  const masked = secrets.listMasked(accounts.map((a) => a.secretKey));
  const map = new Map(masked.map((m) => [m.key, m]));
  return accounts.map((acc) => {
    const info = map.get(acc.secretKey);
    return {
      ...acc,
      hasPassword: Boolean(info?.configured),
      ...(info?.masked ? { maskedPassword: info.masked } : {}),
    };
  });
}

function normalizeDraftAccount(
  raw: Record<string, unknown>,
  existing?: EmailAccountConfig
): EmailAccountConfig {
  const rawEmail = raw.email ?? existing?.email;
  if (!isValidEmailAddress(rawEmail)) {
    throw new HttpError(400, '请输入有效的邮箱地址');
  }
  const email = rawEmail.trim().toLowerCase();
  const detected = detectEmailProviderByAddress(email);
  const provider: EmailProviderId = isEmailProviderId(raw.provider)
    ? raw.provider
    : (existing?.provider ?? detected?.id ?? 'custom');
  const preset = getEmailProviderPreset(provider) ?? detected;

  const imapHost = sanitizeMailHost(raw.imapHost ?? existing?.imapHost) || preset?.imapHost || '';
  const smtpHost = sanitizeMailHost(raw.smtpHost ?? existing?.smtpHost) || preset?.smtpHost || '';
  if (!imapHost || !smtpHost) {
    throw new HttpError(400, '请填写有效的 IMAP 与 SMTP 服务器主机名');
  }

  return {
    id: existing?.id || (typeof raw.id === 'string' ? raw.id.trim() : ''),
    label: (typeof raw.label === 'string' ? raw.label.trim() : '') || existing?.label || email,
    email,
    username: typeof raw.username === 'string' ? raw.username.trim() : existing?.username,
    provider,
    imapHost,
    imapPort: normalizeMailPort(raw.imapPort ?? existing?.imapPort, preset?.imapPort ?? 993),
    imapSecure: raw.imapSecure !== undefined ? Boolean(raw.imapSecure) : (existing?.imapSecure ?? preset?.imapSecure ?? true),
    smtpHost,
    smtpPort: normalizeMailPort(raw.smtpPort ?? existing?.smtpPort, preset?.smtpPort ?? 465),
    smtpSecure: raw.smtpSecure !== undefined ? Boolean(raw.smtpSecure) : (existing?.smtpSecure ?? preset?.smtpSecure ?? true),
    secretKey: existing?.secretKey || (typeof raw.secretKey === 'string' ? raw.secretKey.trim() : ''),
    isDefault: raw.isDefault !== undefined ? Boolean(raw.isDefault) : Boolean(existing?.isDefault),
    useProxy: raw.useProxy !== undefined ? Boolean(raw.useProxy) : existing?.useProxy,
    lastVerifiedAt: existing?.lastVerifiedAt,
    note: raw.note !== undefined ? (typeof raw.note === 'string' ? raw.note.trim() : undefined) : existing?.note,
  };
}

export function createEmailRoutes(deps: EmailRoutesDeps): WebRouteModule {
  return {
    name: 'emails',
    async handle({ method, url, readJson, sendJson }) {
      const p = url.pathname;

      if (method === 'GET' && p === '/api/emails') {
        sendJson(200, {
          accounts: enrichEmailAccounts(deps.settings, deps.secrets),
          presets: EMAIL_PROVIDER_PRESETS,
        });
        return true;
      }

      if (method === 'POST' && p === '/api/emails') {
        const body = await readJson();
        const rawAcct = body.account && typeof body.account === 'object' && !Array.isArray(body.account)
          ? (body.account as Record<string, unknown>)
          : body;
        const current = deps.settings.get().emails ?? [];
        const reqId = typeof rawAcct.id === 'string' ? rawAcct.id.trim() : '';
        const existingIdx = reqId ? current.findIndex((a) => a.id === reqId) : -1;
        if (existingIdx < 0 && current.length >= MAX_EMAIL_ACCOUNTS) {
          throw new HttpError(409, `最多可绑定 ${MAX_EMAIL_ACCOUNTS} 个邮箱。`);
        }
        const draft = normalizeDraftAccount(rawAcct, existingIdx >= 0 ? current[existingIdx] : undefined);
        const nextList = current.map((a, idx) => idx === existingIdx ? draft : draft.isDefault ? { ...a, isDefault: false } : a);
        if (existingIdx < 0) nextList.push(draft);

        const updated = deps.settings.update({ emails: nextList });
        const existingIds = new Set(current.map((a) => a.id));
        const saved = (updated.emails ?? []).find((a) => a.email === draft.email && (
          existingIdx >= 0 ? a.id === draft.id : !existingIds.has(a.id)
        ));
        if (!saved) throw new HttpError(500, '未能保存目标邮箱。');

        const pw = typeof body.password === 'string' ? body.password.trim() : '';
        if (pw) deps.secrets.set(saved.secretKey, pw);

        const accounts = enrichEmailAccounts(deps.settings, deps.secrets);
        const savedView = accounts.find((a) => a.id === saved.id);
        sendJson(200, { ok: true, account: savedView, accounts });
        return true;
      }

      if (method === 'POST' && /^\/api\/emails\/[^/]+\/default$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        const current = deps.settings.get().emails ?? [];
        if (!current.some((a) => a.id === id)) {
          sendJson(404, { error: 'Email account not found.' });
          return true;
        }
        deps.settings.update({
          emails: current.map((a) => ({ ...a, isDefault: a.id === id })),
        });
        sendJson(200, { ok: true, accounts: enrichEmailAccounts(deps.settings, deps.secrets) });
        return true;
      }

      if (method === 'DELETE' && /^\/api\/emails\/[^/]+$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        const current = deps.settings.get().emails ?? [];
        const target = current.find((a) => a.id === id);
        if (!target) {
          sendJson(404, { error: 'Email account not found.' });
          return true;
        }
        const remaining = current.filter((a) => a.id !== id);
        const updated = deps.settings.update({ emails: remaining });
        const stillUsed = (updated.emails ?? []).some((a) => a.secretKey === target.secretKey);
        if (!stillUsed && target.secretKey) {
          deps.secrets.remove(target.secretKey);
        }
        sendJson(200, { ok: true, deleted: true, accounts: enrichEmailAccounts(deps.settings, deps.secrets) });
        return true;
      }

      if (method === 'POST' && p === '/api/emails/test') {
        const body = await readJson();
        const accountId = typeof body.accountId === 'string' && body.accountId.trim() ? body.accountId.trim() : undefined;
        const account = body.account && typeof body.account === 'object' && !Array.isArray(body.account)
          ? (body.account as Partial<EmailAccountConfig>)
          : undefined;
        const password = typeof body.password === 'string' ? body.password : undefined;
        const result = await deps.email.testAccount({ accountId, account, password });

        if (result.ok && accountId) {
          const current = deps.settings.get().emails ?? [];
          if (current.some((a) => a.id === accountId)) {
            const now = new Date().toISOString();
            deps.settings.update({
              emails: current.map((a) => (a.id === accountId ? { ...a, lastVerifiedAt: now } : a)),
            });
          }
        }
        sendJson(200, { result, accounts: enrichEmailAccounts(deps.settings, deps.secrets) });
        return true;
      }

      return false;
    },
  };
}

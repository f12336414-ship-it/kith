import { randomUUID } from 'node:crypto';
import { MAX_EMAIL_ACCOUNTS, type EmailAccountConfig, type EmailAccountsPort } from '../../contracts/email-types.js';
import type { SecretsPort, SettingsPort } from '../../contracts/ports.js';
import { sanitizeEmails } from './email-settings.js';

const LOGIN_FIELDS = ['email', 'username', 'imapHost', 'imapPort', 'imapSecure', 'smtpHost', 'smtpPort', 'smtpSecure', 'useProxy'] as const;
const OWNED_KEY = /^EMAIL_KITH_[A-F0-9]{32}_PASSWORD$/;

export class EmailAccounts implements EmailAccountsPort {
  constructor(private readonly settings: SettingsPort, private readonly secrets: SecretsPort, private readonly options:{cleanupOrphans?:boolean;reserveIdentity?:(a:EmailAccountConfig)=>boolean;retireIdentity?:(id:string)=>boolean}={}) {
    // Goal cutover preserves historical credentials; cleanup requires a separately reviewed migration.
    if(this.options.cleanupOrphans===false)return;
    // After a crash the atomically published account list determines which versions are live.
    const active = new Set(this.list().map(a => a.secretKey));
    for (const { key } of secrets.listMasked([])) {
      if (OWNED_KEY.test(key) && !active.has(key)) secrets.remove(key);
    }
  }

  private list(): EmailAccountConfig[] {
    return this.settings.get().emails ?? [];
  }

  views() {
    const accounts = this.list();
    const masked = new Map(this.secrets.listMasked(accounts.map(a => a.secretKey)).map(m => [m.key, m]));
    return accounts.map(acc => {
      const info = masked.get(acc.secretKey);
      return { ...acc, hasPassword: Boolean(info?.configured), ...(info?.masked ? { maskedPassword: info.masked } : {}) };
    });
  }

  save(raw: Record<string, unknown>, password?: string): ReturnType<EmailAccountsPort['save']> {
    const current = this.list();
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const index = current.findIndex(a => a.id === id);
    const previous = current[index];
    if (!previous && current.length >= MAX_EMAIL_ACCOUNTS) {
      return { status: 409, error: `最多可绑定 ${MAX_EMAIL_ACCOUNTS} 个邮箱。` };
    }
    const secretKey = !password && previous ? previous.secretKey
      : `EMAIL_KITH_${randomUUID().replaceAll('-', '').toUpperCase()}_PASSWORD`;
    const draft = { ...previous, ...raw, id, secretKey, lastVerifiedAt: previous?.lastVerifiedAt } as EmailAccountConfig;
    const next = current.map((a, i) => i === index ? draft : draft.isDefault ? { ...a, isDefault: false } : a);
    if (!previous) next.push(draft);
    const normalized = sanitizeEmails(next);
    if (normalized.length !== next.length) return { status: 400, error: '请输入有效的邮箱地址及 IMAP、SMTP 服务器信息。' };
    const saved = normalized[index < 0 ? normalized.length - 1 : index];
    const targetChanged = previous && LOGIN_FIELDS.some(field => previous[field] !== saved[field]);
    if(this.options.reserveIdentity&&!this.options.reserveIdentity(saved))return {status:409,error:'该邮箱绑定 ID 的身份已经固定或退休，请使用新 ID 添加新身份。'};
    if (targetChanged && !password && this.secrets.get(previous.secretKey)) {
      return { status: 400, error: '变更邮箱账号或收发服务器时，请重新提供邮箱密码或授权码。' };
    }
    if (password || targetChanged) delete saved.lastVerifiedAt;
    this.commit(current, normalized, previous?.secretKey, password ? { key: saved.secretKey, password } : undefined);
    return { id: saved.id };
  }

  setDefault(id: string): boolean {
    const current = this.list();
    if (!current.some(a => a.id === id)) return false;
    this.settings.update({ emails: current.map(a => ({ ...a, isDefault: a.id === id })) });
    return true;
  }

  remove(id: string): boolean {
    const current = this.list();
    const target = current.find(a => a.id === id);
    if (!target) return false;
    if(this.options.retireIdentity&&!this.options.retireIdentity(id))return false;
    this.commit(current, current.filter(a => a.id !== id), target.secretKey);
    return true;
  }

  markVerified(id: string, key: string): void {
    const emails = this.list();
    const target = emails.find(a => a.id === id && a.secretKey === key);
    if (!target) return;
    target.lastVerifiedAt = new Date().toISOString();
    this.settings.update({ emails });
  }

  private commit(before: EmailAccountConfig[], emails: EmailAccountConfig[], oldKey?: string, staged?: { key: string; password: string }): void {
    // Credentials are never overwritten in place. The settings rename publishes a complete version.
    if (staged) this.secrets.set(staged.key, staged.password);
    try {
      this.settings.update({ emails });
    } catch (error) {
      if (staged) this.secrets.remove(staged.key);
      throw error;
    }
    if (!oldKey || emails.some(a => a.secretKey === oldKey)) return;
    try {
      this.secrets.remove(oldKey);
    } catch (error) {
      this.settings.update({ emails: before });
      if (staged) this.secrets.remove(staged.key);
      throw error;
    }
  }
}

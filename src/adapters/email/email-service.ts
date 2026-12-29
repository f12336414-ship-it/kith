import {findExactSentMessage} from './email-sent-reconcile.js';
import {guardImapRead,guardSmtpDispatch} from './email-read-guard.js';
import { mailAddress } from '../../contracts/mail-mandates.js';
import type { FetchMessageObject } from 'imapflow';
import { getEmailProviderPreset } from '../../contracts/email-presets.js';
import type {
  EmailAccountConfig,
  EmailAccountSummary,
  EmailInboxCursor,
  EmailListInput,
  EmailMessageDetail,
  EmailPort,
  EmailReadInput,
  EmailReadGuard,
  EmailSendInput,
  EmailSendResult,
  EmailTestInput,
  EmailTestResult,
} from '../../contracts/email-types.js';
import type { SecretsPort, SettingsPort } from '../../contracts/ports.js';
import { defaultEmailClientFactory, type EmailClientFactory } from './email-client-factory.js';
import { pollInbox,assertEmailReadEpoch } from './email-inbox.js';
import {
  closeImapQuietly,
  formatEnvelopeAddresses,
  formatMailErrorHint,
  resolveTestCandidate,
  sanitizeRecipients,
  summarizeFetchedMessage,
  toAccountSummary,
} from './email-helpers.js';
export class EmailService implements EmailPort {
  constructor(
    private readonly settings: SettingsPort,
    private readonly secrets: SecretsPort,
    private readonly factory: EmailClientFactory = defaultEmailClientFactory
  ) {}
  listAccounts(): EmailAccountSummary[] {
    const accounts = this.settings.get().emails ?? [];
    return accounts.map((acc) => toAccountSummary(acc, this.secrets));
  }
  pollInbox(accountId: string, cursor?: EmailInboxCursor,guard?:EmailReadGuard) {
    const { account, password } = this.resolveAccountWithPassword(accountId);
    const client = this.factory.createImapClient(account, password, this.resolveProxy(account));
    return pollInbox(client, account, cursor,guard);
  }
  async listMessages(input: EmailListInput,guard?:EmailReadGuard) {
    const { account, password } = this.resolveAccountWithPassword(input.account);
    const folder = input.folder?.trim() || 'INBOX';
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 15), 1), 50);
    const query = input.query?.trim();
    const unseenOnly = Boolean(input.unseenOnly);
    const client = this.factory.createImapClient(account, password, this.resolveProxy(account));
    const fence=guardImapRead(client,guard);
    try {
      fence.check();
      await client.connect();
      fence.check();
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        fence.check();
        const exists = client.mailbox ? client.mailbox.exists : 0;
        let fetched: FetchMessageObject[] = [];
        let total = exists;

        if (query || unseenOnly) {
          const searchObj: Record<string, unknown> = {};
          if (unseenOnly) searchObj.seen = false;
          if (query) searchObj.or = [{ subject: query }, { from: query }, { body: query }];
          const matchedUids = await client.search(searchObj, { uid: true });
          fence.check();
          const uids = Array.isArray(matchedUids) ? matchedUids : [];
          total = uids.length;
          if (uids.length > 0) {
            fetched = await client.fetchAll(
              uids.slice(-limit),
              { uid: true, envelope: true, flags: true, bodyStructure: true },
              { uid: true }
            );
          }
        } else if (exists > 0) {
          fence.check();
          const start = Math.max(1, exists - limit + 1);
          fetched = await client.fetchAll(`${start}:${exists}`, {
            uid: true,
            envelope: true,
            flags: true,
            bodyStructure: true,
          });
        }

        fence.check();
        const messages = fetched.map((m) => summarizeFetchedMessage(folder, m)).sort((a, b) => b.uid - a.uid);
        return { account: toAccountSummary(account, this.secrets), folder, total, messages };
      } finally {
        lock.release();
      }
    } finally {
      await fence.close();
    }
  }
  async readMessage(input: EmailReadInput,guard?:EmailReadGuard) {
    const uid = Math.trunc(input.uid);
    if (!Number.isInteger(uid) || uid <= 0) throw new Error('Email UID must be a positive integer.');
    const { account, password } = this.resolveAccountWithPassword(input.account);
    const folder = input.folder?.trim() || 'INBOX';
    const maxChars = Math.min(Math.max(Math.trunc(input.maxChars ?? 12_000), 500), 40_000);
    const client = this.factory.createImapClient(account, password, this.resolveProxy(account));
    const fence=guardImapRead(client,guard);
    try {
      fence.check();
      await client.connect();
      fence.check();
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        fence.check();assertEmailReadEpoch(client,input.expectedUidValidity);
        const msg = await client.fetchOne(
          String(uid),
          { uid: true, envelope: true, flags: true, source: true },
          { uid: true }
        );
        fence.check();assertEmailReadEpoch(client,input.expectedUidValidity);
        if (!msg || msg.uid!==uid || !msg.source) throw new Error(`Email UID ${uid} not found in folder '${folder}'.`);
        const parsed = await this.factory.parseRawEmail(msg.source);
        fence.check();assertEmailReadEpoch(client,input.expectedUidValidity);
        const truncated = parsed.text.length > maxChars;
        const detail: EmailMessageDetail = {
          uid: msg.uid,
          folder,
          subject: parsed.subject || msg.envelope?.subject || '(无主题)',
          from: parsed.from || formatEnvelopeAddresses(msg.envelope?.from)[0] || '',
          to: parsed.to.length ? parsed.to : formatEnvelopeAddresses(msg.envelope?.to),
          cc: parsed.cc,
          date: parsed.date || (msg.envelope?.date instanceof Date ? msg.envelope.date.toISOString() : undefined),
          messageId: parsed.messageId,
          seen: msg.flags ? msg.flags.has('\\Seen') : false,
          hasAttachments: parsed.attachments.length > 0,
          text: truncated ? parsed.text.slice(0, maxChars) : parsed.text,
          attachments: parsed.attachments,
          ...(truncated ? { truncated: true } : {}),
        };
        return { account: toAccountSummary(account, this.secrets), message: detail };
      } finally {
        lock.release();
      }
    } finally {
      await fence.close();
    }
  }
  senderIdentity(selector?: string) {
    const { id, email } = this.resolveAccount(selector);
    return { id, email: mailAddress(email) };
  }

  async sendEmail(input: EmailSendInput,guard?:EmailReadGuard): Promise<EmailSendResult> {
    const { account, password } = this.resolveAccountWithPassword(input.account);
    const to = sanitizeRecipients(input.to, 'to');
    if (to.length === 0) throw new Error('At least one valid recipient email address is required.');
    const cc = sanitizeRecipients(input.cc, 'cc');
    const bcc = sanitizeRecipients(input.bcc, 'bcc');
    const replyTo = input.replyTo?.trim() ? sanitizeRecipients([input.replyTo], 'replyTo')[0] : undefined;
    const subject = input.subject.replace(/[\r\n]+/g, ' ').trim();
    if (!subject) throw new Error('Email subject cannot be empty.');
    const fromHeader = account.label && account.label !== account.email
      ? `"${account.label.replace(/["\r\n]/g, '')}" <${account.email}>`
      : account.email;

    if(input.messageId!==undefined&&!/^<kith-goal-[a-f0-9-]{36}@[a-zA-Z0-9.-]+>$/.test(input.messageId))throw Error('Invalid host-generated Message-ID');
    const transport = this.factory.createSmtpTransport(account, password, this.resolveProxy(account)),fence=guardSmtpDispatch(transport,guard);
    try {
      fence.check();
      const info = await transport.sendMail({
        from: fromHeader,
        to,
        ...(cc.length ? { cc } : {}),
        ...(bcc.length ? { bcc } : {}),
        ...(replyTo ? { replyTo } : {}),
        subject,
        ...(input.messageId?{messageId:input.messageId}:{}),
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
      });
      return {
        ok: true,
        accountId: account.id,
        from: account.email,
        to,
        messageId: info.messageId || '',
        accepted: info.accepted.map((a) => (typeof a === 'string' ? a : a.address)),
        rejected: info.rejected.map((a) => (typeof a === 'string' ? a : a.address)),
      };
    } finally {
      fence.close();
    }
  }
  async findSentMessage(accountId:string,messageId:string,guard?:EmailReadGuard){
    const {account,password}=this.resolveAccountWithPassword(accountId);
    return findExactSentMessage(this.factory.createImapClient(account,password,this.resolveProxy(account)),account.provider,messageId,raw=>this.factory.parseRawEmail(raw),guard);
  }

  async testAccount(input: EmailTestInput): Promise<EmailTestResult> {
    const started = Date.now();
    let config: EmailAccountConfig;
    let password: string | undefined;
    try {
      ({ config, password } = resolveTestCandidate(input, this.settings, this.secrets));
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, imapOk: false, smtpOk: false, detail: err instanceof Error ? err.message : String(err) };
    }
    if (!password) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        imapOk: false,
        smtpOk: false,
        detail: '缺少邮箱密码或授权码，请先填写后测试。',
        actionHint: getEmailProviderPreset(config.provider)?.authHint,
      };
    }

    const proxy = this.resolveProxy(config);
    let imapOk = false;
    let mailboxCount: number | undefined;
    let imapErr = '';
    const client = this.factory.createImapClient(config, password, proxy);
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        mailboxCount = client.mailbox ? client.mailbox.exists : 0;
        imapOk = true;
      } finally {
        lock.release();
      }
    } catch (err) {
      imapErr = err instanceof Error ? err.message : String(err);
    } finally {
      await closeImapQuietly(client);
    }

    let smtpOk = false;
    let smtpErr = '';
    const transport = this.factory.createSmtpTransport(config, password, proxy);
    try {
      await transport.verify();
      smtpOk = true;
    } catch (err) {
      smtpErr = err instanceof Error ? err.message : String(err);
    } finally {
      transport.close();
    }

    const ok = imapOk && smtpOk;
    const rawErr = [imapErr && `IMAP: ${imapErr}`, smtpErr && `SMTP: ${smtpErr}`].filter(Boolean).join('；');
    return {
      ok,
      latencyMs: Date.now() - started,
      imapOk,
      smtpOk,
      ...(mailboxCount !== undefined ? { mailboxCount } : {}),
      detail: ok
        ? `IMAP (${config.imapHost}:${config.imapPort}) 与 SMTP (${config.smtpHost}:${config.smtpPort}) 均已连通，收件箱 ${mailboxCount ?? 0} 封`
        : rawErr || '连接测试失败',
      ...(ok ? {} : { actionHint: formatMailErrorHint(rawErr) ?? getEmailProviderPreset(config.provider)?.authHint }),
    };
  }

  private resolveProxy(account: EmailAccountConfig): string | undefined {
    if (!account.useProxy) return undefined;
    return this.settings.get().network.proxyUrl.trim() || undefined;
  }

  private resolveAccount(selector?: string): EmailAccountConfig {
    const accounts = this.settings.get().emails ?? [];
    if (accounts.length === 0) {
      throw new Error('尚未绑定任何邮箱，请先在「模型与设置 → 邮箱绑定」中添加至少一个邮箱。');
    }
    const q = selector?.trim().toLowerCase();
    if (!q) return accounts.find((a) => a.isDefault) ?? accounts[0];
    const byId = accounts.find((a) => a.id.toLowerCase() === q);
    if (byId) return byId;
    const exact = accounts.filter((a) => a.email.toLowerCase() === q || a.label.toLowerCase() === q);
    const partial = exact.length ? exact : accounts.filter((a) => a.label.toLowerCase().includes(q) || a.email.toLowerCase().includes(q));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      throw new Error(`邮箱匹配不唯一 (${partial.map((p) => p.email).join(', ')})，请指定完整邮箱地址或 ID。`);
    }
    throw new Error(`未找到匹配的已绑定邮箱 '${selector}'，当前已绑定: ${accounts.map((a) => `${a.label}<${a.email}>`).join(', ')}`);
  }

  private resolveAccountWithPassword(selector?: string): { account: EmailAccountConfig; password: string } {
    const account = this.resolveAccount(selector);
    const password = this.secrets.get(account.secretKey)?.trim() || '';
    if (!password) {
      throw new Error(`邮箱 ${account.email} 尚未配置密码或授权码，请先在「设置 → 邮箱绑定」中填写授权码。`);
    }
    return { account, password };
  }
}

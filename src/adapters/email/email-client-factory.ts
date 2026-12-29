import {
  ImapFlow,
  type FetchMessageObject,
  type FetchOptions,
  type FetchQueryObject,
  type MailboxLockObject,
  type MailboxLockOptions,
  type MailboxObject,
  type MessageRange,
  type SearchObject,
  type SearchOptions,
  type SequenceString,
} from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import nodemailer from 'nodemailer';
import {SocksClient} from 'socks';
import {proxyDriverOptions} from '../../contracts/configured-proxy.js';
import type { EmailAccountConfig, EmailAttachmentInfo } from '../../contracts/email-types.js';

export interface ImapClientLike {
  readonly mailbox: MailboxObject | false;
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  getMailboxLock(path: string | string[], options?: MailboxLockOptions): Promise<MailboxLockObject>;
  search(query: SearchObject, options?: SearchOptions): Promise<number[] | false | undefined>;
  fetchAll(range: MessageRange, query: FetchQueryObject, options?: FetchOptions): Promise<FetchMessageObject[]>;
  fetchOne(seq: SequenceString, query: FetchQueryObject, options?: FetchOptions): Promise<FetchMessageObject | false>;
}

export interface SmtpSendPayload {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  messageId?:string;
}

export interface SmtpSendInfo {
  messageId: string;
  accepted: Array<string | { address: string }>;
  rejected: Array<string | { address: string }>;
}

export interface SmtpTransportLike {
  verify(): Promise<true>;
  sendMail(mail: SmtpSendPayload): Promise<SmtpSendInfo>;
  close(): void;
}

export interface ParsedRawEmail {
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  date?: string;
  messageId?: string;
  text: string;
  attachments: EmailAttachmentInfo[];
}

export interface EmailClientFactory {
  createImapClient(account: EmailAccountConfig, password: string, proxyUrl?: string): ImapClientLike;
  createSmtpTransport(account: EmailAccountConfig, password: string, proxyUrl?: string): SmtpTransportLike;
  parseRawEmail(source: Buffer): Promise<ParsedRawEmail>;
}

function formatAddressObject(addr?: AddressObject | AddressObject[]): string[] {
  if (!addr) return [];
  const arr = Array.isArray(addr) ? addr : [addr];
  const out: string[] = [];
  for (const obj of arr) {
    for (const v of obj.value ?? []) {
      const email = v.address?.trim();
      if (!email) continue;
      out.push(v.name ? `${v.name.trim()} <${email}>` : email);
    }
  }
  return out;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const defaultEmailClientFactory: EmailClientFactory = {
  createImapClient(account, password, proxyUrl) {
    const client = new ImapFlow({
      host: account.imapHost,
      port: account.imapPort,
      secure: account.imapSecure,
      ...(!account.imapSecure && { doSTARTTLS: true }),
      auth: {
        user: account.username || account.email,
        pass: password,
      },
      logger: false,
      clientInfo: {
        name: 'Kith',
        version: '0.1.0',
        vendor: 'Kith',
      },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      ...(proxyUrl ? { proxy: proxyDriverOptions(proxyUrl).uri } : {}),
    });
    // ImapFlow closes the connection and rejects pending commands. Its separate error event needs a listener.
    client.on('error', () => console.warn('[kith] IMAP connection interrupted'));
    return client;
  },

  createSmtpTransport(account, password, proxyUrl) {
    const proxy = proxyUrl ? proxyDriverOptions(proxyUrl).uri : undefined;
    const transport = nodemailer.createTransport({
      host: account.smtpHost,
      port: account.smtpPort,
      secure: account.smtpSecure,
      requireTLS: !account.smtpSecure,
      auth: {
        user: account.username || account.email,
        pass: password,
      },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      ...(proxy ? { proxy } : {}),
    });
    if(proxy?.startsWith('socks5:'))transport.set('proxy_socks_module',{SocksClient});
    return {
      verify: () => transport.verify(),
      sendMail: (mail) => transport.sendMail(mail),
      close: () => transport.close(),
    };
  },

  async parseRawEmail(source) {
    const parsed = await simpleParser(source);
    const fromList = formatAddressObject(parsed.from);
    const toList = formatAddressObject(parsed.to);
    const ccList = formatAddressObject(parsed.cc);
    const rawHtml = typeof parsed.html === 'string' ? parsed.html : '';
    const text = (parsed.text || '').trim() || (rawHtml ? stripHtmlTags(rawHtml) : '');
    const attachments: EmailAttachmentInfo[] = (parsed.attachments ?? []).map((att) => ({
      filename: att.filename || 'unnamed',
      contentType: att.contentType || 'application/octet-stream',
      size: typeof att.size === 'number' ? att.size : 0,
    }));
    return {
      subject: parsed.subject || '(无主题)',
      from: fromList[0] || '',
      to: toList,
      cc: ccList,
      date: parsed.date ? parsed.date.toISOString() : undefined,
      messageId: parsed.messageId || undefined,
      text,
      attachments,
    };
  },
};

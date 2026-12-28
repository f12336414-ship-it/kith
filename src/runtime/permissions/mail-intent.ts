import { redactJson } from '../../kernel/dlp.js';
import { createHash } from 'node:crypto';
import type { EmailSendInput } from '../../contracts/email-types.js';
import { mailAddress, mailAddressList, type MailActionIntent } from '../../contracts/mail-mandates.js';

/** Normalize once, bind and dispatch this exact transport payload; never trust model-provided facts. */
export function buildMailAction(raw: EmailSendInput, identity: {id: string; email: string}) {
  const sender = mailAddress(identity.email);
  if (!identity.id || typeof raw.text !== 'string' || !raw.text.trim() || typeof raw.subject !== 'string' ||
      typeof raw.html !== 'undefined' && typeof raw.html !== 'string') throw new Error('Invalid mail payload');
  const subject = raw.subject.replace(/[\r\n]+/g, ' ').trim();
  if (!subject || subject.length > 300) throw new Error('Invalid mail subject');
  const to = mailAddressList(raw.to);
  const cc = raw.cc === undefined ? [] : mailAddressList(raw.cc, 0);
  const bcc = raw.bcc === undefined ? [] : mailAddressList(raw.bcc, 0);
  if (new Set([...to, ...cc, ...bcc]).size > 100) throw new Error('Too many envelope recipients');
  const replyTo = raw.replyTo === undefined ? undefined : mailAddress(raw.replyTo);
  const input: EmailSendInput = { account: identity.id, to, ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}),
    subject, text: raw.text, ...(raw.html ? { html: raw.html } : {}), ...(replyTo ? { replyTo } : {}) };
  // An owner must never approve a redacted preview while SMTP receives the hidden secret.
  const preview = { ...input, account: sender, accountId: identity.id };
  if (redactJson(preview) !== JSON.stringify(preview)) throw new Error('邮件含将被隐藏的敏感字段，不能自动发送或盲批');
  const digest = createHash('sha256').update(JSON.stringify([sender, input])).digest('hex');
  const intent: MailActionIntent = { operation: 'mail.send', accountId: identity.id, sender, digest,
    destinations: [...new Set([...to, ...cc, ...bcc, ...(replyTo ? [replyTo] : [])])].sort() };
  return { input, intent };
}

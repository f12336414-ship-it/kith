import { isValidEmailAddress } from './email-presets.js';

/** First business capability: one bound SMTP sender; no attachment, shell or browser capabilities. */
export interface MailMandateSpec {
  /** Descriptive user goal; never an input to the capability or permission predicate. */
  goal?: string;
  scopeId: string;
  accountId: string;
  sender: string;
  recipients: string[];
  expiresAt: string;
  dailyLimit: number;
  timeZone: string;
  weekdays: number[];
  startMinute: number;
  endMinute: number;
  softCriteria?: string[];
}
export interface MailMandate extends MailMandateSpec {
  id: string;
  version: number;
  status: 'active' | 'revoked';
  sourceMessageId: string;
  createdAt: string;
  revokedAt?: string;
  revokeSourceMessageId?: string;
}
export interface MailTaskGrant {
  taskId: string;
  mandateId: string;
  mandateVersion: number;
  recipients: string[];
}
export interface MailActionIntent {
  operation: 'mail.send';
  accountId: string;
  sender: string;
  /** Includes all envelope recipients and any Reply-To destination. */
  destinations: string[];
  digest: string;
}
export type MailDecision = {
  mode: 'ALLOW' | 'ASK_UNCOVERED' | 'DENY_SYSTEM' | 'DENY_USER_POLICY';
  reason: string;
  mandateId?: string;
  quotaDay?: string;
  review?: { id: string; version: number; goal?: string; softCriteria: string[] };
};
export interface MailMandateManagement {
  preview(input: unknown, now?: Date): MailMandateSpec;
  list(): MailMandate[];
  issue(spec: MailMandateSpec, sourceMessageId: string): MailMandate;
  revoke(id: string, expectedVersion: number, sourceMessageId: string): MailMandate;
}
export interface MailSendPermit {
  taskId: string;
  digest: string;
  /** Synchronous: called under the same SQLite write lock as reservation/SMTP dispatch commitment. */
  check(excludeReservation?: string): { once: boolean; approvalId?: string };
}
export interface MailMandateStore extends MailMandateManagement {
  getTaskGrant(taskId: string): MailTaskGrant | null;
  inspect(taskId: string, intent: MailActionIntent, excludeReservation?: string): MailDecision;
  recordReservation(actionId: string, intent: MailActionIntent, permit: MailSendPermit): void;
  commitToSend(actionId: string, intent: MailActionIntent, permit: MailSendPermit): void;
}

export function mailAddress(value: unknown): string {
  if (typeof value !== 'string' || !isValidEmailAddress(value) || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i.test(value.trim())) {
    throw new Error('Expected a single plain mailbox address');
  }
  const [local, domain] = value.trim().split('@');
  if (!local || local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
      domain.split('.').some(part => !part || part.length > 63 || /^-|-$/.test(part))) throw new Error('Invalid mailbox');
  return local + '@' + domain.toLowerCase();
}
export function mailAddressList(value: unknown, minimum = 1): string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > 100) throw new Error('Invalid recipient list');
  return [...new Set(value.map(mailAddress))].sort();
}
function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid ' + name);
  return value;
}
export function normalizeMailMandateSpec(input: unknown, now = new Date()): MailMandateSpec {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid mail mandate');
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some(k => !['goal', 'scopeId', 'accountId', 'sender', 'recipients', 'expiresAt', 'dailyLimit', 'timeZone', 'weekdays', 'startMinute', 'endMinute', 'softCriteria'].includes(k))) throw new Error('Unexpected mail mandate field');
  const goal = v.goal;
  if (goal !== undefined && (typeof goal !== 'string' || !goal.trim() || goal.length > 500)) throw new Error('Invalid descriptive goal');
  if (typeof v.scopeId !== 'string' || !/^(main|ws:[\p{L}\p{N}_-]{1,96})$/u.test(v.scopeId)) throw new Error('Invalid mail mandate scope');
  if (typeof v.accountId !== 'string' || !/^[\w.:-]{1,128}$/.test(v.accountId)) throw new Error('Invalid sender account ID');
  if (typeof v.expiresAt !== 'string' || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(v.expiresAt) || !(Date.parse(v.expiresAt) > now.getTime())) throw new Error('expiresAt must be a future timestamp with time zone');
  const expiresAt = new Date(v.expiresAt).toISOString();
  if (typeof v.timeZone !== 'string' || !v.timeZone.trim() || v.timeZone.length > 80) throw new Error('Invalid time zone');
  const timeZone = new Intl.DateTimeFormat('en', { timeZone: v.timeZone }).resolvedOptions().timeZone;
  const startMinute = integer(v.startMinute, 0, 1439, 'startMinute');
  const endMinute = integer(v.endMinute, 1, 1440, 'endMinute');
  if (endMinute <= startMinute) throw new Error('Time window must fit within one local calendar day');
  if (!Array.isArray(v.weekdays) || !v.weekdays.length || v.weekdays.length > 7) throw new Error('Invalid weekdays');
  const weekdays = [...new Set(v.weekdays.map(n => integer(n, 1, 7, 'weekday')))].sort();
  const soft = v.softCriteria ?? [];
  if (!Array.isArray(soft) || soft.length > 12 || soft.some(s => typeof s !== 'string' || !s.trim() || s.length > 300)) throw new Error('Invalid softCriteria');
  return { ...(typeof goal === 'string' ? { goal: goal.trim() } : {}), scopeId: v.scopeId, accountId: v.accountId, sender: mailAddress(v.sender), recipients: mailAddressList(v.recipients),
    dailyLimit: integer(v.dailyLimit, 1, 1000, 'dailyLimit'), expiresAt, timeZone, weekdays, startMinute, endMinute,
    ...(soft.length ? { softCriteria: soft.map(s => (s as string).trim()) } : {}) };
}

export function localMailClock(now: Date, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit',
    day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(p => [p.type, p.value]));
  return { day: [parts.year, parts.month, parts.day].join('-'), weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday) + 1,
    minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

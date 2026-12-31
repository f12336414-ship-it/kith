import { localMailClock } from './mail-mandates.js';

export type CsdnOperation = 'csdn.draft' | 'csdn.publish';

export interface CsdnMandateSpec {
  /** Descriptive owner note; never an input to permission matching. */
  goal?: string;
  scopeId: string;
  account: string;
  operations: CsdnOperation[];
  expiresAt: string;
  dailyLimit: number;
  timeZone: string;
  weekdays: number[];
  startMinute: number;
  endMinute: number;
  allowedCategories?: string[];
  maxTitleLength?: number;
  softCriteria?: string[];
}

export interface CsdnMandate extends CsdnMandateSpec {
  id: string;
  version: number;
  status: 'active' | 'revoked';
  sourceMessageId: string;
  createdAt: string;
  revokedAt?: string;
  revokeSourceMessageId?: string;
}

export interface CsdnTaskGrant {
  taskId: string;
  mandateId: string;
  mandateVersion: number;
  operations: CsdnOperation[];
}

export interface CsdnActionInput {
  account: string;
  operation: CsdnOperation;
  title: string;
  markdownContent: string;
  tags?: string[];
  categories?: string[];
  description?: string;
  publishIntentId?: string;
  articleId?: string;
}

export interface CsdnActionIntent {
  operation: CsdnOperation;
  account: string;
  title: string;
  tags: string[];
  categories: string[];
  publishIntentId?: string;
  articleId?: string;
  digest: string;
}

export interface CsdnDecision {
  mode: 'ALLOW' | 'ASK_UNCOVERED' | 'DENY_SYSTEM' | 'DENY_USER_POLICY';
  reason: string;
  mandateId?: string;
  quotaDay?: string;
  review?: { id: string; version: number; goal?: string; softCriteria: string[] };
}

export interface CsdnDispatchPermit {
  taskId: string;
  digest: string;
  /** Synchronous: called under the SQLite write lock alongside reservation/commit. */
  check(excludeReservation?: string): { once: boolean; approvalId?: string };
}

export interface CsdnPublishResult {
  ok: boolean;
  operation: CsdnOperation;
  account: string;
  status: 'draft' | 'published';
  articleId?: string;
  articleUrl?: string;
  note?: string;
}

export interface CsdnPublisherPort {
  publishArticle(input: CsdnActionInput, signal?: AbortSignal): Promise<CsdnPublishResult>;
}

export interface CsdnMandateManagement {
  preview(input: unknown, now?: Date): CsdnMandateSpec;
  list(): CsdnMandate[];
  issue(spec: CsdnMandateSpec, sourceMessageId: string): CsdnMandate;
  revoke(id: string, expectedVersion: number, sourceMessageId: string): CsdnMandate;
}

export interface CsdnMandateStore extends CsdnMandateManagement {
  getTaskGrant(taskId: string): CsdnTaskGrant | null;
  inspect(taskId: string, intent: CsdnActionIntent, excludeReservation?: string): CsdnDecision;
  recordReservation(actionId: string, intent: CsdnActionIntent, permit: CsdnDispatchPermit): void;
  commitToDispatch(actionId: string, intent: CsdnActionIntent, permit: CsdnDispatchPermit): void;
}

const VALID_OPS = new Set<CsdnOperation>(['csdn.draft', 'csdn.publish']);

export function normalizeCsdnAccount(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid CSDN account');
  const clean = value.trim().toLowerCase();
  if (!clean || clean.length > 64 || !/^[a-z0-9._-]+$/i.test(clean)) {
    throw new Error('Invalid CSDN account identifier');
  }
  return clean;
}

export function normalizeCsdnOperations(value: unknown): CsdnOperation[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2) {
    throw new Error('Invalid CSDN operations');
  }
  const out: CsdnOperation[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_OPS.has(item as CsdnOperation)) {
      throw new Error('Unsupported CSDN operation');
    }
    if (!out.includes(item as CsdnOperation)) out.push(item as CsdnOperation);
  }
  return out.sort();
}

const CSDN_ARTICLE_ID_RE = /^\d{1,24}$/;
const CSDN_BLOG_ARTICLE_PATH_RE = /^\/([A-Za-z0-9._-]{1,64})\/article\/details\/(\d{1,24})\/?$/;
const CSDN_MP_EDITOR_PATH_RE = /^\/mp_blog\/creation\/editor\/(\d{1,24})\/?$/;

export function isValidCsdnArticleId(raw?: string): boolean {
  return typeof raw === 'string' && CSDN_ARTICLE_ID_RE.test(raw.trim());
}

export function isValidCsdnArticleUrl(
  raw?: string,
  expected?: { operation?: CsdnOperation; account?: string; articleId?: string },
): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    const expectedAccount = expected?.account?.trim().toLowerCase();
    const expectedId = expected?.articleId?.trim();
    if (host === 'blog.csdn.net') {
      const m = CSDN_BLOG_ARTICLE_PATH_RE.exec(u.pathname);
      if (!m) return false;
      if (expectedAccount && m[1].toLowerCase() !== expectedAccount) return false;
      if (expectedId && m[2] !== expectedId) return false;
      return true;
    }
    if (expected?.operation === 'csdn.draft') {
      if (host === 'editor.csdn.net' && (u.pathname === '/md' || u.pathname === '/md/')) {
        const qId = u.searchParams.get('articleId')?.trim() ?? '';
        return isValidCsdnArticleId(qId) && (!expectedId || qId === expectedId);
      }
      if (host === 'mp.csdn.net') {
        const m = CSDN_MP_EDITOR_PATH_RE.exec(u.pathname);
        return Boolean(m && (!expectedId || m[1] === expectedId));
      }
    }
    return false;
  } catch {
    return false;
  }
}

function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error('Invalid ' + name);
  }
  return value;
}

const SPEC_KEYS = new Set([
  'goal', 'scopeId', 'account', 'operations', 'expiresAt', 'dailyLimit',
  'timeZone', 'weekdays', 'startMinute', 'endMinute', 'allowedCategories', 'maxTitleLength', 'softCriteria',
]);

export function normalizeCsdnMandateSpec(input: unknown, now = new Date()): CsdnMandateSpec {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid CSDN mandate');
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some((k) => !SPEC_KEYS.has(k))) throw new Error('Unexpected CSDN mandate field');
  const goal = v.goal;
  if (goal !== undefined && (typeof goal !== 'string' || !goal.trim() || goal.length > 500)) throw new Error('Invalid descriptive goal');
  if (typeof v.scopeId !== 'string' || !/^(main|ws:[\p{L}\p{N}_-]{1,96})$/u.test(v.scopeId)) throw new Error('Invalid CSDN mandate scope');
  const account = normalizeCsdnAccount(v.account);
  const operations = normalizeCsdnOperations(v.operations);
  if (typeof v.expiresAt !== 'string' || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(v.expiresAt) || !(Date.parse(v.expiresAt) > now.getTime())) {
    throw new Error('expiresAt must be a future timestamp with time zone');
  }
  const expiresAt = new Date(v.expiresAt).toISOString();
  if (typeof v.timeZone !== 'string' || !v.timeZone.trim() || v.timeZone.length > 80) throw new Error('Invalid time zone');
  const timeZone = new Intl.DateTimeFormat('en', { timeZone: v.timeZone }).resolvedOptions().timeZone;
  const startMinute = integer(v.startMinute, 0, 1439, 'startMinute');
  const endMinute = integer(v.endMinute, 1, 1440, 'endMinute');
  if (endMinute <= startMinute) throw new Error('Time window must fit within one local calendar day');
  if (!Array.isArray(v.weekdays) || !v.weekdays.length || v.weekdays.length > 7) throw new Error('Invalid weekdays');
  const weekdays = [...new Set(v.weekdays.map((n) => integer(n, 1, 7, 'weekday')))].sort();
  const dailyLimit = integer(v.dailyLimit, 1, 50, 'dailyLimit');
  const cats = v.allowedCategories;
  let allowedCategories: string[] | undefined;
  if (cats !== undefined) {
    if (!Array.isArray(cats) || cats.length === 0 || cats.length > 20 || cats.some((c) => typeof c !== 'string' || !c.trim() || c.length > 60)) {
      throw new Error('Invalid allowedCategories');
    }
    allowedCategories = [...new Set(cats.map((c) => (c as string).trim()))].sort();
  }
  const maxTitleLength = v.maxTitleLength === undefined ? undefined : integer(v.maxTitleLength, 10, 200, 'maxTitleLength');
  const soft = v.softCriteria ?? [];
  if (!Array.isArray(soft) || soft.length > 12 || soft.some((s) => typeof s !== 'string' || !s.trim() || s.length > 300)) {
    throw new Error('Invalid softCriteria');
  }
  return {
    ...(typeof goal === 'string' ? { goal: goal.trim() } : {}),
    scopeId: v.scopeId,
    account,
    operations,
    expiresAt,
    dailyLimit,
    timeZone,
    weekdays,
    startMinute,
    endMinute,
    ...(allowedCategories ? { allowedCategories } : {}),
    ...(maxTitleLength !== undefined ? { maxTitleLength } : {}),
    ...(soft.length ? { softCriteria: soft.map((s) => (s as string).trim()) } : {}),
  };
}

export const localCsdnClock = localMailClock;

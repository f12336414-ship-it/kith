import type { EmailInboxCursor, EmailPort } from '../contracts/email-types.js';
import type { EventPriority, EventSubscriptionRecord, IngestEventInput } from '../contracts/monitoring-types.js';
import type { ProactiveRepo } from '../contracts/repo-ports.js';
import { redactSecrets } from '../kernel/dlp.js';

export const BUILTIN_EMAIL_PREFIX = 'builtin:email';

export interface BuiltinEmailMonitorResult {
  ok: boolean;
  failedAccounts?: string[];
  triggered: boolean;
  shouldWakeWorker?: boolean;
  summary: string;
  notifyTitle?: string;
  notifyBody?: string;
  acknowledge?: () => void;
  matchedEvents?: IngestEventInput[];
  data?: {
    accounts: string[];
    newCount: number;
    messages: Array<{
      accountId: string;
      accountEmail: string;
      uid: number;
      subject: string;
      from: string;
      date?: string;
      seen: boolean;
      snippet?: string;
    }>;
    errors: string[];
  };
}

const BLOG_COMMENT_RE = /\[博客评论通知\]|博客园.*评论|cnblogs.*comment|csdn.*评论|掘金.*评论|juejin.*comment/i;
const X_INTERACT_RE = /(?:twitter|x\.com|@[\w]+).*(?:replied|mentioned|liked|quoted|回复|提及|点赞)/i;
const AUTH_ALERT_RE = /(?:登录态失效|重新登录|异地登录|账号安全|session expired|captcha|verify account)/i;

function detectPlatform(text: string): string | undefined {
  if (/cnblogs|博客园/i.test(text)) return 'cnblogs';
  if (/csdn/i.test(text)) return 'csdn';
  if (/juejin|掘金/i.test(text)) return 'juejin';
  if (/twitter|x\.com/i.test(text)) return 'x';
  if (/douyin|抖音/i.test(text)) return 'douyin';
  return undefined;
}

function extractCommentBusinessKey(platform: string | undefined, text: string): string | undefined {
  if (!platform) return undefined;
  const cnblogsAnchor = /cnblogs\.com\/[^/]+\/p\/(\d+)#(\d+)/i.exec(text);
  if (cnblogsAnchor) return `cnblogs:comment:${cnblogsAnchor[2]}`;
  const hashComment = /(?:comment[_-]?id|评论\s*id|#)\s*[:=#]?\s*(\d{5,})/i.exec(text);
  if (hashComment) return `${platform}:comment:${hashComment[1]}`;
  const postOnly = /(?:post\/|article\/details\/|p\/)(\d{5,})/i.exec(text);
  if (postOnly) return `${platform}:post:${postOnly[1]}`;
  return undefined;
}

export function matchEmailBusinessEvent(
  msg: { accountId: string; accountEmail: string; uid: number; subject: string; from: string; date?: string; snippet?: string },
  subscriptions: readonly EventSubscriptionRecord[] = [],
): IngestEventInput | null {
  const hay = `${msg.from}\n${msg.subject}\n${msg.snippet ?? ''}`;
  let eventType: string | undefined;
  let platform = detectPlatform(hay);
  let priority: EventPriority = 1;

  if (BLOG_COMMENT_RE.test(hay)) {
    eventType = 'comment.notification';
    platform = platform ?? 'cnblogs';
  } else if (X_INTERACT_RE.test(hay)) {
    eventType = 'social.interaction';
    platform = platform ?? 'x';
  } else if (AUTH_ALERT_RE.test(hay) && platform) {
    eventType = 'auth.alert';
    priority = 0;
  } else {
    for (const sub of subscriptions) {
      if (!sub.enabled || sub.source !== 'email' || !sub.matchPattern) continue;
      try {
        if (new RegExp(sub.matchPattern, 'i').test(hay)) {
          eventType = sub.eventType;
          platform = platform ?? sub.platform;
          priority = sub.priority;
          break;
        }
      } catch {}
    }
  }
  if (!eventType) return null;
  const businessKey = eventType === 'comment.notification' ? extractCommentBusinessKey(platform, hay) : undefined;
  return {
    source: 'email',
    sourceAccount: msg.accountEmail,
    eventType,
    platform,
    rawEventId: `email:${msg.accountId}:uid:${msg.uid}`,
    businessKey,
    priority,
    title: msg.subject || `[${eventType}] 邮件事件`,
    summary: `来自 ${msg.from || '未知发件人'} 的 ${platform ?? '平台'} 通知：${msg.subject || '(无主题)'}`.slice(0, 300),
    payload: {
      accountId: msg.accountId,
      accountEmail: msg.accountEmail,
      uid: msg.uid,
      from: msg.from,
      subject: msg.subject,
      date: msg.date,
      snippet: msg.snippet,
    },
  };
}

const AUTO_FROM_RE =
  /no-?reply|donotreply|mailer-daemon|notifications?@|billing@|invoice|receipt|newsletter|promo|marketing|account-security|microsoft-noreply|service@mail\./i;
const AUTO_SUBJECT_RE =
  /invoice|receipt|账单|发票|验证码|verification code|security alert|登录提醒|订阅|unsubscribe|newsletter|周报|推广|促销|优惠/i;

export function isLowValueAutomatedEmail(msg: { from?: string; subject?: string }): boolean {
  return AUTO_FROM_RE.test(msg.from ?? '') || AUTO_SUBJECT_RE.test(msg.subject ?? '');
}

export function isBuiltinEmailMonitor(monitor?: string): boolean {
  const m = monitor?.trim() ?? '';
  return m === BUILTIN_EMAIL_PREFIX || m.startsWith(`${BUILTIN_EMAIL_PREFIX}:`);
}

function parseAccountFilter(monitorSpec: string): Set<string> | null {
  const trimmed = monitorSpec.trim();
  if (!trimmed.startsWith(`${BUILTIN_EMAIL_PREFIX}:`)) return null;
  const raw = trimmed.slice(BUILTIN_EMAIL_PREFIX.length + 1);
  const tokens = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return tokens.length > 0 ? new Set(tokens) : null;
}

function formatNotifyBody(
  messages: NonNullable<BuiltinEmailMonitorResult['data']>['messages']
): string {
  const lines = messages.slice(0, 3).map((m) => {
    const subj = m.subject || '(无主题)';
    const sender = m.from || '(未知发件人)';
    return `• [${m.accountEmail}] ${subj} — ${sender}`;
  });
  if (messages.length > 3) lines.push(`…另有 ${messages.length - 3} 封新邮件`);
  return lines.join('\n');
}

function inboxKey(slug: string, id: string): string {
  return 'email-monitor:' + slug + ':' + id + ':INBOX';
}

function parseCursor(value?: string): EmailInboxCursor | undefined {
  if (!value) return undefined;
  const cursor = JSON.parse(value) as EmailInboxCursor;
  if (!cursor || typeof cursor.mailboxId !== 'string' || typeof cursor.uidValidity !== 'string'
    || !Number.isSafeInteger(cursor.throughUid) || cursor.throughUid < 0) {
    throw new Error('Mailbox checkpoint is invalid.');
  }
  return cursor;
}

const CONNECTION_ERRORS = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'NoConnection', 'EConnectionClosed']);

async function pollAccount(email: EmailPort, id: string, cursor?: EmailInboxCursor) {
  try {
    return { result: await email.pollInbox(id, cursor), retried: false };
  } catch (err) {
    // Only the read-only poll is safe to repeat. No login retries or repeated downstream effects.
    if (!err || typeof err !== 'object' || !('code' in err) || !CONNECTION_ERRORS.has(String(err.code))) throw err;
    return { result: await email.pollInbox(id, cursor), retried: true };
  }
}

export async function runBuiltinEmailMonitor(
  slug: string,
  monitorSpec: string,
  email: EmailPort | undefined,
  proactiveRepo: ProactiveRepo,
  subscriptions: readonly EventSubscriptionRecord[] = [],
): Promise<BuiltinEmailMonitorResult> {
  if (!email) {
    return { ok: false, triggered: false, summary: '邮箱服务未就绪，无法执行原生邮箱巡检' };
  }
  const filter = parseAccountFilter(monitorSpec);
  const configured = email.listAccounts().filter((acc) => {
    if (!filter) return acc.hasPassword || proactiveRepo.getSignalCursor(inboxKey(slug, acc.id)) !== undefined;
    return filter.has(acc.id.toLowerCase()) || filter.has(acc.email.toLowerCase()) || filter.has(acc.label.toLowerCase());
  });
  if (configured.length === 0) {
    return { ok: false, triggered: false, summary: '未检测到已配置授权码的绑定邮箱，请先在设置中绑定邮箱' };
  }

  const newMessages: NonNullable<BuiltinEmailMonitorResult['data']>['messages'] = [];
  const errors: string[] = [];
  const failedAccounts: string[] = [];
  const recovered: string[] = [];
  let baselineCount = 0;
  const unacknowledged: Array<{ key: string; previous?: string; next: string }> = [];

  for (const acc of configured) {
    try {
      if (!acc.hasPassword) throw new Error('未配置授权码，请检查邮箱绑定');
      const key = inboxKey(slug, acc.id);
      const previous = proactiveRepo.getSignalCursor(key);
      const { result, retried } = await pollAccount(email, acc.id, parseCursor(previous));
      if (retried) recovered.push(acc.label + ' 连接重试成功');
      if (result.syncMethod === 'last-uid') recovered.push(acc.label + ' 未提供 UIDNEXT，已按最新 UID 同步');
      const next = JSON.stringify(result.cursor);
      if (result.baseline) baselineCount += 1;
      if (result.messages.length === 0) {
        if (previous !== next) proactiveRepo.recordSignalIfNew(key, 'email', next);
        continue;
      }

      unacknowledged.push({ key, previous, next });
      for (const msg of result.messages) {
        newMessages.push({
          accountId: acc.id, accountEmail: acc.email, uid: msg.uid,
          subject: msg.subject, from: msg.from, date: msg.date, seen: msg.seen, snippet: msg.snippet,
        });
      }
    } catch (err) {
      failedAccounts.push(acc.id);
      const reason = redactSecrets(err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 160);
      errors.push(acc.email + ': ' + reason);
    }
  }

  const accountEmails = configured.map((a) => a.email);
  const note = recovered.length ? '（' + recovered.join('；') + '）' : '';
  if (newMessages.length > 0) {
    const matchedEvents: IngestEventInput[] = [];
    let hasUnmatchedHumanMail = false;
    for (const m of newMessages) {
      const matched = matchEmailBusinessEvent(m, subscriptions);
      if (matched) matchedEvents.push(matched);
      else if (!isLowValueAutomatedEmail(m)) hasUnmatchedHumanMail = true;
    }
    const preview = newMessages.slice(0, 2).map((m) => `${m.accountEmail}: ${m.subject || '(无主题)'}`).join('；');
    const shouldWakeWorker = hasUnmatchedHumanMail || (matchedEvents.length > 0 && subscriptions.length === 0);
    const suffix = matchedEvents.length > 0 && !hasUnmatchedHumanMail
      ? `（命中 ${matchedEvents.length} 条订阅业务事件，直接路由至目标工位）`
      : shouldWakeWorker
        ? ''
        : '（自动/账单类邮件，已 0-Token 直推，免唤醒后台模型）';
    return {
      ok: !errors.length,
      failedAccounts,
      triggered: true,
      shouldWakeWorker,
      matchedEvents,
      summary: `发现 ${newMessages.length} 封新邮件（${preview}）${suffix}${note}`,
      notifyTitle: `📧 收到 ${newMessages.length} 封新邮件`,
      notifyBody: formatNotifyBody(newMessages),
      acknowledge: () => {
        for (const { key, previous, next } of unacknowledged) {
          if (proactiveRepo.getSignalCursor(key) === previous) proactiveRepo.recordSignalIfNew(key, 'email', next);
        }
      },
      data: { accounts: accountEmails, newCount: newMessages.length, messages: newMessages, errors },
    };
  }
  if (errors.length > 0) {
    return {
      ok: false,
      triggered: false,
      failedAccounts,
      summary: `邮箱巡检异常：${errors.join('；')}`,
      data: { accounts: accountEmails, newCount: 0, messages: [], errors },
    };
  }
  if (baselineCount > 0) {
    return {
      ok: true,
      triggered: false,
      summary: `已为 ${baselineCount} 个邮箱建立基线，等待新邮件到达${note}`,
      data: { accounts: accountEmails, newCount: 0, messages: [], errors: [] },
    };
  }
  return {
    ok: true,
    triggered: false,
    summary: `已巡检 ${configured.length} 个邮箱（${accountEmails.join('、')}），暂无新邮件${note}`,
    data: { accounts: accountEmails, newCount: 0, messages: [], errors: [] },
  };
}

import type { EmailMessageSummary, EmailPort } from '../contracts/email-types.js';
import type { ProactiveRepo } from '../contracts/repo-ports.js';

export const BUILTIN_EMAIL_PREFIX = 'builtin:email';

export interface BuiltinEmailMonitorResult {
  ok: boolean;
  triggered: boolean;
  shouldWakeWorker?: boolean;
  summary: string;
  notifyTitle?: string;
  notifyBody?: string;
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
  messages: NonNullable<BuiltinEmailMonitorResult['data']>['messages'],
  errors: string[]
): string {
  const lines = messages.slice(0, 3).map((m) => {
    const subj = m.subject || '(无主题)';
    const sender = m.from || '(未知发件人)';
    return `• [${m.accountEmail}] ${subj} — ${sender}`;
  });
  if (messages.length > 3) lines.push(`…另有 ${messages.length - 3} 封新邮件`);
  if (errors.length > 0) lines.push(`⚠️ 部分邮箱异常：${errors.join('；')}`);
  return lines.join('\n');
}

export async function runBuiltinEmailMonitor(
  slug: string,
  monitorSpec: string,
  email: EmailPort | undefined,
  proactiveRepo: ProactiveRepo
): Promise<BuiltinEmailMonitorResult> {
  if (!email) {
    return { ok: false, triggered: false, summary: '邮箱服务未就绪，无法执行原生邮箱巡检' };
  }
  const filter = parseAccountFilter(monitorSpec);
  const configured = email.listAccounts().filter((acc) => {
    if (!acc.hasPassword) return false;
    if (!filter) return true;
    return filter.has(acc.id.toLowerCase()) || filter.has(acc.email.toLowerCase()) || filter.has(acc.label.toLowerCase());
  });
  if (configured.length === 0) {
    return { ok: false, triggered: false, summary: '未检测到已配置授权码的绑定邮箱，请先在设置中绑定邮箱' };
  }

  const newMessages: NonNullable<BuiltinEmailMonitorResult['data']>['messages'] = [];
  const errors: string[] = [];
  let baselineCount = 0;
  let baselineMsgs = 0;

  for (const acc of configured) {
    try {
      const listed = await email.listMessages({ account: acc.id, folder: 'INBOX', limit: 15 });
      const msgs: EmailMessageSummary[] = listed.messages ?? [];
      const baselineKey = `email-monitor:${slug}:${acc.id}:baseline`;
      const isFirstBaseline = proactiveRepo.recordSignalIfNew(baselineKey, 'email', '1');
      for (const msg of msgs) {
        const msgKey = `email-monitor:${slug}:${acc.id}:uid:${msg.uid}`;
        const isNew = proactiveRepo.recordSignalIfNew(msgKey, 'email', String(msg.uid));
        if (!isFirstBaseline && isNew) {
          newMessages.push({
            accountId: acc.id,
            accountEmail: acc.email,
            uid: msg.uid,
            subject: msg.subject,
            from: msg.from,
            date: msg.date,
            seen: msg.seen,
            snippet: msg.snippet,
          });
        }
      }
      if (isFirstBaseline) {
        baselineCount += 1;
        baselineMsgs += msgs.length;
      }
    } catch (err) {
      errors.push(`${acc.email}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const accountEmails = configured.map((a) => a.email);
  if (newMessages.length > 0) {
    const preview = newMessages.slice(0, 2).map((m) => `${m.accountEmail}: ${m.subject || '(无主题)'}`).join('；');
    const shouldWakeWorker = newMessages.some((m) => !isLowValueAutomatedEmail(m));
    const suffix = shouldWakeWorker ? '' : '（自动/账单类邮件，已 0-Token 直推，免唤醒后台模型）';
    return {
      ok: true,
      triggered: true,
      shouldWakeWorker,
      summary: `发现 ${newMessages.length} 封新邮件（${preview}）${suffix}`,
      notifyTitle: `📧 收到 ${newMessages.length} 封新邮件`,
      notifyBody: formatNotifyBody(newMessages, errors),
      data: { accounts: accountEmails, newCount: newMessages.length, messages: newMessages, errors },
    };
  }
  if (errors.length > 0) {
    return {
      ok: false,
      triggered: false,
      summary: `邮箱巡检异常：${errors.join('；')}`,
      data: { accounts: accountEmails, newCount: 0, messages: [], errors },
    };
  }
  if (baselineCount > 0) {
    return {
      ok: true,
      triggered: false,
      summary: `已为 ${configured.length} 个邮箱建立基线（${baselineMsgs} 封近期邮件），等待新邮件到达`,
      data: { accounts: accountEmails, newCount: 0, messages: [], errors: [] },
    };
  }
  return {
    ok: true,
    triggered: false,
    summary: `已巡检 ${configured.length} 个邮箱（${accountEmails.join('、')}），暂无新邮件`,
    data: { accounts: accountEmails, newCount: 0, messages: [], errors: [] },
  };
}

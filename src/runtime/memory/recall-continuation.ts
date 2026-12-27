import { MEMORY_REFERENCE_HEADER, type RecallItemLike, type RecallResponseLike } from './memory-recall-format.js';

export interface OpenTaskSummary {
  id: string;
  title: string;
  status: string;
  scopeId?: string;
  updatedAt: string;
}

export interface RelativeDateWindow {
  label: string;
  fromIso: string;
  toIso: string;
}

export interface TimelineEventLike {
  eventId: string;
  kind?: string;
  body: string | null;
  occurredAt: string;
}

const CONTINUATION_RE = /(?:接着做|继续做|继续之前|接着之前|续做|未完成任务|未完成的|上周任务|上次那个|\bresume\b|pick\s+up\s+where|^(?:继续|开始|下一步|continue|go\s+ahead|proceed|next)[!！?？。.\s]*$)/i;
const TEMPORAL_BOILERPLATE_RE = /(?:接着做|继续做|继续之前|接着之前|继续|续做|开始|下一步|上周|上星期|上礼拜|这周|本周|昨天|前天|今天|上个月|上月|最近\s*\d{1,2}\s*天|过去\s*\d{1,2}\s*天|近\s*\d{1,2}\s*天|last\s+week|this\s+week|yesterday|today|last\s+month|last\s+\d{1,2}\s+days|未完成的?|任务|工作|事情|的事|那个|上次|一下|的|了|吧|吗|呢|呀|啊|啦|resume|continue|go\s+ahead|proceed|next|task|tasks|work)/gi;
const MEANINGFUL_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff a-z0-9]/gi;
const OPEN_TASKS_HEADER = '### 当前未完成任务（本地运行态）';

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function endOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

function addDays(d: Date, delta: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta, d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
}

function startOfIsoWeek(d: Date): Date {
  const day = d.getDay(); // 0=Sun..6=Sat
  const offset = day === 0 ? -6 : 1 - day;
  return startOfLocalDay(addDays(d, offset));
}

export function resolveRelativeDateWindow(query: string, now = new Date()): RelativeDateWindow | null {
  const q = query.trim();
  if (!q) return null;
  if (/(?:昨天|\byesterday\b)/i.test(q)) {
    const d = addDays(now, -1);
    return { label: 'yesterday', fromIso: startOfLocalDay(d).toISOString(), toIso: endOfLocalDay(d).toISOString() };
  }
  if (/前天/.test(q)) {
    const d = addDays(now, -2);
    return { label: 'day_before_yesterday', fromIso: startOfLocalDay(d).toISOString(), toIso: endOfLocalDay(d).toISOString() };
  }
  if (/(?:今天|\btoday\b)/i.test(q)) {
    return { label: 'today', fromIso: startOfLocalDay(now).toISOString(), toIso: now.toISOString() };
  }
  if (/(?:上周|上星期|上礼拜|\blast\s+week\b)/i.test(q)) {
    const thisMon = startOfIsoWeek(now);
    const prevMon = addDays(thisMon, -7);
    const prevSun = endOfLocalDay(addDays(thisMon, -1));
    // Guarantee `now - 7d` is always covered even when queried on late Sunday / early Monday boundaries.
    const sevenDaysAgo = startOfLocalDay(addDays(now, -7));
    const from = prevMon.getTime() <= sevenDaysAgo.getTime() ? prevMon : sevenDaysAgo;
    const to = prevSun.getTime() >= sevenDaysAgo.getTime() ? prevSun : now;
    return { label: 'last_week', fromIso: from.toISOString(), toIso: to.toISOString() };
  }
  if (/(?:这周|本周|\bthis\s+week\b)/i.test(q)) {
    return { label: 'this_week', fromIso: startOfIsoWeek(now).toISOString(), toIso: now.toISOString() };
  }
  if (/(?:上个月|上月|\blast\s+month\b)/i.test(q)) {
    const first = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
    const last = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    return { label: 'last_month', fromIso: first.toISOString(), toIso: last.toISOString() };
  }
  const m = q.match(/(?:最近|过去|近)\s*(\d{1,2})\s*天|\blast\s+(\d{1,2})\s+days\b/i);
  if (m) {
    const days = Math.max(1, Math.min(90, Number(m[1] ?? m[2])));
    return { label: `last_${days}_days`, fromIso: startOfLocalDay(addDays(now, -days)).toISOString(), toIso: now.toISOString() };
  }
  return null;
}

export function isContinuationQuery(query: string): boolean {
  return CONTINUATION_RE.test(query.trim());
}

export function shouldPreferTemporalWindow(query: string, now = new Date()): boolean {
  if (!resolveRelativeDateWindow(query, now)) return false;
  const leftover = query.replace(TEMPORAL_BOILERPLATE_RE, ' ').replace(/\s+/g, '');
  const chars = leftover.match(MEANINGFUL_CHAR_RE) ?? [];
  return chars.length <= 2;
}

export function timelineEventsToRecallItems(events: readonly TimelineEventLike[], maxItems: number): RecallItemLike[] {
  const out: RecallItemLike[] = [];
  for (const ev of events) {
    if (!ev.body || !ev.body.trim()) continue;
    out.push({
      targetKind: 'event',
      id: ev.eventId,
      kind: ev.kind ?? 'event_record',
      text: ev.body.trim(),
      basis: 'event_record',
      occurredAt: ev.occurredAt,
      source: 'timeline_window',
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

export function timelineToRecallResponse(events: readonly TimelineEventLike[], maxItems: number): RecallResponseLike {
  return {
    items: timelineEventsToRecallItems(events, maxItems),
    recentUnextractedEvents: [],
    suppressedStaleMemoryIds: [],
  };
}

export function prependOpenTasksToBlock(
  baseBlock: string | null,
  openTasks: readonly OpenTaskSummary[],
  maxItems: number,
  maxChars: number,
): string | null {
  if (openTasks.length === 0) return baseBlock;
  const taskLines: string[] = [];
  for (const t of openTasks.slice(0, maxItems)) {
    const scopeTag = t.scopeId ? ` | ${t.scopeId}` : '';
    taskLines.push(`- (task:${t.id} [${t.status}${scopeTag} | ${t.updatedAt}]) ${t.title.replace(/\r?\n/g, ' ').trim()}`);
  }
  const section = [OPEN_TASKS_HEADER, ...taskLines].join('\n');
  if (!baseBlock) {
    const standalone = `${MEMORY_REFERENCE_HEADER}\n${section}`;
    return standalone.length <= maxChars ? standalone : `${MEMORY_REFERENCE_HEADER}\n${OPEN_TASKS_HEADER}\n${taskLines[0]}`.slice(0, maxChars);
  }
  if (baseBlock.startsWith(`${MEMORY_REFERENCE_HEADER}\n`)) {
    const rest = baseBlock.slice(MEMORY_REFERENCE_HEADER.length + 1);
    const merged = `${MEMORY_REFERENCE_HEADER}\n${section}\n${rest}`;
    if (merged.length <= maxChars) return merged;
    return `${MEMORY_REFERENCE_HEADER}\n${section}`.slice(0, maxChars);
  }
  const merged = `${MEMORY_REFERENCE_HEADER}\n${section}\n${baseBlock}`;
  return merged.length <= maxChars ? merged : `${MEMORY_REFERENCE_HEADER}\n${section}`.slice(0, maxChars);
}

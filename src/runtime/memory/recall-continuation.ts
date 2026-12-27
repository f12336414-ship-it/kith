import { MEMORY_REFERENCE_HEADER, type RecallItemLike, type RecallResponseLike, type SessionInjectState } from './memory-recall-format.js';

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

const RELATIVE_DATE_RE = /(?:上周|上星期|上礼拜|这周|本周|昨天|前天|今天|上个月|上月|最近\s*\d{1,2}\s*天|过去\s*\d{1,2}\s*天|近\s*\d{1,2}\s*天|\blast\s+week\b|\bthis\s+week\b|\byesterday\b|\btoday\b|\blast\s+month\b|\blast\s+\d{1,2}\s+days\b)/gi;
const LEADING_CONT_PREFIX_RE = /^(?:接着做|继续做|继续之前|接着之前|续做|帮我查一下|查一下|找一下|找出)\s*/i;
const EDGE_CLEAN_RE = /^[\s的,，、。:：]+|[\s,，、。?？!！]+$/g;

export function extractTopicWithoutRelativeDate(query: string): string {
  const stripped = query
    .trim()
    .replace(LEADING_CONT_PREFIX_RE, '')
    .replace(RELATIVE_DATE_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(EDGE_CLEAN_RE, '')
    .trim();
  return stripped;
}

export function shouldPreferTemporalWindow(query: string, now = new Date()): boolean {
  if (!resolveRelativeDateWindow(query, now)) return false;
  const leftover = query.replace(TEMPORAL_BOILERPLATE_RE, ' ').replace(/\s+/g, '');
  const chars = leftover.match(MEANINGFUL_CHAR_RE) ?? [];
  return chars.length === 0;
}

export function prioritizeItemsInWindow(
  items: readonly RecallItemLike[],
  win: RelativeDateWindow,
): RecallItemLike[] {
  const fromMs = Date.parse(win.fromIso);
  const toMs = Date.parse(win.toIso);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return [...items];
  const inWin: RecallItemLike[] = [];
  const outWin: RecallItemLike[] = [];
  for (const item of items) {
    const ms = item.occurredAt ? Date.parse(item.occurredAt) : NaN;
    if (Number.isFinite(ms) && ms >= fromMs && ms <= toMs) inWin.push(item);
    else outWin.push(item);
  }
  return [...inWin, ...outWin];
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

export function prepareOpenTasksSection(
  openTasks: readonly OpenTaskSummary[],
  opts: { maxItems: number; maxChars: number; state?: SessionInjectState },
): { section: string | null; addedKeys: string[] } {
  if (openTasks.length === 0 || opts.maxChars <= 0) return { section: null, addedKeys: [] };
  const taskLines: string[] = [];
  const addedKeys: string[] = [];
  for (const t of openTasks) {
    if (taskLines.length >= opts.maxItems) break;
    const key = `task:${t.id}@${t.status}@${t.updatedAt}`;
    if (opts.state?.injectedKeys.has(key)) continue;
    const scopeTag = t.scopeId ? ` | ${t.scopeId}` : '';
    const line = `- (task:${t.id} [${t.status}${scopeTag} | ${t.updatedAt}]) ${t.title.replace(/\r?\n/g, ' ').trim()}`;
    const candidateSection = [OPEN_TASKS_HEADER, ...taskLines, line].join('\n');
    if (`${MEMORY_REFERENCE_HEADER}\n${candidateSection}`.length > opts.maxChars) continue;
    taskLines.push(line);
    addedKeys.push(key);
  }
  if (taskLines.length === 0) return { section: null, addedKeys: [] };
  return { section: [OPEN_TASKS_HEADER, ...taskLines].join('\n'), addedKeys };
}

export function mergeTaskAndRecallBlocks(
  taskSection: string | null,
  recallBlock: string | null,
  maxChars: number,
): { text: string | null; includedTask: boolean; includedRecall: boolean } {
  if (!taskSection && !recallBlock) return { text: null, includedTask: false, includedRecall: false };
  if (!taskSection) return { text: recallBlock, includedTask: false, includedRecall: true };
  const standaloneTask = `${MEMORY_REFERENCE_HEADER}\n${taskSection}`;
  if (!recallBlock) {
    return standaloneTask.length <= maxChars
      ? { text: standaloneTask, includedTask: true, includedRecall: false }
      : { text: null, includedTask: false, includedRecall: false };
  }
  const rest = recallBlock.startsWith(`${MEMORY_REFERENCE_HEADER}\n`)
    ? recallBlock.slice(MEMORY_REFERENCE_HEADER.length + 1)
    : recallBlock;
  const merged = `${MEMORY_REFERENCE_HEADER}\n${taskSection}\n${rest}`;
  if (merged.length <= maxChars) {
    return { text: merged, includedTask: true, includedRecall: true };
  }
  return standaloneTask.length <= maxChars
    ? { text: standaloneTask, includedTask: true, includedRecall: false }
    : { text: null, includedTask: false, includedRecall: false };
}

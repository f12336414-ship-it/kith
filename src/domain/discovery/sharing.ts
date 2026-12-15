import type {
  DiscoveryDetail,
  DiscoveryFeedbackKind,
} from '../../contracts/discovery-types.js';

function zonedParts(date: Date, timezone?: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const tz = timezone?.trim() || 'Asia/Shanghai';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(date);
    const num = (type: string, fallback: number) => Number(parts.find((p) => p.type === type)?.value ?? fallback);
    const hour = num('hour', date.getHours()) % 24;
    return {
      year: num('year', date.getFullYear()), month: num('month', date.getMonth() + 1), day: num('day', date.getDate()),
      hour, minute: num('minute', date.getMinutes()), second: num('second', date.getSeconds()),
    };
  } catch {
    return {
      year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(),
      hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(),
    };
  }
}

function parseMinutes(hhmm: string, fallback: number): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isQuietHours(now: Date, startHHMM: string, endHHMM: string, timezone?: string): boolean {
  const start = parseMinutes(startHHMM, 22 * 60);
  const end = parseMinutes(endHHMM, 8 * 60);
  if (start === end) return false;
  const p = zonedParts(now, timezone);
  const current = p.hour * 60 + p.minute;
  return start > end ? current >= start || current < end : current >= start && current < end;
}

export function localDayStartIso(now: Date, timezone?: string): string {
  const p = zonedParts(now, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const offsetMs = asUtc - now.getTime();
  return new Date(Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0) - offsetMs).toISOString();
}

export function isShareCandidateReady(detail: DiscoveryDetail, score: number, minScore = 35): boolean {
  const d = detail.discovery;
  if (d.status === 'dismissed' || d.status === 'archived') return false;
  if (detail.items.length === 0 || score < minScore) return false;
  if (detail.deliveries.some((del) => del.destinationKind === 'main_chat' && del.revision === d.revision && del.status !== 'failed')) {
    return false;
  }
  return Boolean(d.shareEligible || d.facts.length > 0 || d.kithTake?.trim() || d.sourceCount >= 2);
}

export function formatDiscoveryShareCard(detail: DiscoveryDetail): {
  title: string;
  mainChatMarkdown: string;
  privateImBody: string;
} {
  const { discovery: d, items } = detail;
  const take = d.kithTake?.trim() || d.summary;
  const urls = items
    .map((i) => ({ label: i.source.toUpperCase(), url: i.canonicalUrl }))
    .filter((i): i is { label: string; url: string } => Boolean(i.url))
    .slice(0, 3);
  const factsText = d.facts.slice(0, 3).map((f) => `- ${f}`).join('\n');
  const qText = d.openQuestions.slice(0, 2).map((q) => `- 待核实：${q}`).join('\n');
  const linksMd = urls.map((u) => `[${u.label}](${u.url})`).join(' · ');
  const linksPlain = urls.map((u) => `${u.label}: ${u.url}`).join('\n');

  const mainLines = [
    `**发现一条值得关注的动态：${d.title}**`,
    take,
    ...(factsText ? ['**已核实依据**\n' + factsText] : []),
    ...(qText ? [qText] : []),
    ...(linksMd ? [`来源：${linksMd}`] : []),
    `[发现编号: ${d.id}] · 可直接回复：**继续挖** / **做成视频** / **收藏** / **多看这类** / **少看这类**`,
  ];
  const imLines = [
    take,
    ...(d.facts.length ? ['依据：' + d.facts.slice(0, 2).join('；')] : []),
    ...(linksPlain ? [linksPlain] : []),
    `发现编号: ${d.id}（回「继续挖 / 做成视频 / 多看这类 / 少看这类」）`,
  ];
  return {
    title: d.title.slice(0, 80),
    mainChatMarkdown: mainLines.join('\n\n'),
    privateImBody: imLines.join('\n').slice(0, 900),
  };
}

export function extractDiscoveryIdFromText(text: string): string | undefined {
  const m = /\b(disc_[a-z0-9-]{6,20})\b/i.exec(text);
  return m?.[1];
}

export function parseNaturalDiscoveryFeedback(text: string): { kind: DiscoveryFeedbackKind; note?: string } | null {
  const s = text.trim();
  if (!s) return null;
  if (/(?:屏蔽|拉黑|别看).{0,8}(?:来源|站点|源|仓库|这个号)|block_source/i.test(s)) return { kind: 'block_source', note: s.slice(0, 80) };
  if (/(?:少看|少推|别推|减少).{0,6}(?:这类|这种|类似|这个方向)/i.test(s)) return { kind: 'less', note: s.slice(0, 80) };
  if (/(?:多看|多推|继续推).{0,6}(?:这类|这种|类似|这个方向)/i.test(s)) return { kind: 'more', note: s.slice(0, 80) };
  if (/(?:继续挖|深挖|再研究|进一步查|查深一点)/i.test(s)) return { kind: 'dig_deeper', note: s.slice(0, 80) };
  if (/(?:做成视频|拍成视频|做一期|做抖音|拍一条)/i.test(s)) return { kind: 'make_video', note: s.slice(0, 80) };
  if (/(?:忽略这条|不感兴趣|跳过这条)/i.test(s)) return { kind: 'dismiss', note: s.slice(0, 80) };
  if (/^(?:收藏|存下来|先留着|mark|bookmark)/i.test(s) || /(?:加入收藏|帮我收藏)/i.test(s)) return { kind: 'bookmark', note: s.slice(0, 80) };
  return null;
}

export function isDiscoveryFollowupCue(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 260) return false;
  return Boolean(extractDiscoveryIdFromText(s))
    || /(?:它怎么|怎么识别|怎么实现|原理是什么|原链|原文|出处在哪|依据在哪|仓库在哪|地址在哪|实测结果|细节呢|哪个项目)/.test(s);
}

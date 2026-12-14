import type { ChatMessage } from '../contracts/types.js';

const CONSTRAINT_RE = /仅限|只写|只能|只允许|未经|不得|不允许|禁止|必须|不要|绝不|先确认|一律|统一用|默认用|以后都|never\b|must\b|only\b|do not\b|don't\b/i;
const ASSIGN_RULE_RE = /^[\u4e00-\u9fffA-Za-z0-9_-]{2,}(?:统一|默认|必须|一律|都)?用[^\s，。,.;；、]{1,10}$/i;
const REVISION_RE = /改用|改为|改成|换成|换用|作废|废弃|取消|不再|推翻|撤回|覆盖(?:掉|了)?(?:旧|原|之前|前面|上述|该|此)?(?:约定|规则|约束)|旧约定|旧规则|原约定|原规则|不用.*改|instead\b|override\s+(?:the\s+)?(?:previous|old|earlier|former|rule)|supersede|revoke|no longer/i;
const REPLACEMENT_RE = /改用|改为|改成|换成|换用|以后|必须|只|仅|一律|统一|默认|instead\b|use\b|no longer/i;
const GLOBAL_REVOKE_RE = /(?:旧约定|旧规则|原约定|原规则|之前.{0,8}(?:约定|规则|约束)|前面.{0,8}(?:约定|规则|约束)|(?:全部|所有)(?:约定|规则|约束)).{0,8}(?:作废|废弃|取消|推翻|撤回|覆盖)|(?:作废|废弃|推翻|撤回).{0,6}(?:全部|所有|上述)?(?:旧约定|旧规则|原约定|原规则)|(?:earlier|previous|former)\s+rules?\b.{0,12}(?:override|supersede|revoke)|(?:override|supersede|revoke)\s+(?:all|previous|old|earlier|former)\s+rules?/i;
const AMBIGUOUS_REF_RE = /旧约定|旧规则|原约定|原规则|前面|上述|那个|这个|它|前者|后者|earlier|previous|former|that rule|old rule|改用[^\s，。,.;；]{1,4}(?:$|[，。,.;；])/i;
const PURE_REVOKE_RE = /^(?:(?:把|将)?(?:之前的?|原来的?|刚才的?|上述)?(?:旧约定|旧规则|原约定|原规则|规定|约定|规则|限制|约束)(?:全部|都)?(?:作废|废弃|取消|撤回|推翻)[，。,.\s]*)+$/i;

const TOPIC_STOP_WORDS = new Set([
  '必须', '不要', '不得', '禁止', '只能', '只写', '只允许', '未经', '不允许', '绝不', '先确认',
  '改用', '改为', '改成', '换成', '换用', '作废', '废弃', '取消', '不再', '推翻', '撤回',
  '约定', '规则', '规定', '限制', '约束', '旧约', '旧规', '原约', '原规', '以后', '现在', '之前',
  '一律', '统一', '默认', '同时', '或者', '并且', '以及',
  'must', 'never', 'only', 'rule', 'use', 'instead', 'override', 'revoke',
]);

const GENERIC_TOPIC_WORDS = new Set([
  '模板', '格式', '方式', '方案', '版本', '风格', '类型', '标准', '要求', '内容', '文件', '文档', '输出', '样式',
  '甲模', '乙模', '用甲', '用乙', 'template', 'format', 'style', 'version',
]);

interface ParsedConstraint {
  msgId?: string;
  body: string;
  raw: string;
}

function parseConstraint(entry: string): ParsedConstraint {
  const match = /^\[msg:([^\]]+)\]\s*(.+)$/.exec(entry.trim());
  if (!match) return { body: entry.trim(), raw: entry.trim() };
  const body = match[2]
    .replace(/\s*\((?:指代不清时|存在多条旧约定)[^)]+\)\s*$/, '')
    .trim();
  return { msgId: match[1].trim(), body, raw: entry.trim() };
}

function formatConstraint(msgId: string, body: string, multiAmbiguous = false): string {
  const clean = body.replace(/\s+/g, ' ').trim().slice(0, 160);
  const hint = multiAmbiguous
    ? ` (存在多条旧约定且指代未明确，请用 kith_context_expand 查 msg:${msgId} 原文或向用户确认)`
    : AMBIGUOUS_REF_RE.test(clean)
      ? ` (指代不清时用 kith_context_expand 查 msg:${msgId} 原文)`
      : '';
  return `[msg:${msgId}] ${clean}${hint}`;
}

function extractSpecificTopics(text: string): Set<string> {
  const clean = text.replace(/\s+/g, ' ').trim().toLowerCase();
  const out = new Set<string>();
  const skip = (tok: string) => TOPIC_STOP_WORDS.has(tok) || GENERIC_TOPIC_WORDS.has(tok);
  for (const m of clean.matchAll(/[a-z0-9_-]{2,}/g)) {
    if (!skip(m[0])) out.add(m[0]);
  }
  const stripped = clean.replace(/(?:必须|不要|不得|禁止|只能|只写|改用|改为|改成|换成|作废|取消|不再|旧约定|旧规则|模板|格式|统一|默认|一律)/g, ' ');
  for (const seg of stripped.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const s = seg[0];
    if (s.length <= 4 && !skip(s)) out.add(s);
    for (let i = 0; i <= s.length - 2; i += 1) {
      const gram = s.slice(i, i + 2);
      if (!skip(gram)) out.add(gram);
    }
  }
  return out;
}

function splitRuleClauses(clean: string): string[] {
  const parts = clean.split(/[、；;。\n，,]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return [clean];
  const concreteRules = parts.filter((p) => (CONSTRAINT_RE.test(p) || ASSIGN_RULE_RE.test(p)) && !PURE_REVOKE_RE.test(p));
  return concreteRules.length >= 2 ? concreteRules : [clean];
}

function evictSuperseded(
  active: ParsedConstraint[],
  text: string,
  evictedIds: Set<string>,
  evictedBodies: Map<string, Set<string>>
): { next: ParsedConstraint[]; ambiguous: boolean } {
  if (active.length === 0) return { next: active, ambiguous: false };
  const revTopics = extractSpecificTopics(text);
  const recordEvicted = (item: ParsedConstraint) => {
    if (item.msgId) {
      evictedIds.add(item.msgId);
      const set = evictedBodies.get(item.msgId) ?? new Set<string>();
      set.add(item.body);
      evictedBodies.set(item.msgId, set);
    } else {
      const set = evictedBodies.get('*') ?? new Set<string>();
      set.add(item.body);
      evictedBodies.set('*', set);
    }
  };

  if (active.length === 1) {
    const itemTopics = extractSpecificTopics(active[0].body);
    const overlaps = [...revTopics].some((t) => itemTopics.has(t));
    if (!overlaps && !GLOBAL_REVOKE_RE.test(text)) return { next: active, ambiguous: false };
    recordEvicted(active[0]);
    return { next: [], ambiguous: false };
  }

  const itemTopicsList = active.map((c) => extractSpecificTopics(c.body));
  const df = new Map<string, number>();
  for (const set of itemTopicsList) {
    for (const tok of set) df.set(tok, (df.get(tok) ?? 0) + 1);
  }

  const scores = itemTopicsList.map((set) => {
    let score = 0;
    for (const tok of revTopics) {
      if (set.has(tok) && (df.get(tok) ?? 0) < active.length) score += 1;
    }
    return score;
  });
  const maxScore = Math.max(...scores);
  if (maxScore <= 0) {
    return { next: active, ambiguous: GLOBAL_REVOKE_RE.test(text) };
  }
  const matched = new Set<number>();
  for (let i = 0; i < scores.length; i += 1) {
    if (scores[i] === maxScore) matched.add(i);
  }
  const next = active.filter((item, idx) => {
    if (!matched.has(idx)) return true;
    recordEvicted(item);
    return false;
  });
  return { next, ambiguous: false };
}

function applyMessages(
  initial: readonly string[],
  messages: readonly ChatMessage[]
): { list: ParsedConstraint[]; supersededIds: Set<string>; evictedBodies: Map<string, Set<string>> } {
  let active = initial.map(parseConstraint).filter((c) => Boolean(c.body));
  const evictedIds = new Set<string>();
  const evictedBodies = new Map<string, Set<string>>();

  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const clean = msg.content.replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    for (const clause of splitRuleClauses(clean)) {
      const isRev = REVISION_RE.test(clause);
      const isRule = CONSTRAINT_RE.test(clause) || ASSIGN_RULE_RE.test(clause);
      if (!isRev && !isRule) continue;

      let ambiguous = false;
      if (isRev) {
        const res = evictSuperseded(active, clause, evictedIds, evictedBodies);
        active = res.next;
        ambiguous = res.ambiguous;
      }
      const introducesNewRule = isRule || (isRev && REPLACEMENT_RE.test(clause) && !PURE_REVOKE_RE.test(clause));
      if (!introducesNewRule) continue;

      active = active.filter((item) => !(item.msgId === msg.id && item.body === clause));
      active.push({ msgId: msg.id, body: clause, raw: formatConstraint(msg.id, clause, ambiguous) });
    }
  }

  const remainingMsgIds = new Set(active.map((a) => a.msgId).filter((x): x is string => Boolean(x)));
  const supersededIds = new Set([...evictedIds].filter((id) => !remainingMsgIds.has(id)));
  return { list: active.slice(-8), supersededIds, evictedBodies };
}

export function mergeActiveConstraints(
  existing: readonly string[],
  olderMessages: readonly ChatMessage[]
): { constraints: string[]; supersededMessageIds: string[]; rewrittenBodies: Map<string, string>; evictedBodies: Map<string, Set<string>> } {
  const { list, supersededIds, evictedBodies } = applyMessages(existing, olderMessages);
  const rewrittenBodies = new Map<string, string>();
  const byId = new Map<string, string[]>();
  for (const item of list) {
    if (!item.msgId) continue;
    const arr = byId.get(item.msgId) ?? [];
    arr.push(item.body);
    byId.set(item.msgId, arr);
  }
  for (const m of olderMessages) {
    const surviving = byId.get(m.id);
    if (!surviving) continue;
    const joined = surviving.join('、');
    if (joined.length < m.content.replace(/\s+/g, ' ').trim().length) {
      rewrittenBodies.set(m.id, `${joined} (部分旧条款已更新)`);
    }
  }
  return {
    constraints: list.map((c) => c.raw),
    supersededMessageIds: [...supersededIds],
    rewrittenBodies,
    evictedBodies,
  };
}

export function filterActiveConstraints(
  savedConstraints: readonly string[],
  recentMessages: readonly ChatMessage[]
): { constraints: string[]; supersededIds: Set<string>; evictedBodies: Map<string, Set<string>> } {
  if (savedConstraints.length === 0) return { constraints: [], supersededIds: new Set(), evictedBodies: new Map() };
  const { list, supersededIds, evictedBodies } = applyMessages(savedConstraints, recentMessages);
  const survivingSavedIds = new Set(list.map((c) => c.msgId).filter(Boolean));
  const constraints = savedConstraints.filter((entry) => {
    const id = parseConstraint(entry).msgId;
    return !id || survivingSavedIds.has(id) || !supersededIds.has(id);
  });
  return { constraints, supersededIds, evictedBodies };
}

export function stripSupersededSummaryLines(
  summaryText: string,
  supersededIds: ReadonlySet<string>,
  evictedBodies?: ReadonlyMap<string, ReadonlySet<string>>
): string {
  if (!summaryText.trim() || (supersededIds.size === 0 && (!evictedBodies || evictedBodies.size === 0))) return summaryText;
  const allBodies = [...new Set([...(evictedBodies?.values() ?? [])].flatMap((s) => [...s]))].filter((b) => b.length >= 2);
  const lines = summaryText.split(/\r?\n/);
  const out: string[] = [];
  for (const rawLine of lines) {
    let line = rawLine;
    let dropped = false;
    for (const id of supersededIds) {
      if (line.includes(`[${id} |`)) { dropped = true; break; }
    }
    if (dropped) continue;
    for (const body of allBodies) {
      if (!line.includes(body)) continue;
      const esc = body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      line = line.replace(
        new RegExp(`(?:([、，,；;])\\s*)?${esc}(?:\\s*([、，,；;]))?`, 'g'),
        (_m, left: string | undefined, right: string | undefined) => (left && right ? left : '')
      ).replace(/^(\s*-\s*\[[^\]]+\])\s*[、，,；;]+\s*/, '$1 ').replace(/[、，,；;\s]+$/, '').trim();
    }
    if (!line || /^-\s*\[[^\]]+\]\s*$/.test(line) || /^更早背景摘录:\s*$/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

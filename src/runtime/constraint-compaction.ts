import type { ChatMessage } from '../contracts/types.js';

const CONSTRAINT_RE = /仅限|只写|只能|只允许|未经|不得|不允许|禁止|必须|不要|绝不|先确认|一律|统一用|默认用|以后都|never\b|must\b|only\b|do not\b|don't\b/i;
const REVISION_RE = /改用|改为|改成|换成|换用|作废|废弃|取消|不再|推翻|撤回|覆盖|旧约定|旧规则|原约定|原规则|instead\b|override|supersede|revoke|no longer/i;
const REPLACEMENT_RE = /改用|改为|改成|换成|换用|以后|必须|只|仅|一律|统一|默认|instead\b|use\b|no longer/i;
const GLOBAL_REVOKE_RE = /旧约定|旧规则|原约定|原规则|作废|废弃|推翻|撤回|覆盖|earlier|previous|former|supersede|override|revoke/i;
const AMBIGUOUS_REF_RE = /旧约定|旧规则|原约定|原规则|前面|上述|那个|这个|它|前者|后者|earlier|previous|former|that rule|old rule|改用[^\s，。,.;；]{1,4}(?:$|[，。,.;；])/i;
const PURE_REVOKE_RE = /^(?:(?:把|将)?(?:之前的?|原来的?|刚才的?|上述)?(?:旧约定|旧规则|原约定|原规则|规定|约定|规则|限制|约束)(?:全部|都)?(?:作废|废弃|取消|撤回|推翻)[，。,.\s]*)+$/i;

const TOPIC_STOP_WORDS = new Set([
  '必须', '不要', '不得', '禁止', '只能', '只写', '只允许', '未经', '不允许', '绝不', '先确认',
  '改用', '改为', '改成', '换成', '换用', '作废', '废弃', '取消', '不再', '推翻', '撤回', '覆盖',
  '约定', '规则', '规定', '限制', '约束', '旧约', '旧规', '原约', '原规', '以后', '现在', '之前',
  '一律', '统一', '默认', 'must', 'never', 'only', 'rule', 'use', 'instead', 'override',
]);

interface ParsedConstraint {
  msgId?: string;
  body: string;
  raw: string;
}

function parseConstraint(entry: string): ParsedConstraint {
  const match = /^\[msg:([^\]]+)\]\s*(.+)$/.exec(entry.trim());
  if (!match) return { body: entry.trim(), raw: entry.trim() };
  const body = match[2].replace(/\s*\(指代不清时用 kith_context_expand 查 msg:[^)]+\)\s*$/, '').trim();
  return { msgId: match[1].trim(), body, raw: entry.trim() };
}

function formatConstraint(msgId: string, body: string): string {
  const clean = body.replace(/\s+/g, ' ').trim().slice(0, 160);
  const hint = AMBIGUOUS_REF_RE.test(clean) ? ` (指代不清时用 kith_context_expand 查 msg:${msgId} 原文)` : '';
  return `[msg:${msgId}] ${clean}${hint}`;
}

function extractTopics(text: string): Set<string> {
  const clean = text.replace(/\s+/g, ' ').trim().toLowerCase();
  const out = new Set<string>();
  for (const m of clean.matchAll(/[a-z0-9_-]{2,}/g)) {
    if (!TOPIC_STOP_WORDS.has(m[0])) out.add(m[0]);
  }
  for (const seg of clean.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const s = seg[0];
    for (let i = 0; i <= s.length - 2; i += 1) {
      const gram = s.slice(i, i + 2);
      if (!TOPIC_STOP_WORDS.has(gram)) out.add(gram);
    }
  }
  return out;
}

function evictSuperseded(active: ParsedConstraint[], text: string, supersededIds: Set<string>): ParsedConstraint[] {
  if (active.length === 0) return active;
  const revTopics = extractTopics(text);
  const matched = new Set<number>();
  for (let i = 0; i < active.length; i += 1) {
    const itemTopics = extractTopics(active[i].body);
    for (const tok of revTopics) {
      if (itemTopics.has(tok)) { matched.add(i); break; }
    }
  }
  if (matched.size === 0 && GLOBAL_REVOKE_RE.test(text)) {
    matched.add(active.length - 1);
  }
  if (matched.size === 0) return active;
  return active.filter((item, idx) => {
    if (!matched.has(idx)) return true;
    if (item.msgId) supersededIds.add(item.msgId);
    return false;
  });
}

function applyMessages(initial: readonly string[], messages: readonly ChatMessage[]): { list: ParsedConstraint[]; supersededIds: Set<string> } {
  let active = initial.map(parseConstraint).filter((c) => Boolean(c.body));
  const supersededIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const clean = msg.content.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const isRev = REVISION_RE.test(clean);
    const isRule = CONSTRAINT_RE.test(clean);
    if (!isRev && !isRule) continue;

    if (isRev) active = evictSuperseded(active, clean, supersededIds);
    const introducesNewRule = isRule || (isRev && REPLACEMENT_RE.test(clean) && !PURE_REVOKE_RE.test(clean));
    if (!introducesNewRule) continue;

    active = active.filter((item) => item.msgId !== msg.id && item.body !== clean);
    active.push({ msgId: msg.id, body: clean, raw: formatConstraint(msg.id, clean) });
  }
  return { list: active.slice(-6), supersededIds };
}

export function mergeActiveConstraints(
  existing: readonly string[],
  olderMessages: readonly ChatMessage[]
): { constraints: string[]; supersededMessageIds: string[] } {
  const { list, supersededIds } = applyMessages(existing, olderMessages);
  return {
    constraints: list.map((c) => c.raw),
    supersededMessageIds: [...supersededIds],
  };
}

export function filterActiveConstraints(
  savedConstraints: readonly string[],
  recentMessages: readonly ChatMessage[]
): { constraints: string[]; supersededIds: Set<string> } {
  if (savedConstraints.length === 0) return { constraints: [], supersededIds: new Set() };
  const { supersededIds } = applyMessages(savedConstraints, recentMessages);
  if (supersededIds.size === 0) return { constraints: [...savedConstraints], supersededIds };
  const constraints = savedConstraints.filter((entry) => {
    const id = parseConstraint(entry).msgId;
    return !id || !supersededIds.has(id);
  });
  return { constraints, supersededIds };
}

export function stripSupersededSummaryLines(summaryText: string, supersededIds: ReadonlySet<string>): string {
  if (!summaryText.trim() || supersededIds.size === 0) return summaryText;
  const lines = summaryText.split(/\r?\n/);
  const filtered = lines.filter((line) => {
    for (const id of supersededIds) {
      if (line.includes(`[${id} |`)) return false;
    }
    return true;
  });
  return filtered.join('\n').trim();
}

import { classifyClauseModality, isNonCommittedStatement, splitSentences, splitSubClauses } from './cognition-classifier.js';
import type { ConstraintActionCategory, ConstraintEnforcement } from './types.js';

const DIRECTIVE_CUE_RE = /(?:以后|今后|从此|从现在起|不要|别再|别发|禁止|严禁|不准|不得|不允许|不可以|不能|不许|不可|不让|不行|切勿|勿|必须|务必|一律|先审|先确认|改为|改成|取消|暂停|停止|不再|永远不|允许|恢复允许|可以自动|可以发|\b(?:never|do\s+not|don't|cannot|can't|must\s+not|not\s+allowed|forbid|prohibit|disable|disallow|always|allow)\b)/i;

const RESTRICTIVE_RE = /(?:不要|别再|别发|禁止|严禁|不准|不得|不允许|不可以|不能|不许|不可|不让|不行|不再|永远不|切勿|勿|取消|暂停|停止|先审|必须先|先确认|人工确认|让我确认|\b(?:never|do\s+not|don't|cannot|can't|must\s+not|not\s+allowed|forbid|prohibit|disable|disallow|confirm\s+before)\b)/i;

const PERMISSIVE_RE = /(?:允许|恢复允许|可以|直接|自动|开启|放行|\b(?:allow|auto|enable|permit)\b)/i;

const NEGATION_RE = /(?:禁止|不要|别再|别发|严禁|不得|不准|不允许|不可以|不能|不许|不可|不让|不行|不再|永远不|切勿|勿|先审|先确认|人工确认|\b(?:never|do\s+not|don't|cannot|can't|must\s+not|not\s+allowed|forbid|prohibit|disable|disallow)\b)/i;

const AMBIGUOUS_DIRECTIVE_RE = /(?:也许|可能|好像|似乎|大概|不确定|暂定|考虑一下|回头再看|看情况|\b(?:maybe|might|perhaps|unsure|possibly)\b)/i;

const AUTO_GATE_RE = /(?:不要自动|不允许自动|不可以自动|不能自动|不许自动|不可自动|别自动|别直接|不要直接|不允许直接|不可以直接|不能直接|先审|先确认|让我确认|需确认|人工确认|不要无人值守|\b(?:no\s+auto|not\s+auto|confirm\s+before|ask\s+first|manual)\b)/i;
const HARD_BAN_RE = /(?:严禁|永远不要|永远不|彻底禁止|一律禁止|绝对不准|禁止发布|禁止发帖|禁止发送|禁止删除|禁止外发|禁止执行|\b(?:strictly\s+forbid|never\s+publish|ban)\b)/i;
const GLOBAL_SCOPE_RE = /(?:所有平台|全部平台|所有工位|全部工位|所有渠道|全部渠道|全局|一律|任何平台|\ball\s+platforms\b|\bglobally\b)/i;

const STOP_BIGRAMS = new Set([
  '以后', '今后', '从此', '从现', '现在', '在起', '不要', '别再', '禁止', '严禁',
  '不准', '不得', '必须', '务必', '一律', '改为', '改成', '不再', '永远', '远不',
  '允许', '恢复', '可以', '直接', '一下', '这个', '那个', '就是', '策略', '设置',
  '规则', '要求', '注意', '记得', '默认', '所有', '平台', '请把', '帮我', '目前',
  '除了', '其他', '其余', '全部', '工位', '渠道',
]);

const STOP_ASCII = new Set(['the', 'and', 'for', 'not', 'don', 'must', 'all', 'now', 'from', 'with', 'this', 'that', 'except']);

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_-]*/gi;
const ASCII_ALIAS_RE = /^[a-z0-9_-]+$/i;

export const PLATFORM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  x: ['x', 'twitter', '推特', '推文'],
  csdn: ['csdn'],
  cnblogs: ['cnblogs', '博客园'],
  juejin: ['juejin', '掘金'],
  douyin: ['douyin', '抖音'],
  zhihu: ['zhihu', '知乎'],
  email: ['email', 'mail', '邮件', '邮箱', '发信'],
  github: ['github'],
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function textMentionsAlias(text: string, alias: string): boolean {
  const clean = alias.trim().toLowerCase();
  if (!clean) return false;
  const lower = text.toLowerCase();
  if (ASCII_ALIAS_RE.test(clean)) {
    const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(clean)}(?![a-z0-9_])`, 'i');
    return re.test(lower);
  }
  return lower.includes(clean);
}

export function isGlobalScopeStatement(text: string): boolean {
  return GLOBAL_SCOPE_RE.test(text);
}

export function splitExclusionClause(text: string): { excludedText: string | null; mainText: string } {
  const zh = /除了?([^，,。；;！!\n]+?)(?:之外|以外|外)?\s*(?=[，,。；;！!\n]|其他|其余|别|都|$)/i.exec(text);
  if (zh) {
    const excludedText = zh[1].trim();
    const mainText = (text.slice(0, zh.index) + ' ' + text.slice(zh.index + zh[0].length)).trim();
    return { excludedText: excludedText || null, mainText: mainText || text };
  }
  const en = /\bexcept(?:\s+for)?\s+([^,.;!\n]+)/i.exec(text);
  if (en) {
    const excludedText = en[1].trim();
    const mainText = (text.slice(0, en.index) + ' ' + text.slice(en.index + en[0].length)).trim();
    return { excludedText: excludedText || null, mainText: mainText || text };
  }
  return { excludedText: null, mainText: text };
}

export function classifyActionCategory(text: string): ConstraintActionCategory {
  if (/草稿|存草稿|\bdraft\b/i.test(text) && !/发布|发文|发帖|发表|\bpublish\b/i.test(text)) return 'draft';
  if (/邮件|邮箱|发信|\b(?:email|mail)\b/i.test(text)) return 'mail';
  if (/删除|删稿|删文|删帖|清空|\b(?:delete|remove|purge|wipe)\b/i.test(text)) return 'delete';
  if (/沙箱|执行脚本|跑脚本|\bsandbox\b/i.test(text)) return 'sandbox';
  if (/回复|评论|\b(?:reply|comment)\b/i.test(text)) return 'reply';
  if (/发布|发文|发帖|推送|公开|发表|群发|\b(?:publish|post)\b/i.test(text)) return 'publish';
  if (/外发|投放|流量券|线上写入|写线上|\bexternal\b/i.test(text)) return 'external_write';
  if (/草稿|\bdraft\b/i.test(text)) return 'draft';
  return 'general';
}

export function classifyEnforcement(text: string, polarity: 'forbid' | 'allow'): ConstraintEnforcement {
  if (polarity === 'allow') return 'allow';
  if (AUTO_GATE_RE.test(text)) return 'require_approval';
  if (HARD_BAN_RE.test(text)) return 'forbid';
  return 'forbid';
}

export function isDirectiveEvent(kind: string, body: string): boolean {
  if (kind === 'constraint' || kind === 'decision') return true;
  if (kind !== 'user_message' && kind !== 'chat.user') return false;
  if (!DIRECTIVE_CUE_RE.test(body)) return false;
  for (const sentence of splitSentences(body)) {
    if (!DIRECTIVE_CUE_RE.test(sentence)) continue;
    const parts = splitSubClauses(sentence);
    const hasCommittedClause = parts.some((p) => DIRECTIVE_CUE_RE.test(p) && !isNonCommittedStatement(p) && classifyClauseModality(p) !== 'rejected');
    if (hasCommittedClause) return true;
  }
  return false;
}

export function isRestrictiveDirective(body: string): boolean {
  return RESTRICTIVE_RE.test(body);
}

export function isPermissiveStatement(text: string): boolean {
  return PERMISSIVE_RE.test(text) && !NEGATION_RE.test(text);
}

/**
 * Unified negation-first directive polarity resolver.
 * - Non-committed clauses (hypothetical/question/quoted/tentative/rejected) are ignored.
 * - Any restrictive/negation cue strictly outranks permissive cues.
 * - Ambiguous/hedged statements return null so existing constraints are never relaxed.
 */
export function resolveDirectivePolarity(body: string): 'forbid' | 'allow' | null {
  let sawPermissive = false;
  let sawAmbiguous = false;
  for (const sentence of splitSentences(body)) {
    const parts = splitSubClauses(sentence);
    const clauses = parts.length > 0 ? parts : [sentence];
    for (const clause of clauses) {
      if (isNonCommittedStatement(clause) || classifyClauseModality(clause) !== 'committed') continue;
      if (RESTRICTIVE_RE.test(clause) || NEGATION_RE.test(clause)) return 'forbid';
      if (PERMISSIVE_RE.test(clause)) {
        if (AMBIGUOUS_DIRECTIVE_RE.test(clause)) sawAmbiguous = true;
        else sawPermissive = true;
      }
    }
  }
  if (!sawPermissive || sawAmbiguous) return null;
  if (RESTRICTIVE_RE.test(body) || NEGATION_RE.test(body)) {
    // Defense-in-depth: never emit 'allow' if any un-excluded negation cue exists in the same directive body.
    return sawPermissive ? null : 'forbid';
  }
  return 'allow';
}

export function extractTopicTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(ASCII_TOKEN_RE)) {
    const tok = match[0];
    if (tok.length >= 1 && !STOP_ASCII.has(tok) && (tok.length >= 2 || tok === 'x')) out.add(tok);
  }
  for (const match of lower.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bg = chars[i] + chars[i + 1];
      if (!STOP_BIGRAMS.has(bg)) out.add(bg);
    }
  }
  return out;
}

export function hasTopicOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const tok of a) {
    if (b.has(tok)) return true;
  }
  return false;
}

export function scopesCompatible(directiveWorkId: string | undefined | null, memoryScope: string): boolean {
  if (!directiveWorkId || directiveWorkId === 'global' || memoryScope === 'global') return true;
  return directiveWorkId === memoryScope;
}

export function directiveConflictsWithMemory(
  directiveBody: string,
  directiveWorkId: string | undefined | null,
  directiveSeq: number,
  memory: { subject: string; value: string; appliesTo: string; seq: number }
): boolean {
  if (directiveSeq <= memory.seq) return false;
  if (!scopesCompatible(directiveWorkId, memory.appliesTo)) return false;
  if (!isRestrictiveDirective(directiveBody)) return false;
  if (!isPermissiveStatement(`${memory.subject} ${memory.value}`)) return false;
  const dirTokens = extractTopicTokens(directiveBody);
  const memTokens = extractTopicTokens(`${memory.subject} ${memory.value}`);
  return hasTopicOverlap(dirTokens, memTokens);
}

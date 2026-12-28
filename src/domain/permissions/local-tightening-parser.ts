import type {
  LocalExecutionConstraintEffect,
  MemoryConstraintActionCategory,
} from '../../contracts/memory-constraints.js';
import { mailDirectiveEffect } from './mail-directive.js';
import { PLATFORM_ALIASES } from '../../contracts/platform-aliases.js';

export interface KnownWorkstreamHint {
  slug: string;
  workId?: string;
  title?: string;
  platforms?: readonly string[];
}

export interface ParsedLocalTightening {
  scopeKey: string;
  actionKey: MemoryConstraintActionCategory;
  effect: LocalExecutionConstraintEffect;
  sourceText: string;
}

const QUESTION_RE = /[?？]$|(?:吗|么|呢)[?？。！!]*$|(?:是否|能不能|可不可以|要不要|是不是|能否|行不行)/;
const HYPOTHETICAL_RE = /^(?:如果|假如|假设|要是|万一|倘若|if\b|suppose\b|what\s+if\b)/i;
const QUOTED_SPEECH_RE = /(?:他说|她说|别人说|引用|例如|比如|举例|示例|quote|example)\s*[:：]?\s*[「“"']/i;
const HEDGED_RE = /(?:也许|可能|好像|似乎|大概|不确定|暂定|考虑一下|回头再看|看情况|\b(?:maybe|might|perhaps|unsure|possibly)\b)/i;

const AUTO_GATE_RE = /(?:(?:不要|禁止|严禁|不允许|不可以|不能|不许|不可|不得|不准|别|不再|停止|取消|关闭)自动|(?:不要|禁止|严禁|不允许|不可以|不能|别)直接|先审|先确认|让我确认|需确认|需要确认|人工确认|审批后|确认后再|不要无人值守|\b(?:no\s+auto|not\s+auto|never\s+auto|forbid\s+auto|disable\s+auto|don't\s+auto|do\s+not\s+auto|confirm\s+before|ask\s+before|ask\s+first|require\s+approval|manual\s+approval)\b)/i;
const HARD_TIGHTEN_RE = /(?:严禁|禁止|绝不|永远不要|永远不|不得|不准|不允许|不可以|不能|不许|不可|不让|切勿|勿|不要|别再|停止|暂停|取消|不再|\b(?:forbid|prohibit|ban|disallow|never|must\s+not|not\s+allowed|do\s+not|don't|cannot|can't)\b)/i;
const GLOBAL_SCOPE_RE = /(?:所有平台|全部平台|所有工位|全部工位|所有渠道|全部渠道|全局|一律|任何平台|\ball\s+platforms\b|\bglobally\b)/i;

const ASCII_ALIAS_RE = /^[a-z0-9_-]+$/i;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsAlias(text: string, alias: string): boolean {
  const clean = alias.trim().toLowerCase();
  if (!clean) return false;
  const lower = text.toLowerCase();
  if (ASCII_ALIAS_RE.test(clean)) {
    return new RegExp(`(?<![a-z0-9_])${escapeRegExp(clean)}(?![a-z0-9_])`, 'i').test(lower);
  }
  return lower.includes(clean);
}

function splitExclusionClause(text: string): { excludedText: string | null; mainText: string } {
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

function classifyActionCategory(text: string): MemoryConstraintActionCategory | null {
  if (/草稿|存草稿|\bdraft\b/i.test(text) && !/发布|发文|发帖|发表|\bpublish\b/i.test(text)) return 'draft';
  if (/邮件|邮箱|发信|\b(?:email|mail)\b/i.test(text)) return 'mail';
  if (/删除|删稿|删文|删帖|清空|\b(?:delete|remove|purge|wipe)\b/i.test(text)) return 'delete';
  if (/沙箱|执行脚本|跑脚本|\bsandbox\b/i.test(text)) return 'sandbox';
  if (/回复|评论|\b(?:reply|comment)\b/i.test(text)) return 'reply';
  if (/发布|发文|发帖|推送|公开|发表|群发|\b(?:publish|post|tweet)\b/i.test(text)) return 'publish';
  if (/外发|投放|流量券|线上写入|写线上|\bexternal\b/i.test(text)) return 'external_write';
  if (/草稿|\bdraft\b/i.test(text)) return 'draft';
  return null;
}

function matchExplicitScopes(fragment: string, knownWorkstreams?: readonly KnownWorkstreamHint[]): string[] {
  const matched = new Set<string>();
  const matchedPlatforms = new Set<string>();

  for (const ws of knownWorkstreams ?? []) {
    const slug = ws.slug.trim().toLowerCase();
    if (!slug) continue;
    const aliases = new Set<string>([slug, `ws:${slug}`]);
    if (ws.workId?.trim()) aliases.add(ws.workId.trim().toLowerCase());
    if (ws.title?.trim() && ws.title.trim().length >= 2) aliases.add(ws.title.trim().toLowerCase());
    const hitDirect = [...aliases].some((a) => textMentionsAlias(fragment, a));
    let hitPlatform = false;
    for (const [plat, platAliases] of Object.entries(PLATFORM_ALIASES)) {
      const wsHasPlat = slug === plat || slug.startsWith(`${plat}-`) || slug.startsWith(`${plat}_`)
        || Boolean(ws.platforms?.some((p) => p.toLowerCase() === plat));
      if (!wsHasPlat) continue;
      if (platAliases.some((a) => textMentionsAlias(fragment, a))) {
        matchedPlatforms.add(plat);
        hitPlatform = true;
      }
    }
    if (hitDirect || hitPlatform) matched.add(`ws:${slug}`);
  }

  for (const [plat, aliases] of Object.entries(PLATFORM_ALIASES)) {
    if (matchedPlatforms.has(plat)) continue;
    if (aliases.some((a) => textMentionsAlias(fragment, a))) matched.add(plat);
  }
  return [...matched];
}

function resolveScopeKeys(
  clause: string,
  defaultScopeId?: string,
  knownWorkstreams?: readonly KnownWorkstreamHint[],
): string[] {
  const { excludedText, mainText } = splitExclusionClause(clause);
  const excluded = excludedText ? matchExplicitScopes(excludedText, knownWorkstreams) : [];
  const excludedSet = new Set(excluded);
  const explicitInMain = matchExplicitScopes(mainText, knownWorkstreams).filter((s) => !excludedSet.has(s));

  if (excluded.length > 0) {
    if (explicitInMain.length > 0 && !GLOBAL_SCOPE_RE.test(mainText) && !/其他|其余/.test(mainText)) {
      return explicitInMain;
    }
    return [`global!${excluded.join(',')}`];
  }
  if (GLOBAL_SCOPE_RE.test(mainText)) return ['global'];
  if (explicitInMain.length > 0) return explicitInMain;
  const scope = defaultScopeId?.trim();
  if (scope && scope.startsWith('ws:') && scope !== 'ws:discovery') return [scope];
  return ['global'];
}

function isNonCommittedClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return true;
  if (QUESTION_RE.test(trimmed)) return true;
  if (HYPOTHETICAL_RE.test(trimmed)) return true;
  if (QUOTED_SPEECH_RE.test(trimmed)) return true;
  if (HEDGED_RE.test(trimmed)) return true;
  return false;
}

/**
 * Tightening-only natural-language parser for verified human chat turns.
 * Emits ONLY 'forbid' or 'ask' directives; NEVER emits relaxations or 'allow'.
 */
export function parseLocalTighteningDirectives(
  text: string,
  opts?: { defaultScopeId?: string; knownWorkstreams?: readonly KnownWorkstreamHint[] },
): ParsedLocalTightening[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  const sentences = cleaned.split(/[。；;！!\r\n]+/).map((s) => s.trim()).filter(Boolean);
  const results: ParsedLocalTightening[] = [];
  const seen = new Set<string>();

  for (const sentence of sentences) {
    if (isNonCommittedClause(sentence)) continue;
    const actionKey = classifyActionCategory(sentence);
    if (!actionKey) continue;
    const mailEffect = actionKey === 'mail' ? mailDirectiveEffect(sentence) : undefined;
    if (actionKey === 'mail' && (!mailEffect || /[“”「」『』`]/u.test(cleaned) || HYPOTHETICAL_RE.test(cleaned))) continue;
    const isAutoGate = AUTO_GATE_RE.test(sentence);
    if (!mailEffect && !isAutoGate && !HARD_TIGHTEN_RE.test(sentence)) continue;
    const effect: LocalExecutionConstraintEffect = mailEffect ?? (isAutoGate ? 'ask' : 'forbid');
    // Exact mail directives act on the current workstream or the whole operation domain.
    // A known email workstream/platform alias must not narrow a global owner stop.
    const scopeKeys = mailEffect
      ? [opts?.defaultScopeId?.startsWith('ws:') && !GLOBAL_SCOPE_RE.test(sentence) ? opts.defaultScopeId : 'global']
      : resolveScopeKeys(sentence, opts?.defaultScopeId, opts?.knownWorkstreams);
    const sourceText = sentence.slice(0, 160);
    for (const scopeKey of scopeKeys) {
      const dedupeKey = `${scopeKey}|${actionKey}|${effect}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      results.push({ scopeKey, actionKey, effect, sourceText });
    }
  }
  return results;
}

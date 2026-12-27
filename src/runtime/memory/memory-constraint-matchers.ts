import type {
  MemoryConstraintActionCategory,
  MemoryConstraintCheckInput,
} from '../../contracts/memory-constraints.js';
import { PLATFORM_ALIASES } from '../../contracts/platform-aliases.js';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function aliasGroup(platform: string): string {
  const aliases = PLATFORM_ALIASES[platform] ?? [platform];
  return aliases.map((a) => (/^[a-z0-9_-]+$/i.test(a) ? `(?:^|[:_\\-\\s/])${escapeRegExp(a)}(?:$|[:_\\-\\s/])` : escapeRegExp(a))).join('|');
}

function exactAliasGroup(platform: string): string {
  const aliases = PLATFORM_ALIASES[platform] ?? [platform];
  return `^(?:ws:)?(?:${aliases.map(escapeRegExp).join('|')})(?:[-_]ops)?$`;
}

const PLATFORM_MATCHERS: ReadonlyArray<{ platform: string; re: RegExp }> = Object.keys(PLATFORM_ALIASES).map((platform) => ({
  platform,
  re: new RegExp(aliasGroup(platform), 'i'),
}));

const PLATFORM_EXACT_MATCHERS: Readonly<Record<string, RegExp>> = Object.fromEntries(
  Object.keys(PLATFORM_ALIASES).map((platform) => [platform, new RegExp(exactAliasGroup(platform), 'i')]),
);

const PUBLISH_EVIDENCE_RE = /(?:^|[^a-z])(?:publish|post_tweet|send_message|send_dm|tweet|upload)(?:$|[^a-z])|\bpost\b|git\s+push|发布|发文|发帖|推送|发表/i;
const DELETE_EVIDENCE_RE = /(?:^|[^a-z])(?:delete|remove|drop|destroy|purge|wipe|rmdir|unlink)(?:$|[^a-z])|\brm\b|删除|删稿|删文|删帖|清空/i;
const MAIL_EVIDENCE_RE = /(?:^|[^a-z])(?:email|mail|sendmail|smtp)(?:$|[^a-z])|邮件|邮箱|发信/i;
const REPLY_EVIDENCE_RE = /(?:^|[^a-z])(?:reply|comment)(?:$|[^a-z])|回复|评论/i;
const DRAFT_EVIDENCE_RE = /(?:^|[^a-z])draft(?:$|[^a-z])|草稿/i;
const SHELL_EXT_WRITE_RE = /\bcurl\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data|-d\b|-F\b)|\bwget\b.*--post|\b(?:git\s+push|npm\s+publish|scp|rsync|ssh)\b|\bgh\s+(?:pr|issue|release)\s+create\b/i;
const TOOL_EXT_WRITE_RE = /(?:^|[^a-z])(?:publish|post|send|submit|write|push|create|update|upload|tweet|mail|email|reply|comment|delete|remove)(?:$|[^a-z])/i;
const SANDBOX_NET_RE = /\b(?:https?:\/\/|curl\b|wget\b|requests\.(?:post|put|patch|delete)|fetch\s*\()/i;

const CATEGORY_KEYWORD_RE: Readonly<Record<Exclude<MemoryConstraintActionCategory, 'general'>, RegExp>> = {
  publish: /发布|发文|发帖|推送|公开|发表|群发|\b(?:publish|post)\b/i,
  draft: /草稿|存草稿|\bdraft\b/i,
  reply: /回复|评论|\b(?:reply|comment)\b/i,
  mail: /邮件|邮箱|发信|\b(?:email|mail)\b/i,
  delete: /删除|删稿|删文|删帖|清空|\b(?:delete|remove|purge|wipe)\b/i,
  sandbox: /沙箱|脚本|\bsandbox\b/i,
  external_write: /外发|投放|流量券|线上写入|\bexternal\b/i,
};

function rawInputText(rawInput: unknown): string {
  if (typeof rawInput === 'string') return rawInput;
  try { return JSON.stringify(rawInput ?? ''); } catch { return ''; }
}

function addInferredCategories(out: Set<MemoryConstraintActionCategory>, text: string, includeDraft = false): void {
  if (PUBLISH_EVIDENCE_RE.test(text)) out.add('publish');
  if (DELETE_EVIDENCE_RE.test(text)) out.add('delete');
  if (MAIL_EVIDENCE_RE.test(text)) out.add('mail');
  if (REPLY_EVIDENCE_RE.test(text)) out.add('reply');
  if (includeDraft && DRAFT_EVIDENCE_RE.test(text)) out.add('draft');
}

export function actionCategoriesFor(input: MemoryConstraintCheckInput): MemoryConstraintActionCategory[] {
  switch (input.rule) {
    case 'publish':
    case 'unlock':
      return ['publish', 'external_write'];
    case 'draft':
      return ['draft', 'external_write'];
    case 'reply':
      return ['reply', 'external_write'];
    case 'mail':
      return ['mail', 'external_write'];
    case 'deleteFile':
      return ['delete'];
    case 'sandbox': {
      const out = new Set<MemoryConstraintActionCategory>(['sandbox']);
      const hint = `${input.toolName} ${rawInputText(input.rawInput)}`;
      addInferredCategories(out, hint, true);
      const allowNetwork = Boolean(input.rawInput && typeof input.rawInput === 'object' && (input.rawInput as Record<string, unknown>).allowNetwork === true);
      if (allowNetwork || SANDBOX_NET_RE.test(hint) || out.has('publish') || out.has('mail') || out.has('reply') || out.has('draft')) {
        out.add('external_write');
      }
      return [...out];
    }
    case 'restricted': {
      const hint = `${input.toolName} ${rawInputText(input.rawInput)}`;
      const out = new Set<MemoryConstraintActionCategory>(['external_write']);
      if (/publish|post|upload|send_message|post_tweet/i.test(hint)) out.add('publish');
      if (/delete|remove|drop|destroy|purge|wipe|rm\b/i.test(hint)) out.add('delete');
      if (/mail|email/i.test(hint)) out.add('mail');
      if (/reply|comment/i.test(hint)) out.add('reply');
      return [...out];
    }
    case 'unverifiedShell': {
      const out = new Set<MemoryConstraintActionCategory>();
      const hint = `${input.toolName} ${rawInputText(input.rawInput)}`;
      addInferredCategories(out, hint, true);
      if (SHELL_EXT_WRITE_RE.test(hint) || out.has('publish') || out.has('mail') || out.has('reply') || out.has('draft')) {
        out.add('external_write');
      }
      return [...out];
    }
    case 'externalTool': {
      const out = new Set<MemoryConstraintActionCategory>();
      const hint = `${input.toolName} ${rawInputText(input.rawInput)}`;
      addInferredCategories(out, hint, true);
      if (TOOL_EXT_WRITE_RE.test(input.toolName) || out.has('publish') || out.has('mail') || out.has('reply') || out.has('draft')) {
        out.add('external_write');
      }
      return [...out];
    }
    case 'workspaceWrite': {
      const out = new Set<MemoryConstraintActionCategory>();
      addInferredCategories(out, input.toolName, false);
      if (out.has('publish') || out.has('mail') || out.has('reply')) out.add('external_write');
      return [...out];
    }
    default:
      return [];
  }
}

function normalizedPlatformFor(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const low = raw.trim().toLowerCase();
  for (const entry of PLATFORM_MATCHERS) {
    if (entry.re.test(low)) return entry.platform;
  }
  return low;
}

export function scopeTokenMatch(candidate: string, scopeId: string, workId?: string, platform?: string): boolean {
  const c = candidate.trim().toLowerCase();
  if (!c) return false;
  const s = scopeId.trim().toLowerCase();
  const w = workId?.trim().toLowerCase();
  const slug = s.startsWith('ws:') ? s.slice(3) : '';
  if (c === s || (w && c === w) || (slug && c === slug)) return true;
  const plat = normalizedPlatformFor(platform) ?? normalizedPlatformFor(slug);
  if (plat) {
    const exact = PLATFORM_EXACT_MATCHERS[plat];
    if (exact ? exact.test(c) : (c === plat || c === `ws:${plat}-ops` || c === `${plat}-ops`)) return true;
  }
  return false;
}

export function localConstraintAppliesToScope(
  scopeKey: string,
  scopeId: string,
  workId?: string,
  platform?: string,
): boolean {
  const clean = scopeKey.trim().toLowerCase();
  if (!clean || clean === 'global') return true;
  if (clean.startsWith('global!')) {
    const excluded = clean.slice(7).split(',').map((s) => s.trim()).filter(Boolean);
    return !excluded.some((ex) => scopeTokenMatch(ex, scopeId, workId, platform));
  }
  return scopeTokenMatch(clean, scopeId, workId, platform);
}

export function localConstraintMatchesAction(
  actionKey: string,
  rule: string,
  categories: readonly MemoryConstraintActionCategory[],
  sourceText: string,
): boolean {
  const key = actionKey.trim().toLowerCase();
  if (!key) return false;
  if (key === rule.trim().toLowerCase()) return true;
  if (categories.length === 0) return false;
  if (key !== 'general') return categories.includes(key as MemoryConstraintActionCategory);
  return categories.some((cat) => cat !== 'general' && CATEGORY_KEYWORD_RE[cat].test(sourceText));
}

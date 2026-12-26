import type {
  MemoryActiveConstraintDto,
  MemoryConstraintActionCategory,
  MemoryConstraintCheckInput,
  MemoryConstraintCheckResult,
} from '../../contracts/memory-constraints.js';

const PLATFORM_MATCHERS: ReadonlyArray<{ platform: string; re: RegExp }> = [
  { platform: 'x', re: /(?:^|[:_\-\s/])(?:x|twitter)(?:$|[:_\-\s/])|推特|推文/i },
  { platform: 'csdn', re: /csdn/i },
  { platform: 'cnblogs', re: /cnblogs|博客园/i },
  { platform: 'juejin', re: /juejin|掘金/i },
  { platform: 'douyin', re: /douyin|抖音/i },
  { platform: 'zhihu', re: /zhihu|知乎/i },
  { platform: 'email', re: /email|mail|邮件|邮箱/i },
  { platform: 'github', re: /github/i },
];

const PLATFORM_EXACT_MATCHERS: Readonly<Record<string, RegExp>> = {
  x: /^(?:ws:)?(?:x|twitter|推特|推文)(?:[-_]ops)?$/i,
  csdn: /^(?:ws:)?csdn(?:[-_]ops)?$/i,
  cnblogs: /^(?:ws:)?(?:cnblogs|博客园)(?:[-_]ops)?$/i,
  juejin: /^(?:ws:)?(?:juejin|掘金)(?:[-_]ops)?$/i,
  douyin: /^(?:ws:)?(?:douyin|抖音)(?:[-_]ops)?$/i,
  zhihu: /^(?:ws:)?(?:zhihu|知乎)(?:[-_]ops)?$/i,
  email: /^(?:ws:)?(?:email|mail|邮件|邮箱)(?:[-_]ops)?$/i,
  github: /^(?:ws:)?github(?:[-_]ops)?$/i,
};

const PUBLISH_EVIDENCE_RE = /(?:^|[^a-z])(?:publish|post_tweet|send_message|send_dm|tweet|upload)(?:$|[^a-z])|\bpost\b|git\s+push|发布|发文|发帖|推送|发表/i;
const DELETE_EVIDENCE_RE = /(?:^|[^a-z])(?:delete|remove|drop|destroy|purge|wipe|rmdir|unlink)(?:$|[^a-z])|\brm\b|删除|删稿|删文|删帖|清空/i;
const MAIL_EVIDENCE_RE = /(?:^|[^a-z])(?:email|mail|sendmail|smtp)(?:$|[^a-z])|邮件|邮箱|发信/i;
const REPLY_EVIDENCE_RE = /(?:^|[^a-z])(?:reply|comment)(?:$|[^a-z])|回复|评论/i;
const DRAFT_EVIDENCE_RE = /(?:^|[^a-z])draft(?:$|[^a-z])|草稿/i;
const SHELL_EXT_WRITE_RE = /\bcurl\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data|-d\b|-F\b)|\bwget\b.*--post|\b(?:git\s+push|npm\s+publish|scp|rsync|ssh)\b|\bgh\s+(?:pr|issue|release)\s+create\b/i;
const TOOL_EXT_WRITE_RE = /(?:^|[^a-z])(?:publish|post|send|submit|write|push|create|update|upload|tweet|mail|email|reply|comment|delete|remove)(?:$|[^a-z])/i;
const SANDBOX_NET_RE = /\b(?:https?:\/\/|curl\b|wget\b|requests\.(?:post|put|patch|delete)|fetch\s*\()/i;

const ENFORCEMENT_RANK: Readonly<Record<MemoryActiveConstraintDto['enforcement'], number>> = {
  allow: 0,
  require_approval: 1,
  forbid: 2,
};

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

function actionCategoriesFor(input: MemoryConstraintCheckInput): MemoryConstraintActionCategory[] {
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

function scopeTokenMatch(candidate: string, scopeId: string, workId?: string, platform?: string): boolean {
  const c = candidate.trim().toLowerCase();
  if (!c) return false;
  const s = scopeId.trim().toLowerCase();
  const w = workId?.trim().toLowerCase();
  const slug = s.startsWith('ws:') ? s.slice(3) : '';
  if (c === s || (w && c === w) || (slug && c === slug)) return true;
  const plat = normalizedPlatformFor(platform);
  if (plat) {
    const exact = PLATFORM_EXACT_MATCHERS[plat];
    if (exact ? exact.test(c) : (c === plat || c === `ws:${plat}-ops` || c === `${plat}-ops`)) return true;
  }
  return false;
}

function scopeRank(cst: MemoryActiveConstraintDto): number {
  return cst.appliesTo.trim().toLowerCase() === 'global' ? 0 : 1;
}

function categoryRank(cst: MemoryActiveConstraintDto): number {
  if (cst.actionCategory === 'general') return 0;
  return cst.actionCategory === 'external_write' ? 1 : 2;
}

function compareConstraints(a: MemoryActiveConstraintDto, b: MemoryActiveConstraintDto): number {
  const sDiff = scopeRank(b) - scopeRank(a);
  if (sDiff !== 0) return sDiff;
  const cDiff = categoryRank(b) - categoryRank(a);
  if (cDiff !== 0) return cDiff;
  const sameTarget = a.appliesTo.trim().toLowerCase() === b.appliesTo.trim().toLowerCase()
    && a.actionCategory === b.actionCategory;
  if (sameTarget) return b.seq - a.seq;
  const rankA = a.polarity === 'allow' ? 0 : ENFORCEMENT_RANK[a.enforcement];
  const rankB = b.polarity === 'allow' ? 0 : ENFORCEMENT_RANK[b.enforcement];
  if (rankB !== rankA) return rankB - rankA;
  return b.seq - a.seq;
}

function constraintAppliesToScope(
  cst: MemoryActiveConstraintDto,
  scopeId: string,
  workId?: string,
  platform?: string
): boolean {
  if (cst.appliesTo === 'global') {
    return !cst.excludedScopes.some((ex) => scopeTokenMatch(ex, scopeId, workId, platform));
  }
  return scopeTokenMatch(cst.appliesTo, scopeId, workId, platform);
}

function constraintMatchesCategories(
  cst: MemoryActiveConstraintDto,
  categories: readonly MemoryConstraintActionCategory[]
): boolean {
  if (categories.length === 0) return false;
  if (cst.actionCategory !== 'general') return categories.includes(cst.actionCategory);
  return categories.some((cat) => cat !== 'general' && CATEGORY_KEYWORD_RE[cat].test(cst.summary));
}

export interface MemoryConstraintGuardOptions {
  fetchActive?: () => Promise<{ committedSeq: number; constraints: MemoryActiveConstraintDto[] }>;
  defaultRefreshTimeoutMs?: number;
}

export class MemoryConstraintGuard {
  private constraints: MemoryActiveConstraintDto[] = [];
  private committedSeq = 0;
  private inflight: Promise<void> | null = null;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly opts: MemoryConstraintGuardOptions = {}) {
    this.defaultTimeoutMs = Math.max(50, opts.defaultRefreshTimeoutMs ?? 150);
  }

  update(constraints: readonly MemoryActiveConstraintDto[], committedSeq = this.committedSeq): void {
    this.constraints = constraints.filter((c) => c.status === 'active');
    this.committedSeq = Math.max(this.committedSeq, committedSeq);
  }

  list(): MemoryActiveConstraintDto[] {
    return [...this.constraints];
  }

  getCommittedSeq(): number {
    return this.committedSeq;
  }

  async refresh(timeoutMs = this.defaultTimeoutMs): Promise<void> {
    if (!this.opts.fetchActive) return;
    if (this.inflight) return this.inflight;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      try {
        const res = await Promise.race([
          this.opts.fetchActive!(),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (res && Array.isArray(res.constraints)) {
          this.update(res.constraints, res.committedSeq);
        }
      } catch {
        // Keep last verified snapshot on transient network errors.
      } finally {
        if (timer) clearTimeout(timer);
        this.inflight = null;
      }
    })();
    this.inflight = work;
    return work;
  }

  checkAction(input: MemoryConstraintCheckInput): MemoryConstraintCheckResult | null {
    if (this.constraints.length === 0) return null;
    const categories = actionCategoriesFor(input);
    if (categories.length === 0) return null;

    const matching = this.constraints
      .filter((c) => constraintAppliesToScope(c, input.scopeId, input.workId, input.platform) && constraintMatchesCategories(c, categories))
      .sort(compareConstraints);

    if (matching.length === 0) return null;
    const winner = matching[0];
    if (winner.polarity === 'allow' || winner.enforcement === 'allow') return null;
    const decision = winner.enforcement === 'require_approval' ? 'ask' : 'deny';
    return {
      decision,
      constraint: winner,
      reason: `[长期记忆约束] ${winner.summary}`,
    };
  }
}

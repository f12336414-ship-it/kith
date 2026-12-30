import type { DiscoveryDetail } from '../../contracts/discovery-types.js';

const PRIVATE_PATTERNS: Array<[RegExp, string]> = [
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [/\b(?:sk-|ghp_|github_pat_|AIza|xoxb-|xapp-)[A-Za-z0-9_-]{8,}\b/g, '[redacted-secret]'],
  [/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?[^\s)"']*/gi, '[redacted-local-url]'],
  [/(?:\/(?:home|Users|root)\/[^\s)"']+|[A-Za-z]:\\[^\s)"']+)/g, '[redacted-path]'],
  [/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[redacted-phone]'],
];

export interface PublicCreationBrief {
  discoveryId: string;
  targetSlug: string;
  angleKey: string;
  title: string;
  angle: string;
  publicFacts: string[];
  publicUrls: string[];
  openQuestions: string[];
  previewOnly: boolean;
  revisionReason?: string;
  objective: string;
}

export function normalizeAngleKey(raw?: string): string {
  const cleaned = (raw ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'default';
}

export function sanitizePublicText(text: string): string {
  let out = text ?? '';
  for (const [re, replacement] of PRIVATE_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

function isSafePublicHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && !host.endsWith('.local');
  } catch {
    return false;
  }
}

export function isCreationCandidateReady(detail: DiscoveryDetail, targetSlug: string, minScore = 50): boolean {
  const d = detail.discovery;
  if (d.status === 'dismissed' || d.status === 'archived') return false;
  if (detail.items.length === 0 || d.score < minScore) return false;
  const alreadyTargetedDefault = detail.deliveries.some(
    (del) => del.destinationKind === 'workstream_creation'
      && del.destinationTarget === targetSlug
      && (del.angleKey || 'default') === 'default',
  );
  if (alreadyTargetedDefault) return false;
  return Boolean(d.creationEligible || (d.sourceCount >= 2 && (d.facts.length > 0 || d.kithTake?.trim())));
}

export function buildPublicCreationBrief(
  detail: DiscoveryDetail,
  opts: { targetSlug: string; angleKey: string; customAngle?: string; revisionReason?: string; previewOnly: boolean },
): PublicCreationBrief {
  const d = detail.discovery;
  const title = sanitizePublicText(d.title).slice(0, 140);
  const take = sanitizePublicText(d.kithTake?.trim() || d.summary).slice(0, 320);
  const publicFacts = d.facts.map((f) => sanitizePublicText(f)).filter(Boolean).slice(0, 5);
  const publicUrls = [...new Set(detail.items.map((i) => i.canonicalUrl).filter((u): u is string => isSafePublicHttpUrl(u)))].slice(0, 4);
  const openQuestions = d.openQuestions.map((q) => sanitizePublicText(q)).filter(Boolean).slice(0, 3);
  const angle = sanitizePublicText(opts.customAngle?.trim() || `「Kith 赛博人生」原创实测视角：${take || title}`).slice(0, 200);
  const revisionReason = opts.revisionReason ? sanitizePublicText(opts.revisionReason).slice(0, 240) : undefined;

  const lines = [
    `[自主探索选题交接] discoveryId=${d.id} | angleKey=${opts.angleKey}`,
    `公开主题：${title}`,
    `原创切入点：${angle}`,
    ...(publicFacts.length ? [`已核实公开事实：${publicFacts.join('；')}`] : []),
    ...(publicUrls.length ? [`公开参考出处：${publicUrls.join(' , ')}`] : []),
    ...(openQuestions.length ? [`待核实边界（禁止当成既定事实写出）：${openQuestions.join('；')}`] : []),
    ...(revisionReason ? [`用户修改要求（本轮必须落实）：${revisionReason}`] : []),
    '素材边界：仅允许使用上述公开验证资料与「Kith 赛博人生」自采/原创演示素材，严禁带入私人对话、联系方式、凭据令牌或后台画面。',
    opts.previewOnly
      ? '执行边界（强制预览模式）：优先直接复用 artifacts/<slug>/ 目录下已有的文案、截图与配音包（禁止重复用浏览器抓图或重新生成 50KB+ 巨型脚本）；任何渲染脚本必须精简至 <=150 行、用 FFmpeg 合成可播放的本地预览 .mp4（单步执行控制在 90 秒内避免超时卡死），并在最终回复末尾附上 /api/artifacts?path=...&raw=1 链接；严禁执行线上发布或写入平台草稿箱。'
      : '执行边界：按当前工位结构化权限生成本地成片并执行允许的步骤。',
  ];
  return {
    discoveryId: d.id, targetSlug: opts.targetSlug, angleKey: opts.angleKey,
    title, angle, publicFacts, publicUrls, openQuestions, previewOnly: opts.previewOnly,
    ...(revisionReason ? { revisionReason } : {}), objective: lines.join('\n'),
  };
}

function isOwnedCreationArtifact(relPath: string, expectedTaskId?: string, expectedSlug?: string): boolean {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean.startsWith('artifacts/') || clean.includes('..')) return false;
  const base = clean.split('/').pop()?.toLowerCase() ?? '';
  if (!base || base === 'result.md' || base === 'receipt.md') return false;
  if (expectedTaskId) {
    const safeTask = expectedTaskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`^artifacts/\\d{4}-\\d{2}/${safeTask}/`).test(clean)) return true;
  }
  if (expectedSlug && clean.startsWith(`artifacts/${expectedSlug}/`)) return true;
  return !expectedTaskId && !expectedSlug;
}

export function extractPreviewArtifactPath(
  rawOutput?: string,
  fallbackArtifactPath?: string,
  expectedTaskId?: string,
  expectedSlug?: string,
): string | undefined {
  const candidates: string[] = [];
  if (rawOutput) {
    const apiRe = /\/api\/artifacts\?[^\s)"']*path=([^&\s)"']+)/gi;
    let m: RegExpExecArray | null;
    while ((m = apiRe.exec(rawOutput)) !== null) {
      try { candidates.push(decodeURIComponent(m[1]).replace(/^\/+/, '')); } catch {}
    }
    const relRe = /\b(artifacts\/[a-zA-Z0-9._\u4e00-\u9fa5/-]+\.(?:mp4|webm|mov|m4v|png|jpg|jpeg|webp|md))\b/gi;
    while ((m = relRe.exec(rawOutput)) !== null) candidates.push(m[1]);
  }
  if (fallbackArtifactPath?.trim()) candidates.push(fallbackArtifactPath.trim());
  const owned = [...new Set(candidates)].filter((p) => isOwnedCreationArtifact(p, expectedTaskId, expectedSlug));
  const rank = (p: string): number => {
    const ext = p.toLowerCase().split('.').pop() ?? '';
    if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) return 0;
    if (['png', 'jpg', 'jpeg', 'webp'].includes(ext)) return 1;
    if (ext === 'md') return 2;
    return 3;
  };
  if (owned.length > 0) {
    return owned.sort((a, b) => rank(a) - rank(b))[0];
  }
  return undefined;
}

export function verifyPreviewMatch(expectedSha?: string, recordedSha?: string, liveSha?: string): { ok: boolean; reason?: string } {
  if (!recordedSha) return { ok: false, reason: '缺少预览校验指纹，请先生成预览产物' };
  if (!expectedSha || !expectedSha.trim()) return { ok: false, reason: '缺少已预览版本指纹，请刷新预览后再确认' };
  if (!liveSha) return { ok: false, reason: '预览产物文件不存在或无法读取' };
  if (liveSha !== recordedSha) return { ok: false, reason: '磁盘预览文件已变更，与生成时指纹不一致，请重新预览确认' };
  if (expectedSha.trim() !== liveSha) return { ok: false, reason: '你看到的预览版本已过期，请刷新预览后再确认' };
  return { ok: true };
}

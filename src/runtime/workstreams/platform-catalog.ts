// Platform names, hosts, and browser requirements share one vocabulary.
const browsers = [
  ['博客园', 'cnblogs', 'cnblogs.com'], ['CSDN', 'csdn.net'], ['稀土掘金', 'juejin.cn', 'juejin', '掘金'],
  ['X', 'twitter', 'twitter.com', 'x.com'], ['抖音', 'douyin.com', 'douyin'], ['知乎', 'zhihu', 'zhihu.com'],
  ['微博', 'weibo', 'weibo.com'], ['小红书', 'xiaohongshu', 'xiaohongshu.com'], ['哔哩哔哩', 'bilibili', 'bilibili.com'],
  ['github', 'github.com'], ['gitee', 'gitee.com'], ['youtube', 'youtube.com'], ['reddit', 'reddit.com'],
  ['web', '网页', '浏览器', 'browser'],
];
const aliases = new Map(browsers.flatMap(group => group.map(name => [name.toLowerCase(), group[0]] as const)));

const EMAIL_PLATFORMS = new Set(['email', '邮箱', 'mail', 'imap', '163', '163 邮箱', 'qq', 'qq 邮箱', 'gmail', 'outlook', 'hotmail', 'foxmail', 'icloud']);
const EMAIL_PROVIDER_RE = /(?:^|[^a-z0-9])(gmail|163|qq|outlook|hotmail|icloud|foxmail|sina|sohu|yahoo)(?:$|[^a-z0-9]|_)/gi;

function normalizeEmailLabel(raw: string): string {
  const k = raw.trim().toLowerCase();
  if (k === '163' || k === '163 邮箱') return '163 邮箱';
  if (k === 'qq' || k === 'qq 邮箱') return 'QQ 邮箱';
  if (k === 'gmail') return 'Gmail';
  if (k === 'outlook' || k === 'hotmail') return 'Outlook';
  return raw.trim();
}

export function isEmailPlatform(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return EMAIL_PLATFORMS.has(lower) || lower.includes('@');
}

export function parsePlatformList(raw?: string): string[] {
  if (!raw?.trim()) return [];
  const segs: string[] = [];
  let buf = '';
  let depth = 0;
  for (const ch of raw) {
    if (ch === '(' || ch === '（') { depth += 1; buf += ch; }
    else if ((ch === ')' || ch === '）') && depth > 0) { depth -= 1; buf += ch; }
    else if ((ch === ',' || ch === '，' || ch === '、') && depth === 0) {
      if (buf.trim()) segs.push(buf.trim());
      buf = '';
    } else buf += ch;
  }
  if (buf.trim()) segs.push(buf.trim());

  const out: string[] = [];
  const push = (label: string) => {
    const clean = label.trim();
    if (clean && !out.some((x) => x.toLowerCase() === clean.toLowerCase())) out.push(clean);
  };
  for (const seg of segs) {
    const grp = /^([^()（）]+?)\s*[（(]([^()（）]+)[）)]$/.exec(seg);
    if (grp && isEmailPlatform(grp[1])) {
      for (const item of grp[2].split(/[,，、/]+/)) push(normalizeEmailLabel(item));
      continue;
    }
    const stripped = seg.replace(/[()（）]/g, '').trim();
    push(isEmailPlatform(stripped) ? normalizeEmailLabel(stripped) : platformName(stripped));
  }
  return out;
}

export function matchesEmailAccountError(platformLabel: string, errorText?: string): boolean {
  if (!errorText?.trim()) return false;
  const matched = new Set<string>();
  let m: RegExpExecArray | null;
  EMAIL_PROVIDER_RE.lastIndex = 0;
  while ((m = EMAIL_PROVIDER_RE.exec(errorText)) !== null) {
    const p = m[1].toLowerCase();
    matched.add(p === 'hotmail' ? 'outlook' : p);
  }
  if (matched.size === 0) return true;
  const labelLower = platformLabel.trim().toLowerCase();
  return [...matched].some((p) => labelLower.includes(p));
}

export function platformName(name: string): string {
  return aliases.get(name.trim().toLowerCase()) ?? name.trim();
}

export function hostPlatform(host: string): string | undefined {
  for (const [suffix, name] of aliases) {
    if (suffix.includes('.') && (host === suffix || host.endsWith('.' + suffix))) return name;
  }
  return undefined;
}

export function webPlatform(name: string): boolean {
  const label = name.trim().toLowerCase();
  return aliases.has(label) || [...aliases.keys()].some(a => a === 'x' ? /\bx\b/i.test(label) : label.includes(a));
}

export function browserTag(tag: string): boolean {
  return tag === 'browser' || tag === 'web' || /^browser:[\w.-]{1,64}$/.test(tag);
}

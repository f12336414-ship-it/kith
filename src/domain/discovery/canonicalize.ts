import type { DiscoverySourceKind } from '../../contracts/discovery-types.js';

const TRACKING_PARAM_RE = /^(?:utm_[a-z0-9_]*|ref|ref_src|fbclid|gclid|igshid|si|s|t|mc_cid|mc_eid)$/i;
const GITHUB_NON_REPO = new Set([
  'topics', 'search', 'explore', 'trending', 'orgs', 'users', 'marketplace',
  'settings', 'sponsors', 'features', 'pricing', 'login', 'signup', 'about', 'notifications',
]);
const GITHUB_URL_RE = /https?:\/\/(?:www\.)?github\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)(?:[/?#][^\s)]*)?/gi;
const ANY_URL_RE = /https?:\/\/[^\s<>"')]+/gi;

export function canonicalizeUrl(raw?: string): string | undefined {
  const input = raw?.trim();
  if (!input) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (TRACKING_PARAM_RE.test(key)) parsed.searchParams.delete(key);
  }
  parsed.searchParams.sort();
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  }
  if (parsed.hostname.toLowerCase() === 'github.com' || parsed.hostname.toLowerCase() === 'www.github.com') {
    parsed.hostname = 'github.com';
    parsed.pathname = parsed.pathname.replace(/\.git$/i, '');
  }
  return parsed.toString();
}

export function extractGithubRepoKey(textOrUrl?: string): string | undefined {
  if (!textOrUrl) return undefined;
  GITHUB_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GITHUB_URL_RE.exec(textOrUrl)) !== null) {
    const owner = match[1].toLowerCase();
    const repo = match[2].replace(/\.git$/i, '').toLowerCase();
    if (!owner || !repo || GITHUB_NON_REPO.has(owner)) continue;
    return `github:${owner}/${repo}`;
  }
  return undefined;
}

export function extractUrlsFromText(text?: string): string[] {
  if (!text) return [];
  ANY_URL_RE.lastIndex = 0;
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = ANY_URL_RE.exec(text)) !== null) {
    out.push(match[0].replace(/[.,;!?]+$/, ''));
  }
  return out;
}

export function extractEntityKey(input: {
  source: DiscoverySourceKind;
  rawItemId: string;
  url?: string;
  outboundUrls?: readonly string[];
  summary?: string;
}): string {
  const urlCandidates = [
    ...(input.url ? [input.url] : []),
    ...(input.outboundUrls ?? []),
    ...extractUrlsFromText(input.summary),
  ];
  for (const candidate of urlCandidates) {
    const gh = extractGithubRepoKey(candidate);
    if (gh) return gh;
  }
  const canonical = canonicalizeUrl(input.url);
  if (canonical) return `url:${canonical}`;
  return `item:${input.source}:${input.rawItemId}`;
}

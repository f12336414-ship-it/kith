import { createHash } from 'node:crypto';

export interface ParsedFeedItem {
  id: string;
  url?: string;
  title: string;
  author?: string;
  summary: string;
  publishedAt?: string;
  outboundUrls: string[];
  raw: unknown;
}

const URL_RE = /https?:\/\/[^\s<>"')]+/gi;
const sha16 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

function decodeXml(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#(\d+);/g, (m, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

export function extractTextUrls(raw?: string): string[] {
  if (!raw) return [];
  const hits: string[] = [];
  let match: RegExpExecArray | null;
  URL_RE.lastIndex = 0;
  while ((match = URL_RE.exec(raw)) !== null) {
    hits.push(match[0].replace(/[.,;!?]+$/, ''));
  }
  return [...new Set(hits)];
}

export function stripHtml(raw: string): string {
  return decodeXml(raw).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function xmlTag(block: string, tags: string[]): string | undefined {
  for (const tag of tags) {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
    if (m?.[1]) {
      const text = decodeXml(m[1]);
      if (text) return text;
    }
  }
  return undefined;
}

function atomLink(block: string): string | undefined {
  const alt = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block)
    ?? /<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*\/?>/i.exec(block)
    ?? /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (alt?.[1]) return decodeXml(alt[1]);
  const inner = xmlTag(block, ['link']);
  return inner && /^https?:\/\//i.test(inner) ? inner : undefined;
}

function stableFeedId(rawId: string | undefined, url: string | undefined, pub: string | undefined, title: string, summary: string): string {
  if (rawId?.trim()) return rawId.trim();
  if (url?.trim()) return url.trim();
  return `hash:${sha16(`${pub ?? ''}|${title}|${summary}`)}`;
}

function parseJsonFeed(raw: string, feedUrl: string): ParsedFeedItem[] | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  if (Array.isArray(json)) {
    return json.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object')).map((r) => {
      const url = typeof r.html_url === 'string' ? r.html_url : typeof r.url === 'string' ? r.url : undefined;
      const body = typeof r.body === 'string' ? r.body : typeof r.description === 'string' ? r.description : '';
      const title = String(r.name || r.tag_name || r.title || feedUrl);
      const pub = typeof r.published_at === 'string' ? r.published_at : undefined;
      return {
        id: stableFeedId(r.id !== undefined ? String(r.id) : undefined, url, pub, title, body),
        url, title, author: typeof (r.author as { login?: unknown })?.login === 'string' ? String((r.author as { login: string }).login) : undefined,
        summary: stripHtml(body) || title, publishedAt: pub, outboundUrls: extractTextUrls(`${url ?? ''} ${body}`), raw: r,
      };
    });
  }
  if (json && typeof json === 'object' && Array.isArray((json as { items?: unknown }).items)) {
    const items = (json as { items: unknown[] }).items;
    return items.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object')).map((r) => {
      const url = typeof r.url === 'string' ? r.url : typeof r.external_url === 'string' ? r.external_url : undefined;
      const rawBody = typeof r.content_text === 'string' ? r.content_text
        : typeof r.summary === 'string' ? r.summary : typeof r.content_html === 'string' ? r.content_html : '';
      const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim() : url || feedUrl;
      const pub = typeof r.date_published === 'string' ? r.date_published : undefined;
      const author = Array.isArray(r.authors) && typeof (r.authors[0] as { name?: unknown })?.name === 'string'
        ? String((r.authors[0] as { name: string }).name) : undefined;
      return {
        id: stableFeedId(typeof r.id === 'string' ? r.id : undefined, url, pub, title, rawBody),
        url, title, author, summary: stripHtml(rawBody) || title, publishedAt: pub,
        outboundUrls: extractTextUrls(`${url ?? ''} ${typeof r.external_url === 'string' ? r.external_url : ''} ${rawBody}`), raw: r,
      };
    });
  }
  return null;
}

export function parseFeedItems(rawText: string, feedUrl = ''): ParsedFeedItem[] {
  const text = rawText.trim();
  if (!text) return [];
  const fromJson = parseJsonFeed(text, feedUrl);
  if (fromJson) return fromJson;

  const isAtom = /<entry(?:\s[^>]*)?>/i.test(text);
  const blockRe = isAtom ? /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi : /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  const items: ParsedFeedItem[] = [];
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(text)) !== null) {
    const block = match[1];
    const url = atomLink(block);
    const rawId = xmlTag(block, isAtom ? ['id'] : ['guid', 'id']);
    const title = stripHtml(xmlTag(block, ['title']) || url || feedUrl || 'Untitled');
    const rawBody = xmlTag(block, isAtom ? ['summary', 'content'] : ['content:encoded', 'description', 'summary']) || '';
    const pub = xmlTag(block, isAtom ? ['updated', 'published'] : ['pubDate', 'dc:date', 'published']);
    const author = stripHtml(xmlTag(block, ['dc:creator', 'author', 'name']) || '') || undefined;
    const summary = stripHtml(rawBody) || title;
    items.push({
      id: stableFeedId(rawId, url, pub, title, rawBody),
      url, title, author, summary, publishedAt: pub,
      outboundUrls: extractTextUrls(`${url ?? ''} ${rawBody}`), raw: { title, url, pub, rawId },
    });
  }
  return items;
}

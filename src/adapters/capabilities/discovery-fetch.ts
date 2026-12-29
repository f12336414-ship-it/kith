import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {proxyDriverOptions} from '../../contracts/configured-proxy.js';
import { ProxyAgent } from 'undici';
import type { ToolExecutionContext } from '../../contracts/ports.js';
import { extractPage } from './public-blog.js';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_EXCERPT = 6000;
const MAX_REDIRECTS = 3;
const BLOCKED_HOSTS = /(?:^|\.)(?:localhost|local|internal|arpa)$/i;
const TEXT_TYPES = /^(?:text\/(?:plain|markdown|xml)|application\/(?:json|xml|rss\+xml|atom\+xml))(?:\s*;|$)/i;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.split('%')[0].trim().toLowerCase();
  const kind = isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind !== 6) return true;
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const rest = ip.slice(7);
    if (isIP(rest) === 4) return isPrivateIpv4(rest);
    const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hexPair) {
      const hi = Number.parseInt(hexPair[1], 16), lo = Number.parseInt(hexPair[2], 16);
      return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return true;
  }
  if (ip.startsWith('::') && isIP(ip.slice(2)) === 4) return isPrivateIpv4(ip.slice(2));
  const head = Number.parseInt(ip.split(':')[0] || '0', 16);
  if ((head & 0xfe00) === 0xfc00) return true;
  if ((head & 0xffc0) === 0xfe80) return true;
  if ((head & 0xff00) === 0xff00) return true;
  return false;
}

async function assertSafePublicUrl(rawUrl: string, remoteNames: boolean): Promise<string> {
  if (!rawUrl || rawUrl.length > 512) throw new Error('Invalid discovery URL');
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Only credential-free HTTPS URLs are allowed');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || BLOCKED_HOSTS.test(host)) throw new Error('Private or local hostname blocked');
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) throw new Error('Private or reserved IP blocked');
    return parsed.toString();
  }
  // User-selected destinations need a public-address check. Never leak target DNS to do it.
  if (remoteNames) throw new Error('Proxy public discovery requires a prevalidated public IP; arbitrary hostnames are not supported');
  const addrs = await lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateOrReservedIp(a.address))) {
    throw new Error('Hostname resolves to private or disallowed IP');
  }
  return parsed.toString();
}

async function readTextExcerpt(body: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let bytes = 0, out = '';
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('Public page exceeds 2 MiB');
    if (out.length < MAX_EXCERPT) out += decoder.decode(chunk, { stream: true });
  }
  if (out.length < MAX_EXCERPT) out += decoder.decode();
  return out.slice(0, MAX_EXCERPT).trim();
}

export async function fetchPublicDiscoveryPage(url: string, ctx?: ToolExecutionContext, proxyUrl?: string) {
  if (ctx?.lane !== 'task' || !ctx.taskId) throw new Error('Task required');
  const options = proxyUrl?.trim() ? proxyDriverOptions(proxyUrl) : undefined;
  const remoteNames = Boolean(options);
  let current = await assertSafePublicUrl(url, remoteNames);
  const dispatcher = options ? new ProxyAgent(options) : undefined;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const timeout = AbortSignal.timeout(12_000);
      const init: RequestInit & { dispatcher?: ProxyAgent } = {
        method: 'GET', redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', dispatcher,
        headers: { Accept: 'text/html, text/markdown, text/plain, application/json;q=0.9', 'User-Agent': 'Mozilla/5.0 (compatible; Kith-Discovery/1.0)' },
        signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
      };
      const res = await fetch(current, init);
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel();
        const loc = res.headers.get('location');
        if (!loc || hop === MAX_REDIRECTS) throw new Error('Too many redirects');
        current = await assertSafePublicUrl(new URL(loc, current).toString(), remoteNames);
        continue;
      }
      const ct = res.headers.get('content-type') ?? '';
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel();
        throw new Error(`Expected HTTP 200, got ${res.status}`);
      }
      if (/^text\/html(?:\s*;|$)/i.test(ct)) {
        return { url: current, contentType: 'text/html', untrustedPage: await extractPage(res.body, MAX_EXCERPT) };
      }
      if (TEXT_TYPES.test(ct)) {
        return { url: current, contentType: ct.split(';')[0].trim(), untrustedPage: { title: '', excerpt: await readTextExcerpt(res.body) } };
      }
      await res.body.cancel();
      throw new Error(`Unsupported content-type: ${ct || 'unknown'}`);
    }
    throw new Error('Too many redirects');
  } finally {
    await dispatcher?.close();
  }
}

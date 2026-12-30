import { Parser } from 'htmlparser2';
import { PUBLIC_BLOG_URL } from '../../contracts/public-blog.js';
import type { ToolExecutionContext } from '../../contracts/ports.js';

const MAX_BYTES = 2 * 1024 * 1024;
const hidden = new Set(['script', 'style', 'template', 'noscript', 'svg', 'iframe']);

export async function extractPage(body: ReadableStream<Uint8Array>, maxExcerpt = 3500) {
  let title = '';
  let excerpt = '';
  let skip = 0;
  let inTitle = false;
  const parser = new Parser({
    onopentag(name, attrs) {
      if (skip || hidden.has(name) || 'hidden' in attrs || attrs['aria-hidden'] === 'true') skip++;
      else if (name === 'title') inTitle = true;
      else if (!inTitle && excerpt.length < maxExcerpt && !excerpt.endsWith(' ')) excerpt += ' ';
    },
    onclosetag(name) {
      if (skip) skip--;
      else if (name === 'title') inTitle = false;
    },
    ontext(text) {
      if (skip) return;
      if (inTitle) title = (title + text).slice(0, 320);
      else if (excerpt.length < maxExcerpt) excerpt += text.replace(/\s+/g, ' ').slice(0, maxExcerpt - excerpt.length);
    },
  });
  const decoder = new TextDecoder();
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('Public page exceeds 2 MiB');
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  parser.end(decoder.decode());
  return { title: title.trim(), excerpt: excerpt.trim() };
}

export async function readPublicBlog(url: string, ctx?: ToolExecutionContext) {
  if (ctx?.lane !== 'task' || !ctx.taskId) throw new Error('Task required');
  if (!PUBLIC_BLOG_URL.test(url)) throw new Error('Unsupported public blog URL');
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch(url, {
    method: 'GET', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (compatible; Kith/1.0)' },
    signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
  });
  if (response.status !== 200 || !response.body || !/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Expected public HTML, HTTP ' + response.status);
  }
  const page = await extractPage(response.body);
  return { url, untrustedPage: page, needsBrowser: !page.excerpt };
}

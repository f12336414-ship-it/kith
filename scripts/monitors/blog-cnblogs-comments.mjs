#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

function parseConfig() {
  try {
    return JSON.parse(process.env.KITH_MONITOR_CONFIG || '{}');
  } catch {
    return {};
  }
}

function parseCursor() {
  try {
    const raw = process.env.KITH_MONITOR_CURSOR || '';
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function parseRssEntries(xml) {
  const entries = [];
  const blocks = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  for (const block of blocks) {
    const idMatch = /<id>https:\/\/www\.cnblogs\.com\/[^/]+\/p\/(\d+)<\/id>/i.exec(block)
      || /\/p\/(\d+)\.html/i.exec(block)
      || /\/p\/(\d+)/i.exec(block);
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block);
    if (!idMatch) continue;
    const postId = Number(idMatch[1]);
    const title = (titleMatch?.[1] || String(postId)).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
    entries.push({ postId, title });
  }
  return entries.slice(0, 20);
}

async function defaultFetch(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': UA, ...(opts.headers || {}) },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export async function runCnblogsProbe({ blogApp, cursor = parseCursor(), fetchText = defaultFetch } = {}) {
  const cfg = parseConfig();
  const app = String(blogApp || cfg.blogApp || '').trim();
  if (!app) return { ok: false, error: 'Missing CNBlogs blogApp in configJson' };

  const xml = await fetchText(`https://www.cnblogs.com/${encodeURIComponent(app)}/rss`);
  if (typeof xml !== 'string' || (!xml.includes('<feed') && !xml.includes('<rss'))) {
    return { ok: false, error: '博客园 RSS 返回格式异常' };
  }
  const posts = parseRssEntries(xml);
  if (posts.length === 0) {
    return { ok: true, changed: false, cursor: JSON.stringify({ initialized: true, counts: {} }), events: [], summary: '博客园 RSS 暂无文章' };
  }

  const statRaw = await fetchText(`https://www.cnblogs.com/${encodeURIComponent(app)}/ajax/GetPostStat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: `https://www.cnblogs.com/${encodeURIComponent(app)}/` },
    body: JSON.stringify(posts.map((p) => p.postId)),
  });
  let stats;
  try { stats = JSON.parse(statRaw); } catch {
    return { ok: false, error: '博客园统计接口返回非 JSON' };
  }
  if (!Array.isArray(stats)) {
    return { ok: false, error: '博客园统计接口返回结构异常' };
  }
  const titleById = new Map(posts.map((p) => [p.postId, p.title]));
  const prevCounts = cursor.counts && typeof cursor.counts === 'object' ? cursor.counts : {};
  const initialized = Boolean(cursor.initialized);
  const nextCounts = { ...prevCounts };
  const events = [];

  for (const row of Array.isArray(stats) ? stats : []) {
    const postId = Number(row.postId);
    const count = Number(row.feedbackCount || 0);
    if (!postId) continue;
    const prev = Number(prevCounts[String(postId)] ?? 0);
    nextCounts[String(postId)] = count;
    if (!initialized || count <= prev) continue;
    const title = titleById.get(postId) || String(postId);
    events.push({
      eventType: 'comment.new',
      platform: 'cnblogs',
      rawEventId: `cnblogs:${postId}:count:${count}`,
      businessKey: `cnblogs:post:${postId}:count:${count}`,
      title: `博客园评论数增加 · ${title.slice(0, 48)}`,
      summary: `《${title}》评论数从 ${prev} 增至 ${count}（https://www.cnblogs.com/${app}/p/${postId}），请核对邮件通知或页面评论区。`,
      payload: {
        blogApp: app,
        postId,
        title,
        url: `https://www.cnblogs.com/${app}/p/${postId}`,
        previousCount: prev,
        feedbackCount: count,
      },
    });
  }

  const nextCursor = JSON.stringify({ initialized: true, counts: nextCounts });
  return {
    ok: true,
    changed: events.length > 0,
    cursor: nextCursor,
    events,
    summary: !initialized
      ? `已建立博客园 ${posts.length} 篇文章评论数基线`
      : events.length > 0
        ? `检测到 ${events.length} 篇博客园文章新增评论`
        : `博客园巡检 ${posts.length} 篇文章，暂无新增评论`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCnblogsProbe()
    .then((out) => console.log(JSON.stringify(out)))
    .catch((err) => {
      console.log(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      process.exitCode = 1;
    });
}

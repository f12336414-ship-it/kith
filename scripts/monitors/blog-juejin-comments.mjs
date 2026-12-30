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

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function runJuejinProbe({ userId, cursor = parseCursor(), postImpl = postJson } = {}) {
  const cfg = parseConfig();
  const uid = String(userId || cfg.userId || '').trim();
  if (!uid) return { ok: false, error: 'Missing Juejin userId in configJson' };

  const articles = [];
  let artCursor = '0';
  for (let page = 0; page < 3; page += 1) {
    const listData = await postImpl('https://api.juejin.cn/content_api/v1/article/query_list', {
      user_id: uid,
      sort_type: 2,
      cursor: artCursor,
    });
    if (listData?.err_no !== 0) {
      return { ok: false, error: listData?.err_msg || `err_no ${listData?.err_no}` };
    }
    const batch = Array.isArray(listData?.data) ? listData.data : [];
    articles.push(...batch);
    if (!listData?.has_more || !listData?.cursor || listData.cursor === artCursor) break;
    artCursor = String(listData.cursor);
  }
  const seen = new Set(Array.isArray(cursor.seenIds) ? cursor.seenIds.map(String) : []);
  const initialized = Boolean(cursor.initialized);
  const nextSeen = new Set(seen);
  const events = [];

  for (const item of articles) {
    const info = item.article_info || {};
    const articleId = String(item.article_id || info.article_id || '');
    if (!articleId || Number(info.comment_count || 0) <= 0) continue;
    let cmtCursor = '0';
    for (let cPage = 0; cPage < 5; cPage += 1) {
      const cmtRes = await postImpl('https://api.juejin.cn/interact_api/v1/comment/list', {
        item_id: articleId,
        item_type: 2,
        client_type: 2608,
        cursor: cmtCursor,
        limit: 20,
        sort: 0,
      });
      if (cmtRes?.err_no !== 0) {
        return { ok: false, error: cmtRes?.err_msg || `comment err_no ${cmtRes?.err_no}` };
      }
      const list = Array.isArray(cmtRes?.data) ? cmtRes.data : [];
      for (const c of list) {
        const ci = c.comment_info || {};
        const cid = String(c.comment_id || ci.comment_id || '');
        if (!cid) continue;
        nextSeen.add(cid);
        const authorId = String(ci.user_id || c.user_info?.user_id || '');
        if (!initialized || seen.has(cid) || authorId === uid) continue;
        const authorName = c.user_info?.user_name || authorId || '读者';
        events.push({
          eventType: 'comment.new',
          platform: 'juejin',
          rawEventId: `juejin:${articleId}:${cid}`,
          businessKey: `juejin:comment:${cid}`,
          title: `掘金新评论 · ${(info.title || articleId).slice(0, 48)}`,
          summary: `${authorName} 在《${info.title || articleId}》评论：${String(ci.comment_content || '').slice(0, 160)}`,
          payload: {
            articleId,
            articleTitle: info.title,
            articleUrl: `https://juejin.cn/post/${articleId}`,
            commentId: cid,
            authorId,
            authorName,
            content: ci.comment_content,
            ctime: ci.ctime,
          },
        });
      }
      if (!cmtRes?.has_more || !cmtRes?.cursor || cmtRes.cursor === cmtCursor) break;
      cmtCursor = String(cmtRes.cursor);
    }
  }

  const nextCursor = JSON.stringify({ initialized: true, seenIds: [...nextSeen].slice(-500) });
  return {
    ok: true,
    changed: events.length > 0,
    cursor: nextCursor,
    events,
    summary: !initialized
      ? `已建立掘金 ${articles.length} 篇文章评论基线`
      : events.length > 0
        ? `发现 ${events.length} 条掘金新评论`
        : `掘金巡检 ${articles.length} 篇文章，暂无新评论`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runJuejinProbe()
    .then((out) => console.log(JSON.stringify(out)))
    .catch((err) => {
      console.log(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      process.exitCode = 1;
    });
}

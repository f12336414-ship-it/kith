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

async function fetchJson(url, referer) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Origin: 'https://blog.csdn.net',
      ...(referer ? { Referer: referer } : {}),
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function runCsdnProbe({ username, cursor = parseCursor(), fetchImpl = fetchJson } = {}) {
  const cfg = parseConfig();
  const user = (username || cfg.username || '').trim();
  if (!user) return { ok: false, error: 'Missing CSDN username in configJson' };

  const articles = [];
  for (let page = 1; page <= 3; page += 1) {
    const listData = await fetchImpl(
      `https://blog.csdn.net/community/home-api/v1/get-business-list?page=${page}&size=20&businessType=blog&username=${encodeURIComponent(user)}`,
      `https://blog.csdn.net/${encodeURIComponent(user)}`
    );
    if (!listData || (listData.code !== undefined && listData.code !== 200) || !Array.isArray(listData?.data?.list)) {
      return { ok: false, error: listData?.msg || listData?.message || `CSDN list code ${listData?.code}` };
    }
    articles.push(...listData.data.list);
    if (listData.data.list.length < 20) break;
  }

  const seen = new Set(Array.isArray(cursor.seenIds) ? cursor.seenIds.map(String) : []);
  const prevCounts = cursor.counts && typeof cursor.counts === 'object' ? cursor.counts : {};
  const initialized = Boolean(cursor.initialized);
  const nextSeen = new Set(seen);
  const nextCounts = { ...prevCounts };
  const events = [];
  let commentFetches = 0;

  for (const art of articles) {
    const articleId = String(art.articleId || '');
    if (!articleId) continue;
    const count = typeof art.commentCount === 'number' ? art.commentCount : undefined;
    if (count !== undefined) nextCounts[articleId] = count;
    if (count === 0 || (initialized && count !== undefined && count <= Number(prevCounts[articleId] ?? 0))) continue;
    for (let cPage = 1; cPage <= 5; cPage += 1) {
      if (fetchImpl === fetchJson && commentFetches > 0) await new Promise((r) => setTimeout(r, 300));
      commentFetches += 1;
      const cmtData = await fetchImpl(
        `https://blog.csdn.net/phoenix/web/v1/comment/list/${encodeURIComponent(articleId)}?page=${cPage}&size=20`,
        art.url || `https://blog.csdn.net/${user}/article/details/${articleId}`
      );
      if (!cmtData || (cmtData.code !== undefined && cmtData.code !== 200) || !Array.isArray(cmtData?.data?.list)) {
        return { ok: false, error: cmtData?.msg || cmtData?.message || `CSDN comment code ${cmtData?.code}` };
      }
      const items = cmtData.data.list;
      for (const row of items) {
        const info = row.info || row;
        const cid = String(info.commentId || '');
        if (!cid) continue;
        nextSeen.add(cid);
        const author = String(info.userName || '');
        if (!initialized || seen.has(cid) || author.toLowerCase() === user.toLowerCase()) continue;
        events.push({
          eventType: 'comment.new',
          platform: 'csdn',
          rawEventId: `csdn:${articleId}:${cid}`,
          businessKey: `csdn:comment:${cid}`,
          title: `CSDN 新评论 · ${(art.title || articleId).slice(0, 48)}`,
          summary: `${info.nickName || author} 在《${art.title || articleId}》评论：${String(info.content || '').slice(0, 160)}`,
          payload: {
            articleId,
            articleTitle: art.title,
            articleUrl: art.url,
            commentId: cid,
            author,
            nickName: info.nickName,
            content: info.content,
            postTime: info.postTime,
          },
        });
      }
      if (items.length < 20) break;
    }
  }

  const nextCursor = JSON.stringify({ initialized: true, seenIds: [...nextSeen].slice(-500), counts: nextCounts });
  return {
    ok: true,
    changed: events.length > 0,
    cursor: nextCursor,
    events,
    summary: !initialized
      ? `已建立 CSDN ${articles.length} 篇文章评论基线`
      : events.length > 0
        ? `发现 ${events.length} 条 CSDN 新评论`
        : `CSDN 巡检 ${articles.length} 篇文章，暂无新评论`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCsdnProbe()
    .then((out) => console.log(JSON.stringify(out)))
    .catch((err) => {
      console.log(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      process.exitCode = 1;
    });
}

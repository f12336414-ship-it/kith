import fs from 'node:fs';
import path from 'node:path';
import type { ProactiveSignalInput } from '../../contracts/runtime-types.js';
import type { RadarConfig } from '../../contracts/settings-types.js';
import { parseFeedItems } from './feed-parser.js';

export interface SignalSource {
  readonly name: string;
  poll(config: RadarConfig, emit: (signal: ProactiveSignalInput) => Promise<void>): Promise<number>;
}

export class DirSignalSource implements SignalSource {
  readonly name = 'dir_watch';
  private readonly seenFiles = new Set<string>();

  async poll(config: RadarConfig, emit: (signal: ProactiveSignalInput) => Promise<void>): Promise<number> {
    let emitted = 0;
    for (const dirWatch of config.watchDirs) {
      if (!dirWatch.enabled || !dirWatch.path || !fs.existsSync(dirWatch.path)) continue;
      for (const entry of fs.readdirSync(dirWatch.path, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = path.join(dirWatch.path, entry.name);
        const id = dirWatch.id + ':' + full;
        if (this.seenFiles.has(id)) continue;
        const stat = fs.statSync(full);
        await emit({
          signalKey: `dir:${dirWatch.id}:${full}`,
          source: 'dir_watch',
          topicKey: dirWatch.topicKey,
          title: `新增文件: ${entry.name}`,
          detail: `监听目录检测到新文件 ${full} (${stat.size} bytes)`,
          cursorValue: String(stat.mtimeMs),
          urgency: 'normal',
          salienceDelta: 40,
        });
        this.seenFiles.add(id);
        emitted += 1;
      }
    }
    return emitted;
  }
}

export class FeedSignalSource implements SignalSource {
  readonly name = 'feed_watch';
  private readonly etags = new Map<string, string>();

  async poll(config: RadarConfig, emit: (signal: ProactiveSignalInput) => Promise<void>): Promise<number> {
    let emitted = 0;
    for (const feed of config.feeds) {
      if (!feed.enabled || !feed.url) continue;
      try {
        const headers: Record<string, string> = { 'User-Agent': 'Kith-Radar/1.0' };
        const etag = this.etags.get(feed.id);
        if (etag) headers['If-None-Match'] = etag;
        const res = await fetch(feed.url, { headers, signal: AbortSignal.timeout(8000) });
        if (res.status === 304 || !res.ok) continue;
        const nextEtag = res.headers.get('etag');
        const text = await res.text();
        const items = parseFeedItems(text, feed.url).slice(0, 20);
        if (items.length > 0) {
          for (const item of items) {
            await emit({
              signalKey: `feed:${feed.id}:${item.id}`,
              source: 'feed_watch',
              topicKey: feed.topicKey,
              title: item.title.slice(0, 120),
              detail: `${item.url ? item.url + ' — ' : ''}${item.summary}`.slice(0, 260),
              cursorValue: nextEtag ?? item.publishedAt ?? item.id,
              urgency: 'normal',
              salienceDelta: 35,
            });
            emitted += 1;
          }
        } else {
          const title = extractFeedTitle(text) || feed.url;
          await emit({
            signalKey: `feed:${feed.id}`,
            source: 'feed_watch',
            topicKey: feed.topicKey,
            title: `订阅更新: ${title.slice(0, 80)}`,
            detail: `来自 ${feed.url} 的新动态`,
            cursorValue: nextEtag ?? text.slice(0, 120),
            urgency: 'normal',
            salienceDelta: 35,
          });
          emitted += 1;
        }
        if (nextEtag) this.etags.set(feed.id, nextEtag);
      } catch {
        // Network failures in background watchers must never crash runtime.
      }
    }
    return emitted;
  }
}

function extractFeedTitle(raw: string): string {
  try {
    const json = JSON.parse(raw) as { tag_name?: string; name?: string };
    if (json.tag_name || json.name) return `${json.name ?? ''} ${json.tag_name ?? ''}`.trim();
  } catch {}
  const match = /<title[^>]*>([^<]+)<\/title>/i.exec(raw);
  return match ? match[1].trim() : '';
}

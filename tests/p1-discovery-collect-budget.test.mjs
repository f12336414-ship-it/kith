import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createDefaultDiscoveryCollectors } from '../dist/adapters/signals/discovery-collectors.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../dist/contracts/discovery-types.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { createDiscoveryTickRunner } from '../dist/runtime/background-jobs.js';
import { DiscoveryService } from '../dist/runtime/discovery-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p1-t17-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

test('T17: GitHub private filtering, HN gap watermark recovery, RSS cross-site GUID isolation, X pagination & pre-cursor retention', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const settingsStore = new SettingsStore(ws);
    let hn102Status = 503;
    let xPage2Fail = true;
    const xUrls = [];

    const rssBody = (site, guid, title) => `<?xml version="1.0"?><rss version="2.0"><channel><title>${site}</title>
      <item><guid>${guid}</guid><title>${title}</title><link>https://${site}.example/${guid}</link><description>Same post twice?</description></item>
      <item><guid>${guid}</guid><title>${title}</title><link>https://${site}.example/${guid}</link><description>Syndicated duplicate</description></item>
    </channel></rss>`;

    const fakeFetch = async (url) => {
      const s = String(url);
      if (s.includes('api.github.com')) {
        return new Response(JSON.stringify({
          items: [
            { id: 1, private: false, visibility: 'public', full_name: 'pub/ok', html_url: 'https://github.com/pub/ok', owner: { login: 'pub' }, description: 'Public' },
            { id: 2, private: true, visibility: 'private', full_name: 'corp/secret', html_url: 'https://github.com/corp/secret', owner: { login: 'corp' }, description: 'Private' },
            { id: 3, private: false, visibility: 'internal', full_name: 'corp/internal', html_url: 'https://github.com/corp/internal', owner: { login: 'corp' }, description: 'Internal' },
            { id: 4, full_name: 'corp/unknown-vis', html_url: 'https://github.com/corp/unknown-vis', owner: { login: 'corp' }, description: 'Unknown' },
          ],
        }), { status: 200 });
      }
      if (s.includes('newstories.json')) return new Response(JSON.stringify([103, 102, 101]), { status: 200 });
      if (s.includes('/item/101.json')) return new Response(JSON.stringify({ id: 101, title: 'HN 101', url: 'https://hn.example/101', time: 1797300000 }), { status: 200 });
      if (s.includes('/item/102.json')) {
        if (hn102Status !== 200) return new Response('unavailable', { status: hn102Status });
        return new Response(JSON.stringify({ id: 102, title: 'HN 102', url: 'https://hn.example/102', time: 1797300100 }), { status: 200 });
      }
      if (s.includes('/item/103.json')) return new Response(JSON.stringify({ id: 103, title: 'HN 103', url: 'https://hn.example/103', time: 1797300200 }), { status: 200 });
      if (s.includes('site-a.example')) return new Response(rssBody('site-a', 'post-1', 'Site A Post 1'), { status: 200 });
      if (s.includes('site-b.example')) return new Response(rssBody('site-b', 'post-1', 'Site B Post 1'), { status: 200 });
      if (s.includes('api.x.com')) {
        xUrls.push(s);
        const token = new URL(s).searchParams.get('pagination_token');
        if (!token) {
          return new Response(JSON.stringify({
            data: [{ id: '205', text: 'Tweet page 1 https://x.example/205', created_at: '2026-12-15T02:00:00Z' }],
            meta: { newest_id: '205', next_token: 'page2_tok' },
          }), { status: 200 });
        }
        if (xPage2Fail) return new Response('rate limited', { status: 429 });
        return new Response(JSON.stringify({
          data: [{ id: '204', text: 'Tweet page 2 https://x.example/204', created_at: '2026-12-15T01:00:00Z' }],
          meta: { newest_id: '204' },
        }), { status: 200 });
      }
      return new Response('', { status: 404 });
    };

    try {
      let paid = false;
      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors({
          fetchImpl: fakeFetch,
          getSecret: (k) => (k === 'GITHUB_TOKEN' ? 'ghp_token' : k === 'X_BEARER_TOKEN' ? 'x_tok' : undefined),
          isPaidApisEnabled: () => paid,
        }),
      });

      // 1. GitHub filters private/internal/unknown visibility when token is active.
      const gh = await svc.collectSource({ key: 'gh_main', source: 'github', enabled: true, query: 'agent' });
      assert.equal(gh.insertedItems, 1);
      const ghList = svc.listDiscoveries();
      assert.equal(ghList.length, 1);
      assert.equal(ghList[0].entityKey, 'github:pub/ok');

      // 2. HN [103, 102, 101] with 102=503 -> inserts 101 & 103, cursor stays <= 101, gap [102] saved; retry recovers 102 without duplicating 101/103.
      const hn1 = await svc.collectSource({ key: 'hn_new', source: 'hackernews', enabled: true, query: 'newstories' });
      assert.equal(hn1.insertedItems, 2);
      const cHn1 = store.discovery.getCursor('hn_new');
      assert.equal(cHn1.cursor, '101');
      assert.deepEqual(cHn1.gaps, ['102']);
      assert.match(hn1.gap ?? '', /102/);

      hn102Status = 200;
      const hn2 = await svc.collectSource({ key: 'hn_new', source: 'hackernews', enabled: true, query: 'newstories' });
      assert.equal(hn2.insertedItems, 1);
      const cHn2 = store.discovery.getCursor('hn_new');
      assert.equal(cHn2.cursor, '103');
      assert.equal(cHn2.gaps, undefined);
      assert.ok(svc.listDiscoveries().some((d) => d.title === 'HN 102'));

      // 3. Two RSS sites with identical GUID 'post-1' do NOT collide, and single-feed duplicate does NOT inflate sourceCount.
      const rA = await svc.collectSource({ key: 'rss_a', source: 'rss', enabled: true, url: 'https://site-a.example/feed.xml' });
      const rB = await svc.collectSource({ key: 'rss_b', source: 'rss', enabled: true, url: 'https://site-b.example/feed.xml' });
      assert.equal(rA.insertedItems, 1);
      assert.equal(rB.insertedItems, 1);
      const recA = svc.listDiscoveries().find((d) => d.entityKey === 'url:https://site-a.example/post-1');
      const recB = svc.listDiscoveries().find((d) => d.entityKey === 'url:https://site-b.example/post-1');
      assert.ok(recA && recB);
      assert.equal(recA.sourceCount, 1);
      assert.equal(recB.sourceCount, 1);

      // 4. X skipped when paidApisEnabled=false -> lastSuccessAt stays null, gapReason saved!
      const xSkip = await svc.collectSource({ key: 'x_ai', source: 'x', enabled: true, query: 'agent' });
      assert.equal(xSkip.ok, true);
      const cxSkip = store.discovery.getCursor('x_ai');
      assert.equal(cxSkip.lastSuccessAt, undefined);
      assert.match(cxSkip.gapReason ?? '', /paidApisEnabled=false/);

      // 5. X 2-page pagination failing on page 2 keeps original cursor & pagination_token, then completes on retry.
      paid = true;
      await svc.collectSource({ key: 'x_ai', source: 'x', enabled: true, query: 'agent' });
      const cxMid = store.discovery.getCursor('x_ai');
      assert.equal(cxMid.cursor, undefined, 'since_id must NOT advance past failed page 2');
      assert.ok(cxMid.paginationJson && cxMid.paginationJson.includes('page2_tok'));
      xPage2Fail = false;
      const xDone = await svc.collectSource({ key: 'x_ai', source: 'x', enabled: true, query: 'agent' });
      assert.equal(xDone.insertedItems, 1);
      const cxDone = store.discovery.getCursor('x_ai');
      assert.equal(cxDone.cursor, '205');
      assert.equal(cxDone.paginationJson, undefined);
      assert.match(xUrls[1], /pagination_token=page2_tok/);

      // 6. Setting maxScreenItemsPerRound=5 does NOT slice/discard 15 collected items when committing cursor!
      settingsStore.update({ discovery: { ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, maxScreenItemsPerRound: 5 } });
      const bigBatchSvc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: {
          rss: {
            source: 'rss',
            async collect() {
              return {
                ok: true,
                cursor: 'batch_15',
                items: Array.from({ length: 15 }, (_, i) => ({
                  source: 'rss', accountScope: 'public', rawItemId: `bulk-${i}`,
                  url: `https://bulk.example/p/${i}`, title: `Bulk ${i}`, summary: `Summary ${i}`,
                })),
              };
            },
          },
        },
      });
      const bulkRes = await bigBatchSvc.collectSource({ key: 'rss_bulk', source: 'rss', enabled: true, url: 'https://bulk.example/rss' });
      assert.equal(bulkRes.insertedItems, 15, 'must not drop items beyond maxScreenItemsPerRound before committing cursor');
    } finally {
      store.close();
    }
  });
});

test('T18 & T19: Discovery rounds/blocks unaffected by >200 feedback rows, stuck researching release, share non-starvation, and decoupled stages', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const settingsStore = new SettingsStore(ws);
    settingsStore.update({
      discovery: {
        ...DEFAULT_DISCOVERY_SETTINGS,
        enabled: true, maxRoundsPerDay: 2, maxDeepReadPerRound: 1, maxSharesPerDay: 2,
        quietHoursStart: '00:00', quietHoursEnd: '00:00', defaultCreationWorkstream: 'creator-ws',
      },
    });

    try {
      // Seed a blocked source early, then flood 250 feedback records (>200 old cap).
      store.discovery.recordFeedback({ scope: 'user', kind: 'block_source', sourceKey: 'spam_src' });
      for (let i = 0; i < 250; i++) {
        store.discovery.recordFeedback({ scope: 'kith', kind: 'dig_deeper', value: 1, note: `noise_${i}` });
      }
      assert.deepEqual(store.discovery.listBlockedSourceKeys(), ['spam_src']);

      const spamBatch = store.discovery.commitSourceBatch({
        sourceKey: 'spam_src', source: 'rss', accountScope: 'public', enabled: true, ok: true,
        checkedAt: '2026-12-15T04:00:00.000Z', nextRunAt: '2026-12-15T05:00:00.000Z',
        items: [{ source: 'rss', accountScope: 'public', rawItemId: 's1', url: 'https://spam.example/1', title: 'Spam', summary: 'Spam' }],
      });
      const spamId = spamBatch.affectedDiscoveryIds[0];

      // Seed 55 high-score ready candidates; first 50 already delivered to main_chat.
      const discIds = [];
      for (let i = 0; i < 55; i++) {
        const b = store.discovery.commitSourceBatch({
          sourceKey: 'good_src', source: 'github', accountScope: 'public', enabled: true, ok: true,
          checkedAt: '2026-12-15T04:00:00.000Z', nextRunAt: '2026-12-15T05:00:00.000Z',
          items: [{
            source: 'github', accountScope: 'public', rawItemId: `g_${i}`,
            url: `https://github.com/org/proj-${i}`, canonicalUrl: `https://github.com/org/proj-${i}`,
            entityKey: `github:org/proj-${i}`, title: `Project ${i}`, summary: `Detail ${i}`,
          }],
        });
        const id = b.affectedDiscoveryIds[0];
        discIds.push(id);
        store.discovery.upsertResearch({
          discoveryId: id, score: 90 - Math.floor(i / 10),
          status: 'ready', shareEligible: true, creationEligible: true,
          facts: [`Fact ${i}`],
        });
        if (i < 50) {
          const del = store.discovery.reserveDelivery({
            discoveryId: id, revision: 1, destinationKind: 'main_chat', destinationTarget: 'main', messageId: `m_${i}`,
          });
          store.discovery.updateDelivery(del.record.id, { status: 'accepted', messageId: `m_${i}` });
        }
      }

      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: {
          github: {
            source: 'github',
            async collect() { throw new Error('Network unreachable'); },
          },
        },
        messageRepo: store.messages,
        eventBus: bus,
        dispatchResearchTask: (input) => tasks.dispatchTask(input, undefined, { origin: 'discovery', readOnly: true, denyPlatformWrites: true }),
      });

      // Blocked source score stays -100 even after >250 feedback records.
      svc.recordFeedback({ discoveryId: spamId, scope: 'user', kind: 'less' });
      assert.equal(svc.getDiscovery(spamId).discovery.score, -100);

      // T19: Candidate #51 is NOT starved behind 50 already-delivered records!
      const futureDayMs = Date.now() + 2 * 86_400_000;
      const sharedRes = await svc.deliverSelectedShares(futureDayMs);
      assert.equal(sharedRes.shared.length, 2);
      assert.ok(discIds.slice(50).includes(sharedRes.shared[0].discoveryId));

      // T18: Create an expired researching record and a done-without-facts task -> both cleanly released!
      const stuckRec = store.discovery.commitSourceBatch({
        sourceKey: 'good_src', source: 'github', accountScope: 'public', enabled: true, ok: true,
        checkedAt: '2026-12-15T04:00:00.000Z', nextRunAt: '2026-12-15T05:00:00.000Z',
        items: [{ source: 'github', accountScope: 'public', rawItemId: 'stuck_1', url: 'https://github.com/org/stuck', entityKey: 'github:org/stuck', title: 'Stuck Repo', summary: 'Wait' }],
      }).affectedDiscoveryIds[0];
      store.discovery.upsertResearch({
        discoveryId: stuckRec, score: 75, status: 'researching', researchDeadlineAt: '2026-12-15T04:05:00.000Z',
      });
      assert.equal(store.discovery.releaseExpiredResearch('2026-12-15T04:10:00.000Z'), 1);
      assert.equal(svc.getDiscovery(stuckRec).discovery.status, 'candidate');

      const r1 = svc.dispatchAutoResearchRound(Date.parse('2026-12-14T17:00:00.000Z')); // 01:00 CST (2026-12-15)
      assert.ok(r1.dispatched);
      const t1 = store.tasks.getById(r1.dispatched.taskId);
      assert.equal(svc.getDiscovery(r1.dispatched.discoveryId).discovery.status, 'researching');
      // Worker finishes 'done' WITHOUT calling kith_discovery_save -> still releases researching!
      assert.equal(svc.onTaskCompleted({ taskId: t1.id, scopeId: 'ws:discovery', status: 'done', summary: 'done empty', finishedAt: new Date().toISOString() }, 'no save called', t1.payloadJson), true);
      assert.equal(svc.getDiscovery(r1.dispatched.discoveryId).discovery.status, 'candidate');

      // Second round succeeds on same CST day; third round hits maxRoundsPerDay=2 cap even with >250 feedback records in DB!
      const extraCand = store.discovery.commitSourceBatch({
        sourceKey: 'good_src', source: 'github', accountScope: 'public', enabled: true, ok: true,
        checkedAt: '2026-12-15T01:00:00.000Z', nextRunAt: '2026-12-15T02:00:00.000Z',
        items: [{ source: 'github', accountScope: 'public', rawItemId: 'extra_1', url: 'https://github.com/org/extra', entityKey: 'github:org/extra', title: 'Extra Repo', summary: 'More' }],
      }).affectedDiscoveryIds[0];
      store.discovery.upsertResearch({ discoveryId: extraCand, score: 78 });
      const r2 = svc.dispatchAutoResearchRound(Date.parse('2026-12-15T02:00:00.000Z')); // 10:00 CST (2026-12-15)
      assert.ok(r2.dispatched);
      const r3 = svc.dispatchAutoResearchRound(Date.parse('2026-12-15T11:00:00.000Z')); // 19:00 CST (2026-12-15)
      assert.equal(r3.skippedReason, 'daily_cap');

      // T19: Decoupled background stage runner continues downstream stages when collect throws, and skips when stopped!
      let researchRan = 0, shareRan = 0, createRan = 0;
      const runner = createDiscoveryTickRunner({
        async collectDueSources() { throw new Error('collector outage'); },
        dispatchAutoResearchRound() { researchRan++; return {}; },
        async deliverSelectedShares() { shareRan++; return { shared: [] }; },
        dispatchAutoCreationHandoffs() { createRan++; return []; },
      }, () => false);
      const stages1 = await runner();
      assert.equal(stages1.collect, 'error');
      assert.equal(stages1.research, 'ok');
      assert.equal(stages1.share, 'ok');
      assert.equal(stages1.create, 'ok');
      assert.equal(researchRan, 1);
      assert.equal(shareRan, 1);
      assert.equal(createRan, 1);

      const stoppedRunner = createDiscoveryTickRunner({
        async collectDueSources() { return []; },
        dispatchAutoResearchRound() { throw new Error('should not run'); },
        async deliverSelectedShares() { throw new Error('should not run'); },
        dispatchAutoCreationHandoffs() { throw new Error('should not run'); },
      }, () => true);
      const stages2 = await stoppedRunner();
      assert.deepEqual(stages2, { collect: 'skipped', research: 'skipped', share: 'skipped', create: 'skipped' });
    } finally {
      store.close();
    }
  });
});

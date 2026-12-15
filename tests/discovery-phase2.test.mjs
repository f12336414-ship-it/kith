import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompositeNotifier } from '../dist/adapters/channels/im-notifier.js';
import { createDiscoveryRoutes } from '../dist/adapters/channels/web-routes-discovery.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createDefaultDiscoveryCollectors } from '../dist/adapters/signals/discovery-collectors.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../dist/contracts/discovery-types.js';
import { isQuietHours } from '../dist/domain/discovery/sharing.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { DiscoveryService } from '../dist/runtime/discovery-service.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import { discoveryCardHtml, discoverySourceSummary } from '../web/growth-discovery.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-disc-p2-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeStubNotifier(dest, log) {
  return {
    destination: () => dest,
    async notify(title, body, urgency) {
      log.push({ dest, title, body, urgency });
    },
  };
}

function seedCandidate(store, { sourceKey = 'gh_ai', rawItemId, url, title, summary, score = 60, facts = [], kithTake, openQuestions = [], topics = ['ai'], shareEligible = false }) {
  const res = store.discovery.commitSourceBatch({
    sourceKey, source: 'github', accountScope: 'public', enabled: true, ok: true,
    checkedAt: '2026-12-15T04:00:00.000Z', nextRunAt: '2026-12-15T05:00:00.000Z',
    items: [{
      source: 'github', accountScope: 'public', rawItemId, url, canonicalUrl: url,
      entityKey: `github:demo/${rawItemId}`, title, summary, topics, publishedAt: '2026-12-15T03:00:00.000Z',
    }],
  });
  const id = res.affectedDiscoveryIds[0];
  store.discovery.upsertResearch({ discoveryId: id, score, facts, kithTake, openQuestions, shareEligible });
  return id;
}

test('Phase 2: Zero messages when unready, quiet hours respected, daily cap enforced, and restart-safe idempotency', async () => {
  assert.equal(isQuietHours(new Date('2026-12-15T15:30:00.000Z'), '22:00', '08:00', 'Asia/Shanghai'), true); // 23:30 CST
  assert.equal(isQuietHours(new Date('2026-12-15T04:30:00.000Z'), '22:00', '08:00', 'Asia/Shanghai'), false); // 12:30 CST

  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    let store = createSqliteStorage(dbPath, ws);
    const settingsStore = new SettingsStore(ws);
    settingsStore.update({
      discovery: {
        ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, timezone: 'Asia/Shanghai',
        quietHoursStart: '22:00', quietHoursEnd: '08:00', maxSharesPerDay: 1,
      },
    });
    const sentIm = [];
    const notifier = new CompositeNotifier([makeStubNotifier('qq:app1:owner', sentIm)]);
    const makeSvc = (s) => new DiscoveryService({
      repo: s.discovery,
      getSettings: () => settingsStore.get().discovery,
      collectors: createDefaultDiscoveryCollectors(),
      messageRepo: s.messages,
      eventBus: new EventBus(),
      notifier,
    });

    try {
      // 1. Weak candidate (no facts, no kithTake, single source, score < 35) -> 0 messages.
      const weakId = seedCandidate(store, {
        rawItemId: 'weak-1', url: 'https://github.com/demo/weak-1', title: 'Weak Repo', summary: 'Bare', score: 25,
      });
      const svc1 = makeSvc(store);
      const rWeak = await svc1.deliverSelectedShares(Date.parse('2026-12-15T04:30:00.000Z'));
      assert.equal(rWeak.shared.length, 0);
      assert.equal(store.messages.listRecent(20, 'main').length, 0);

      // 2. Ready candidates during quiet hours (23:30 CST = 15:30Z) -> skipped quiet_hours, 0 messages.
      const topId = seedCandidate(store, {
        rawItemId: 'plant-1', url: 'https://github.com/demo/plant-1', title: 'Plant Timelapse Protest',
        summary: 'Old phone timelapse', score: 85, kithTake: '用老手机拍植物抗议动画', facts: ['仓库含实测样片'],
      });
      const secondId = seedCandidate(store, {
        rawItemId: 'agent-2', url: 'https://github.com/demo/agent-2', title: 'Second Candidate',
        summary: 'Another', score: 70, kithTake: '第二候选', facts: ['有独立评测'],
      });
      assert.ok(weakId && topId && secondId);

      const rQuiet = await svc1.deliverSelectedShares(Date.parse('2026-12-15T15:30:00.000Z'));
      assert.equal(rQuiet.skippedReason, 'quiet_hours');
      assert.equal(store.messages.listRecent(20, 'main').length, 0);

      // 3. Outside quiet hours (12:30 CST = 04:30Z): cap=1 delivers ONLY topId.
      const rDay = await svc1.deliverSelectedShares(Date.parse('2026-12-15T04:30:00.000Z'));
      assert.equal(rDay.shared.length, 1);
      assert.equal(rDay.shared[0].discoveryId, topId);
      assert.equal(store.messages.listRecent(20, 'main').length, 1);
      assert.equal(sentIm.length, 0, 'privateShareTarget unset must send 0 IM messages');

      // 4. Restart simulation: reopen SQLite & raise cap to 3 -> same revision is NOT re-pushed.
      store.close();
      store = createSqliteStorage(dbPath, ws);
      settingsStore.update({ discovery: { ...settingsStore.get().discovery, maxSharesPerDay: 3 } });
      const svc2 = makeSvc(store);
      const rRestart = await svc2.deliverSelectedShares(Date.parse('2026-12-15T05:00:00.000Z'));
      assert.equal(rRestart.shared.length, 1);
      assert.equal(rRestart.shared[0].discoveryId, secondId, 'already-delivered topId must not re-send after restart');
      const rNoDup = await svc2.deliverSelectedShares(Date.parse('2026-12-15T05:05:00.000Z'));
      assert.equal(rNoDup.shared.length, 0);

      // 5. Substantive revision bump allows one updated share.
      store.discovery.upsertResearch({ discoveryId: topId, facts: ['新增夜间红外误判实测修复'], bumpRevision: true });
      const rRev = await svc2.deliverSelectedShares(Date.parse('2026-12-15T05:10:00.000Z'));
      assert.equal(rRev.shared.length, 1);
      assert.equal(rRev.shared[0].discoveryId, topId);
    } finally {
      store.close();
    }
  });
});

test('Phase 2: Multi-channel IM isolation (0 leakage), follow-up original evidence, and natural feedback', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const settingsStore = new SettingsStore(ws);
    const qqLog = [], wxLog = [], tgLog = [], desktopLog = [];
    const notifier = new CompositeNotifier([
      makeStubNotifier('desktop', desktopLog),
      makeStubNotifier('qq:app1:me', qqLog),
      makeStubNotifier('wx:bot1:me', wxLog),
      makeStubNotifier('tg:999', tgLog),
    ]);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);

    try {
      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors(),
        messageRepo: store.messages,
        eventBus: bus,
        notifier,
        dispatchResearchTask: (input) => tasks.dispatchTask(input),
      });

      const targets = svc.listShareTargets();
      assert.deepEqual(targets.map((t) => t.id), ['qq:app1:me', 'wx:bot1:me', 'tg:999']);

      const id = seedCandidate(store, {
        rawItemId: 'plant-eye', url: 'https://github.com/demo/plant-eye', title: 'Plant Eye',
        summary: 'Vision moisture detector', score: 80, topics: ['vision'],
        kithTake: '通过叶片下垂角度与土壤反光判断是否缺水。',
        facts: ['实测基于 MobileNetV3 叶片倾角分类'],
        openQuestions: ['作者尚未给出夜间低光照误判对比数据'],
      });

      // Unknown target never broadcasts to other enabled channels.
      settingsStore.update({ discovery: { ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, privateShareTarget: 'qq:missing' } });
      await svc.deliverSelectedShares(Date.parse('2026-12-15T04:00:00.000Z'));
      assert.equal(qqLog.length + wxLog.length + tgLog.length + desktopLog.length, 0);

      // Configured QQ private target receives ONLY that discovery on revision 2, 0 leakage elsewhere.
      store.discovery.upsertResearch({ discoveryId: id, bumpRevision: true });
      settingsStore.update({ discovery: { ...settingsStore.get().discovery, privateShareTarget: 'qq:app1:me' } });
      await svc.deliverSelectedShares(Date.parse('2026-12-15T04:10:00.000Z'));
      assert.equal(qqLog.length, 1);
      assert.equal(wxLog.length, 0);
      assert.equal(tgLog.length, 0);
      assert.equal(desktopLog.length, 0);

      // Follow-up in main chat resolves shared message -> injects facts & original URLs.
      const msg = store.messages.listRecent(5, 'main').find((m) => m.id.startsWith('discovery-share-'));
      assert.ok(msg && msg.content.includes(id));
      assert.equal(store.discovery.findDiscoveryByMessageId(msg.id)?.discovery.id, id);
      const hint = svc.resolveChatContext('它怎么识别的？仓库在哪？');
      assert.ok(hint);
      assert.match(hint, /MobileNetV3/);
      assert.match(hint, /https:\/\/github\.com\/demo\/plant-eye/);

      // Single "少看这类" lowers score moderately (not -100 permanent lockout).
      const beforeScore = svc.getDiscovery(id).discovery.score;
      const lessReceipt = svc.resolveChatContext('少看这类');
      assert.match(lessReceipt ?? '', /kind=less/);
      const afterLess = svc.getDiscovery(id).discovery.score;
      assert.ok(afterLess < beforeScore && afterLess > -100);

      // "继续挖" / dig_deeper dispatches a budgeted read-only ws:discovery task.
      const digRes = svc.recordFeedback({ discoveryId: id, scope: 'user', kind: 'dig_deeper' });
      assert.ok(digRes.taskId);
      const digTask = store.tasks.getById(digRes.taskId);
      assert.equal(digTask.sideEffect, false);
      assert.equal(digTask.scopeId, 'ws:discovery');

      // Explicit block_source immediately drops candidate score to -100.
      svc.recordFeedback({ discoveryId: id, scope: 'user', kind: 'block_source', sourceKey: 'gh_ai' });
      assert.equal(svc.getDiscovery(id).discovery.score, -100);
    } finally {
      store.close();
    }
  });
});

test('Phase 2: HTTP API routes and Growth Discovery UI escaping & controls', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const settingsStore = new SettingsStore(ws);
    const notifier = new CompositeNotifier([makeStubNotifier('wx:bot1:owner', [])]);
    try {
      const id = seedCandidate(store, {
        rawItemId: 'xss-1', url: 'https://github.com/demo/xss-1', title: '<img src=x onerror=alert(1)>',
        summary: 'Summary <script>bad()</script>', score: 75, kithTake: 'Kith 视角',
        facts: ['实测事实 <script>1</script>'], openQuestions: ['待核实问题'],
      });
      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors(),
        messageRepo: store.messages,
        notifier,
      });
      const routes = createDiscoveryRoutes({
        getSettings: () => svc.getSettings(),
        updateSettings: (p) => settingsStore.update({ discovery: { ...svc.getSettings(), ...p } }).discovery,
        listDiscoveries: (q) => svc.listDiscoveries(q),
        getDiscovery: (x) => svc.getDiscovery(x),
        listCursors: () => svc.listCursors(),
        listShareTargets: () => svc.listShareTargets(),
        collectDueSources: (n, k) => svc.collectDueSources(n, k),
        deliverSelectedShares: (n) => svc.deliverSelectedShares(n),
        applyFeedback: (i) => svc.recordFeedback({ ...i, scope: 'user' }),
      });

      const call = async (method, urlPath, body) => {
        let code = 0, payload;
        await routes.handle({
          method, url: new URL(`http://127.0.0.1:3190${urlPath}`),
          readJson: async () => body ?? {}, sendJson: (s, d) => { code = s; payload = d; },
        });
        return { code, payload };
      };

      const upd = await call('PUT', '/api/discovery/settings', { enabled: true, privateShareTarget: 'wx:bot1:owner', maxSharesPerDay: 2 });
      assert.equal(upd.code, 200);
      assert.equal(upd.payload.settings.privateShareTarget, 'wx:bot1:owner');

      const list = await call('GET', '/api/discovery');
      assert.equal(list.code, 200);
      assert.deepEqual(list.payload.shareTargets.map((t) => t.id), ['wx:bot1:owner']);

      const fb = await call('POST', `/api/discovery/${id}/feedback`, { kind: 'bookmark' });
      assert.equal(fb.code, 200);
      assert.equal(fb.payload.feedback.kind, 'bookmark');

      const html = discoveryCardHtml(svc.getDiscovery(id), 0);
      assert.doesNotMatch(html, /<script>|<img /);
      assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
      assert.match(html, /data-fb="dig_deeper"/);
      assert.match(html, /data-create="make_video"/);
      assert.match(html, /data-fb="block_source"/);
      assert.match(html, /href="https:\/\/github\.com\/demo\/xss-1"/);
      assert.match(discoverySourceSummary([{ sourceKey: 'gh_ai', source: 'github', enabled: true, consecutiveFailures: 0 }]), /gh_ai/);

      const gv = fs.readFileSync(path.resolve('web/growth-view.js'), 'utf8');
      assert.match(gv, /button\.getAttribute\(`data-\$\{attribute\}`\)/);
      assert.doesNotMatch(gv, /button\.dataset\[attribute\]/);
      assert.ok(gv.indexOf("inbox = $('growth-inbox')") < gv.indexOf("choose('ops-tab'"));
      assert.match(gv, /inbox\.hidden\s*=\s*activeTab\s*===\s*'discovery'\s*\|\|\s*!count;/);
    } finally {
      store.close();
    }
  });
});

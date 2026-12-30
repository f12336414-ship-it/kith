import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiscoveryRoutes } from '../dist/adapters/channels/web-routes-discovery.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { fetchPublicDiscoveryPage, isPrivateOrReservedIp } from '../dist/adapters/capabilities/discovery-fetch.js';
import { createDefaultDiscoveryCollectors } from '../dist/adapters/signals/discovery-collectors.js';
import { stripHtml } from '../dist/adapters/signals/feed-parser.js';
import { FeedSignalSource } from '../dist/adapters/signals/signal-sources.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../dist/contracts/discovery-types.js';
import { canonicalizeUrl, extractEntityKey } from '../dist/domain/discovery/canonicalize.js';
import { computeExplorationMix, scoreDiscoveryCandidate } from '../dist/domain/discovery/scoring.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { DiscoveryService } from '../dist/runtime/discovery-service.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-disc-p1-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeWorkstreamEnv(ws) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const notices = [];
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
  const proactive = new ProactiveEngine(store.proactive, mem, {
    async notify(t, b, u) { notices.push({ t, b, u }); },
  }, bus);
  const activity = new WorkstreamActivityTracker({
    eventBus: bus, artifacts: store.artifacts, findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  activity.start();
  const workstreams = new WorkstreamService({
    memory: mem, artifacts: store.artifacts, tasks, proactive,
    skills: { listSkills: () => [], readSkill: () => null },
    workstreamRepo: store.workstreams, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
    activity, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions,
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events,
    proactive, schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: '{"ok":true,"events":[]}', stderr: '', timedOut: false }; } },
    eventBus: bus,
  });
  runtime.start();
  return {
    bus, store, tasks, workstreams, runtime,
    close() {
      runtime.dispose();
      activity.dispose();
      workstreams.dispose();
      proactive.dispose();
      store.close();
    },
  };
}

test('Canonicalization & cross-source 3-to-1 merge without false title merging', async () => {
  assert.equal(
    canonicalizeUrl('https://Example.COM/posts/1/?utm_source=hn&b=2&a=1#frag'),
    'https://example.com/posts/1?a=1&b=2',
  );
  assert.equal(
    extractEntityKey({ source: 'hackernews', rawItemId: '99', url: 'https://github.com/Foo/Plant-Guard.git?utm_source=hn' }),
    'github:foo/plant-guard',
  );
  assert.deepEqual(computeExplorationMix(10), { known: 5, followLeads: 3, serendipity: 2 });

  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      assert.ok(store.getSchemaVersion() >= 13);
      let paidCalls = 0;
      const fakeFetch = async (url) => {
        const s = String(url);
        if (s.includes('api.x.com')) {
          paidCalls += 1;
          return new Response(JSON.stringify({
            data: [{
              id: 'x_901',
              text: 'Cool desk monitor https://t.co/abc',
              author_id: 'alice',
              created_at: '2026-12-15T03:00:00Z',
              entities: { urls: [{ expanded_url: 'https://github.com/foo/plant-guard.git' }] },
            }],
            meta: { newest_id: 'x_901' },
          }), { status: 200 });
        }
        if (s.includes('api.github.com')) {
          return new Response(JSON.stringify({
            items: [{
              id: 7001, full_name: 'foo/plant-guard', html_url: 'https://github.com/foo/plant-guard',
              owner: { login: 'foo' }, description: 'Timelapse plant guard', topics: ['vision', 'edge'],
              pushed_at: '2026-12-15T01:00:00Z', stargazers_count: 88, language: 'Python',
            }],
          }), { status: 200, headers: { etag: 'W/"gh1"' } });
        }
        if (s.includes('showstories.json')) return new Response(JSON.stringify([101, 102, 103]), { status: 200 });
        if (s.includes('/item/101.json')) {
          return new Response(JSON.stringify({
            id: 101, title: 'Show HN: Plant Guard', by: 'bob', time: 1797300000,
            url: 'https://github.com/foo/plant-guard?utm_source=hn',
          }), { status: 200 });
        }
        if (s.includes('/item/102.json')) {
          return new Response(JSON.stringify({
            id: 102, title: 'Build a local AI agent', by: 'c1', time: 1797300100, url: 'https://example.org/a1',
          }), { status: 200 });
        }
        if (s.includes('/item/103.json')) {
          return new Response(JSON.stringify({
            id: 103, title: 'Build a local AI agent', by: 'c2', time: 1797300200, url: 'https://example.org/a2',
          }), { status: 200 });
        }
        if (s.includes('broken.rss')) return new Response('bad gateway', { status: 502 });
        return new Response('', { status: 404 });
      };

      const settingsStore = new SettingsStore(ws);
      settingsStore.update({
        discovery: {
          ...DEFAULT_DISCOVERY_SETTINGS,
          enabled: true,
          paidApisEnabled: false,
          sources: [
            { key: 'gh_ai', source: 'github', enabled: true, query: 'plant guard' },
            { key: 'hn_show', source: 'hackernews', enabled: true, query: 'showstories' },
            { key: 'x_default', source: 'x', enabled: true, query: 'plant guard' },
            { key: 'bad_rss', source: 'rss', enabled: true, url: 'https://broken.rss/feed.xml', intervalSec: 120 },
          ],
        },
      });

      let allowPaidX = false;
      const service = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors({
          fetchImpl: fakeFetch,
          getSecret: (k) => (k === 'X_BEARER_TOKEN' ? 'tok' : undefined),
          isPaidApisEnabled: () => allowPaidX,
        }),
      });

      const firstRun = await service.collectDueSources(1_797_304_000_000);
      assert.equal(paidCalls, 0, 'X paid API must stay off when paidApisEnabled is false');
      const xSummary = firstRun.find((r) => r.sourceKey === 'x_default');
      assert.equal(xSummary.ok, true);
      assert.match(xSummary.gap ?? '', /paidApisEnabled=false/);

      const badSummary = firstRun.find((r) => r.sourceKey === 'bad_rss');
      assert.equal(badSummary.ok, false);
      const badCursor = store.discovery.getCursor('bad_rss');
      assert.equal(badCursor.consecutiveFailures, 1);
      assert.ok(Date.parse(badCursor.nextRunAt) > 1_797_304_000_000);

      // Same-title HN posts 102 and 103 MUST remain two distinct discovery records.
      let list = service.listDiscoveries();
      const sameTitle = list.filter((d) => d.title === 'Build a local AI agent');
      assert.equal(sameTitle.length, 2);

      // Now simulate X opt-in: 3rd mention of foo/plant-guard merges into existing discovery.
      allowPaidX = true;
      await service.collectDueSources(1_797_305_000_000, 'x_default');
      assert.equal(paidCalls, 1);

      list = service.listDiscoveries();
      const plant = list.find((d) => d.entityKey === 'github:foo/plant-guard');
      assert.ok(plant);
      assert.equal(plant.sourceCount, 3);
      const detail = service.getDiscovery(plant.id);
      assert.deepEqual(detail.items.map((i) => i.source).sort(), ['github', 'hackernews', 'x']);

      // Audience feedback must NOT affect personal discovery scoring.
      const audienceFb = [
        { id: 'f1', discoveryId: plant.id, scope: 'audience:douyin', kind: 'less', value: 10, createdAt: '2026-12-15T00:00:00Z' },
      ];
      const baseScore = scoreDiscoveryCandidate({ discoveryId: plant.id, sourceCount: 3, feedback: audienceFb, nowMs: 1_797_305_000_000 });
      const userFb = [{ id: 'f2', discoveryId: plant.id, scope: 'user', kind: 'bookmark', value: 1, createdAt: '2026-12-15T00:00:00Z' }];
      const boostedScore = scoreDiscoveryCandidate({ discoveryId: plant.id, sourceCount: 3, feedback: userFb, nowMs: 1_797_305_000_000 });
      assert.ok(boostedScore > baseScore);
    } finally {
      store.close();
    }
  });
});

test('FeedSignalSource emits per-item signals even for identical titles and respects 304', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls += 1;
    if (calls === 2) {
      assert.equal(init.headers['If-None-Match'], '"etag-1"');
      return new Response('', { status: 304, headers: { etag: '"etag-1"' } });
    }
    return new Response(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Dev Feed</title>
        <item><guid>p1</guid><title>Weekly Digest</title><link>https://a.example/1</link><description>First post</description></item>
        <item><guid>p2</guid><title>Weekly Digest</title><link>https://a.example/2</link><description>Second post</description></item>
      </channel></rss>`, { status: 200, headers: { etag: '"etag-1"' } });
  };
  try {
    const emitted = [];
    const src = new FeedSignalSource();
    const cfg = { pollIntervalMs: 60000, watchDirs: [], feeds: [{ id: 'dev', url: 'https://a.example/rss.xml', topicKey: 'discovery', enabled: true }] };
    const count1 = await src.poll(cfg, async (s) => { emitted.push(s); });
    const count2 = await src.poll(cfg, async (s) => { emitted.push(s); });
    assert.equal(count1, 2);
    assert.equal(count2, 0);
    assert.deepEqual(emitted.map((e) => e.signalKey), ['feed:dev:p1', 'feed:dev:p2']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Event cancellation, pause/resume settlement, retry backoff protection, and login recovery carry eventIds & autonomy', async () => {
  await withTempWs(async (ws) => {
    const env = makeWorkstreamEnv(ws);
    try {
      env.workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha', status: 'active', autonomy: 'draft', goal: 'Handle events' });

      // 1. Ingest evt1, let it dispatch, then cancel task -> event must return to queued & re-flush when active.
      env.runtime.getEventRouter().routeEvent({
        source: 'monitor', sourceAccount: 'gh', eventType: 'release.new', platform: 'github',
        rawEventId: 'r1', businessKey: 'repo:1', targetSlug: 'alpha', title: 'R1', summary: 'Release 1',
      });
      await new Promise((r) => setImmediate(r));
      const t1 = env.store.tasks.listActive().find((t) => t.kind === 'workstream-step');
      assert.ok(t1);
      assert.equal(env.store.events.listPendingBySlug('alpha')[0].status, 'dispatched');

      const lifecycle = new TaskLifecycleService(env.store.tasks);
      lifecycle.cancel(t1.id, { receipt: { taskId: t1.id, status: 'cancelled', summary: 'cancelled', finishedAt: new Date().toISOString() } });
      env.bus.emit('task.cancelled', { taskId: t1.id });
      await new Promise((r) => setImmediate(r));
      // Audit #4 invariant: single-task cancellation freezes event in needs_check and refuses automatic flush.
      assert.equal(env.store.events.listBySlug('alpha')[0].status, 'needs_check');
      assert.equal(env.runtime.getEventRouter().flushWorkstream('alpha'), false);

      // Routing a fresh event flushes into t2, and completing t2 while paused verifies it cleanly.
      const ev1b = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'gh', eventType: 'release.new', platform: 'github',
        rawEventId: 'r1b', businessKey: 'repo:1b', targetSlug: 'alpha', title: 'R1b', summary: 'Release 1b',
      }).record;
      assert.equal(env.runtime.getEventRouter().flushWorkstream('alpha'), true);
      const t2 = env.store.tasks.listActive().find((t) => t.kind === 'workstream-step' && t.id !== t1.id);
      assert.ok(t2, 'subsequent event flush must dispatch cleanly');

      // 2. While workstream is paused, completing t2 settles event cleanly (with trusted action receipt), then resume flushes next queued event.
      env.workstreams.updateWorkstream('alpha', { status: 'paused' });
      const act2 = env.store.actions.reserve({ id: 'act_t2', taskId: t2.id, scopeId: 'ws:alpha', platform: 'github', account: 'gh', actionType: 'reply', targetKey: 'repo:1b', contentHash: 'h1' });
      env.store.actions.finish({ actionId: act2.actionId, status: 'confirmed', externalUrl: 'https://github.com/demo/repo/issues/1#1b' }, { taskId: t2.id, scopeId: 'ws:alpha' }, 'reserved', 'adapter');
      const r2 = { taskId: t2.id, scopeId: 'ws:alpha', status: 'done', summary: 'done t2', finishedAt: new Date().toISOString() };
      const c2 = lifecycle.claim(t2);
      lifecycle.complete(t2.id, c2.attempt.id, r2);
      env.runtime.onTaskCompleted(env.store.tasks.getById(t2.id), r2, 'done t2');
      assert.equal(env.store.events.listBySlug('alpha').find((e) => e.id === ev1b.id).status, 'verified');

      env.runtime.getEventRouter().routeEvent({
        source: 'monitor', sourceAccount: 'gh', eventType: 'release.new', platform: 'github',
        rawEventId: 'r2', businessKey: 'repo:2', targetSlug: 'alpha', title: 'R2', summary: 'Release 2',
      });
      assert.equal(env.store.tasks.listActive().filter((t) => t.kind === 'workstream-step').length, 0);
      env.runtime.updateAndResume('alpha', { status: 'active' });
      const t3 = env.store.tasks.listActive().find((t) => t.kind === 'workstream-step');
      assert.ok(t3, 'resuming paused workstream flushes queued event');

      // 3. Failed step scheduling delayed retry MUST NOT be stolen/bypassed by sweep flushWorkstream.
      const r3Fail = { taskId: t3.id, scopeId: 'ws:alpha', status: 'failed', summary: 'network timeout 503', finishedAt: new Date().toISOString() };
      const c3 = lifecycle.claim(t3);
      lifecycle.complete(t3.id, c3.attempt.id, r3Fail);
      env.runtime.onTaskCompleted(env.store.tasks.getById(t3.id), r3Fail, 'network timeout 503');
      const retryPending = env.store.schedule.pendingActions().find((a) => a.slug === 'alpha' && a.key.startsWith('retry:'));
      assert.ok(retryPending && retryPending.dueAt > Date.now());
      assert.equal(env.runtime.getEventRouter().flushWorkstream('alpha'), false, 'sweep must not bypass delayed retry backoff');
      // Even with a fresh dueAt on the retry action, its owned eventIds are excluded from duplicate evt: flush.
      assert.ok(JSON.parse(retryPending.payloadJson).data.eventIds.length === 1);

      // 4. Login wait preserves draft autonomy and queued eventIds on recovery.
      env.store.schedule.cancelActions('alpha', 'retry');
      env.workstreams.updateWorkstream('alpha', { waitFor: 'login:github', waitReason: 'need login' });
      const triggered = env.runtime.handleLoginResolved('github', 'ws:alpha');
      assert.equal(triggered, true);
      const t4 = env.store.tasks.listActive().find((t) => t.kind === 'workstream-step' && t.id !== t3.id);
      assert.ok(t4);
      const p4 = JSON.parse(t4.payloadJson);
      assert.equal(p4.autonomy, 'draft');
      assert.ok(Array.isArray(p4.trigger?.data?.eventIds) && p4.trigger.data.eventIds.length === 1);
    } finally {
      env.close();
    }
  });
});

test('ws:discovery enforces strict read-only permissions and HTTP discovery endpoints work end-to-end', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const scope = 'ws:discovery';
      const baseCtx = { scopeId: scope, fullWorkstream: true, workspaceDir: ws, cwd: ws, allowedWriteRoots: [ws], trustedBrowserServers:new Set(['browser-use']) };
      const denyTools = [
        { toolName: 'mcp__kith-core__kith_action_reserve', kind: 'other', title: 'publish', rawInput: { platform: 'douyin', account: 'kith', actionType: 'publish', content: 'hi' } },
        { toolName: 'mcp__kith-core__kith_action_reserve', kind: 'other', title: 'draft', rawInput: { platform: 'douyin', account: 'kith', actionType: 'draft_save', content: 'hi' } },
        { toolName: 'mcp__kith-core__kith_memory_save', kind: 'other', title: 'mem', rawInput: { target: 'core', content: 'leak' } },
        { toolName: 'mcp__kith-core__kith_sandbox_exec', kind: 'other', title: 'sbx', rawInput: { workDir: 'tmp', command: 'echo hi' } },
        { toolName: 'mcp__browser-use__browser_click', kind: 'execute', title: 'click', rawInput: { index: 1 } },
      ];
      for (const req of denyTools) {
        const d = decideTaskPermission({ sessionId: 's', options: [], ...req }, baseCtx);
        assert.equal(d.decision, 'deny', `${req.title} must be denied in ws:discovery`);
      }

      const allowRead = decideTaskPermission({
        sessionId: 's', options: [], toolName: 'mcp__browser-use__browser_extract', kind: 'other', title: 'extract', rawInput: { code: 'extract()' },
      }, baseCtx);
      assert.equal(allowRead.decision, 'allow');

      const allowPublic = decideTaskPermission({
        sessionId: 's', options: [], toolName: 'mcp__kith-core__kith_read_public_page', kind: 'read', title: 'read github', rawInput: { platform: 'github' },
      }, baseCtx);
      assert.equal(allowPublic.decision, 'allow');

      // Internal discovery handlers reject non-discovery tasks and accept ws:discovery tasks (when originated from discovery).
      const tasks = new TaskStoreService(store.tasks, new EventBus(), undefined, store.approvals);
      const discTask = tasks.dispatchTask(
        { kind: 'discovery-research', title: 'Discover', project: 'discovery', queueProfile: 'workspace' },
        undefined,
        { origin: 'discovery', readOnly: true, denyPlatformWrites: true, allowDiscoveryReadOnly: true },
      ).task;
      const otherTask = tasks.dispatchTask({ kind: 'workstream-step', title: 'Douyin', project: 'douyin-ops', queueProfile: 'workspace' }).task;
      const handlers = createInternalToolHandlers({
        workspaceDir: ws, workstreams: { updateWorkstream: () => null },
        memory: { search: () => [], saveCore: () => '', listLessons: () => [], upsertLesson: () => ({}), readProject: () => '', writeProject: () => {} },
        tasks, cancelTask: async () => ({ cancelled: false }), sandbox: { name: 'x', exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
        skillLoader: { listSkills: () => [], readSkill: () => null }, evolution: { listRuns: () => [], runSelfHeal: async () => ({}) },
        proactive: { scheduleWakeup: () => {} }, loginPrompts: { requestLogin: async () => ({ ok: false }) },
        discoveryRepo: store.discovery,
      });

      const fakeFetch = async () => new Response(JSON.stringify({
        items: [{ id: 88, full_name: 'demo/agent', html_url: 'https://github.com/demo/agent', owner: { login: 'demo' }, description: 'Demo repo' }],
      }), { status: 200 });
      const service = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => ({ ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, sources: [{ key: 'gh', source: 'github', enabled: true, query: 'agent' }] }),
        collectors: createDefaultDiscoveryCollectors({ fetchImpl: fakeFetch }),
      });
      const routes = createDiscoveryRoutes({
        getSettings: () => service.getSettings(), listDiscoveries: (q) => service.listDiscoveries(q),
        getDiscovery: (id) => service.getDiscovery(id), listCursors: () => service.listCursors(),
        collectDueSources: (n, k) => service.collectDueSources(n, k),
      });

      const call = async (method, urlPath, body) => {
        let code = 0, payload;
        const ok = await routes.handle({
          method, url: new URL(`http://127.0.0.1:3190${urlPath}`),
          readJson: async () => body ?? {},
          sendJson: (status, data) => { code = status; payload = data; },
        });
        return { ok, code, payload };
      };
      const col = await call('POST', '/api/discovery/collect', {});
      assert.equal(col.code, 200);
      const listed = await call('GET', '/api/discovery?limit=10');
      assert.equal(listed.code, 200);
      assert.equal(listed.payload.items.length, 1);
      const id = listed.payload.items[0].id;

      await assert.rejects(handlers.discoverySave({ discoveryId: id, kithTake: 'hijack' }, { lane: 'task', taskId: otherTask.id }), /ws:discovery/);
      const saved = await handlers.discoverySave({ discoveryId: id, facts: ['Stars verified'], status: 'ready' }, { lane: 'task', taskId: discTask.id });
      assert.equal(saved.ok, true);
      assert.equal(saved.discovery.status, 'ready');

      const detail = await call('GET', `/api/discovery/${id}`);
      assert.equal(detail.code, 200);
      assert.deepEqual(detail.payload.discovery.facts, ['Stars verified']);
      await assert.rejects(call('GET', '/api/discovery/missing_id'), (e) => e.statusCode === 404);

      assert.equal(stripHtml('toolchain &#x2F; IDE &#39;ok&#39; &#47; test'), "toolchain / IDE 'ok' / test");
      for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
        assert.equal(isPrivateOrReservedIp(ip), true, `expected private/reserved IP blocked: ${ip}`);
      }
      assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
      assert.equal(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946'), false);
      await assert.rejects(fetchPublicDiscoveryPage('https://example.com/', { lane: 'chat' }), /Task required/);
      await assert.rejects(fetchPublicDiscoveryPage('http://example.com/', { lane: 'task', taskId: 't1' }), /HTTPS/);
      await assert.rejects(fetchPublicDiscoveryPage('https://127.0.0.1/', { lane: 'task', taskId: 't1' }), /blocked/);
      await assert.rejects(fetchPublicDiscoveryPage('https://localhost/', { lane: 'task', taskId: 't1' }), /blocked/);
      assert.equal(decideTaskPermission({
        sessionId: 's', options: [], toolName: 'mcp__kith-core__kith_discovery_fetch', kind: 'read', title: 'fetch discovery', rawInput: { url: 'https://gremlins.dev/0.9/usage/agents/' },
      }, baseCtx).decision, 'allow');
    } finally {
      store.close();
    }
  });
});

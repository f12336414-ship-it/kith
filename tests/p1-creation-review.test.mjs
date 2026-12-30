import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiscoveryRoutes } from '../dist/adapters/channels/web-routes-discovery.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createDefaultDiscoveryCollectors } from '../dist/adapters/signals/discovery-collectors.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../dist/contracts/discovery-types.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { DiscoveryService } from '../dist/runtime/discovery-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { initGrowthDiscovery } from '../web/growth-discovery.js';

const HEADER_ONLY_24B_MP4 = Buffer.from([
  0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
  0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);
const VALID_MP4 = Buffer.from(
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMWbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAACgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAkB0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAACgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAAoAAAAAAABAAAAAAG4bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAyAAAAAgBVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABY21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAASNzdGJsAAAAv3N0c2QAAAAAAAAAAQAAAK9hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDEgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANWF2Y0MBZAAK/+EAGGdkAAqs2UQmwEQAAAMABAAAAwDIPEiWWAEABmjr48siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAI7GAAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAQAAAgAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAAC2wAAAAEAAAAUc3RjbwAAAAAAAAABAAADRgAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTAxAAAACGZyZWUAAALjbWRhdAAAAq4GBf//qtxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjMgMDQ4MGNiMCAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0yIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtZXM9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj0yNSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAACVliIQAK//+2OfzLKf02rvwrMSZiqXDqy9r4GQm3R0JYLgNYPaJ',
  'base64',
);

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p1-t20-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function seedReady(store, key, score) {
  const id = store.discovery.commitSourceBatch({
    sourceKey: 'gh_ai', source: 'github', accountScope: 'public', enabled: true, ok: true,
    checkedAt: '2026-12-15T04:00:00.000Z', nextRunAt: '2026-12-15T05:00:00.000Z',
    items: [{
      source: 'github', accountScope: 'public', rawItemId: key,
      url: `https://github.com/demo/${key}`, canonicalUrl: `https://github.com/demo/${key}`,
      entityKey: `github:demo/${key}`, title: `Repo ${key}`, summary: `Summary ${key}`,
    }],
  }).affectedDiscoveryIds[0];
  store.discovery.upsertResearch({
    discoveryId: id, score, creationEligible: true, shareEligible: true, facts: [`Verified ${key}`],
  });
  return id;
}

test('T20: No hardcoded douyin-ops default, auto-handoff skips blocked slot, atomic revise rollback & conflict guard', async () => {
  // Static check: default settings and source files have zero hardcoded 'douyin-ops'.
  assert.equal(DEFAULT_DISCOVERY_SETTINGS.defaultCreationWorkstream, undefined);
  for (const rel of [
    'src/contracts/discovery-types.ts',
    'src/adapters/config/discovery-settings.ts',
    'src/runtime/discovery-creation.ts',
    'web/growth-discovery.js',
  ]) {
    assert.equal(fs.readFileSync(path.join(process.cwd(), rel), 'utf8').includes('douyin-ops'), false, `${rel} must not hardcode douyin-ops`);
  }

  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const settingsStore = new SettingsStore(ws);

    try {
      const id1 = seedReady(store, 'topic-one', 90);
      const id2 = seedReady(store, 'topic-two', 70);
      let failDispatch = false;
      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors(),
        dispatchCreationTask: (i, persistTask) => {
          if (failDispatch) throw new Error('Dispatch down');
          return tasks.dispatchTask(i, undefined, { origin: 'discovery', persistTask });
        },
        hashArtifact: (rel) => store.artifacts.hashArtifact?.(rel) ?? null,
        inspectArtifact: (rel) => store.artifacts.inspectArtifact?.(rel) ?? null,
      });

      // 1. Unset defaultCreationWorkstream preserves topic and creates 0 tasks (HTTP 400).
      assert.throws(() => svc.handoffToCreation({ discoveryId: id1 }), (e) => e.code === 'TARGET_WORKSTREAM_REQUIRED');
      assert.deepEqual(svc.dispatchAutoCreationHandoffs(), []);
      assert.equal(store.tasks.list(20).length, 0);

      // 2. Configure explicit target workstream; if top candidate's default angle was rejected, auto-handoff moves to id2!
      settingsStore.update({ discovery: { ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, defaultCreationWorkstream: 'creator-a' } });
      const firstDel = svc.handoffToCreation({ discoveryId: id1 });
      const mp4First = store.artifacts.offloadArtifactBinary(firstDel.taskId, 'p1.mp4', VALID_MP4);
      svc.onTaskCompleted({ taskId: firstDel.taskId, scopeId: 'ws:creator-a', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() }, `/api/artifacts?path=${encodeURIComponent(mp4First)}&raw=1`);
      svc.reviewCreationDelivery({ deliveryId: firstDel.delivery.id, action: 'reject', reason: '不拍第一条' });

      const autoNext = svc.dispatchAutoCreationHandoffs();
      assert.equal(autoNext.length, 1);
      assert.equal(autoNext[0].delivery.discoveryId, id2, 'must skip rejected candidate id1 and dispatch id2');

      // 3. Complete id2 with valid preview, then fail dispatch during revise -> old card rolls back cleanly!
      const mp4Two = store.artifacts.offloadArtifactBinary(autoNext[0].taskId, 'p2.mp4', VALID_MP4);
      svc.onTaskCompleted({ taskId: autoNext[0].taskId, scopeId: 'ws:creator-a', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() }, `/api/artifacts?path=${encodeURIComponent(mp4Two)}&raw=1`);
      failDispatch = true;
      assert.throws(() => svc.reviewCreationDelivery({ deliveryId: autoNext[0].delivery.id, action: 'revise', reason: '重拍开场', clientKey: 'ck_fail' }), /Dispatch down/);
      const afterFail = store.discovery.getDelivery(autoNext[0].delivery.id);
      assert.equal(afterFail.decisionStatus, 'awaiting_review', 'failed revise MUST keep old card awaiting_review');
      assert.equal(afterFail.decisionReason, undefined);
      assert.equal(store.discovery.listDeliveries({ discoveryId: id2, destinationKind: 'workstream_creation' }).length, 1);

      // 4. Succeed revise with clientKey -> idempotent replay returns same revision, concurrent second call without same clientKey gets 409 CONFLICT!
      failDispatch = false;
      const rev1 = svc.reviewCreationDelivery({ deliveryId: autoNext[0].delivery.id, action: 'revise', reason: '加快节奏', clientKey: 'ck_ok' });
      const replay = svc.reviewCreationDelivery({ deliveryId: autoNext[0].delivery.id, action: 'revise', reason: '加快节奏', clientKey: 'ck_ok' });
      assert.equal(replay.revision.taskId, rev1.revision.taskId);
      assert.throws(
        () => svc.reviewCreationDelivery({ deliveryId: autoNext[0].delivery.id, action: 'revise', reason: '另一个标签页点修改', clientKey: 'ck_other_tab' }),
        (e) => e.code === 'CONFLICT',
      );
      const routes = createDiscoveryRoutes({
        getSettings: () => svc.getSettings(),
        listDiscoveries: (q) => svc.listDiscoveries(q),
        getDiscovery: (x) => svc.getDiscovery(x),
        listCursors: () => svc.listCursors(),
        collectDueSources: () => Promise.resolve([]),
        handoffToCreation: (i) => svc.handoffToCreation(i),
        reviewCreationDelivery: (i) => svc.reviewCreationDelivery(i),
      });
      await assert.rejects(
        routes.handle({
          method: 'POST', url: new URL(`http://127.0.0.1:3190/api/discovery/deliveries/${autoNext[0].delivery.id}/review`),
          readJson: async () => ({ action: 'select', expectedSha256: afterFail.previewSha256 }),
          sendJson: () => {},
        }),
        (e) => e.statusCode === 409,
      );
    } finally {
      store.close();
    }
  });
});

test('T21: Artifact validation rejects empty output, result.md, foreign-task MP4, and corrupt bytes while separating script_ready', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const settingsStore = new SettingsStore(ws);
    settingsStore.update({ discovery: { ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, defaultCreationWorkstream: 'creator-v' } });

    try {
      const discId = seedReady(store, 'media-val', 95);
      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors(),
        dispatchCreationTask: (i) => tasks.dispatchTask(i),
        hashArtifact: (rel) => store.artifacts.hashArtifact?.(rel) ?? null,
        inspectArtifact: (rel) => store.artifacts.inspectArtifact?.(rel) ?? null,
      });

      const cases = [
        { angle: 'empty', out: '完成了，看看吧', expectStatus: 'failed', expectDecision: undefined },
        { angle: 'result-only', make: (tid) => store.artifacts.offloadArtifact(tid, 'result.md', '# done'), expectStatus: 'failed', expectDecision: undefined },
        { angle: 'foreign-mp4', make: () => store.artifacts.offloadArtifactBinary('task_other_task_999', 'stolen.mp4', VALID_MP4), expectStatus: 'failed', expectDecision: undefined },
        { angle: 'corrupt-mp4', make: (tid) => store.artifacts.offloadArtifactBinary(tid, 'bad.mp4', Buffer.from('not-a-real-mp4-stream')), expectStatus: 'failed', expectDecision: undefined },
        { angle: 'header-only-mp4', make: (tid) => store.artifacts.offloadArtifactBinary(tid, 'stub.mp4', HEADER_ONLY_24B_MP4), expectStatus: 'failed', expectDecision: undefined },
        { angle: 'script-md', make: (tid) => store.artifacts.offloadArtifact(tid, 'storyboard.md', '# Shot 1\nHook'), expectStatus: 'accepted', expectDecision: 'script_ready' },
        { angle: 'valid-mp4', make: (tid) => store.artifacts.offloadArtifactBinary(tid, 'final.mp4', VALID_MP4), expectStatus: 'accepted', expectDecision: 'awaiting_review' },
      ];

      for (const c of cases) {
        const h = svc.handoffToCreation({ discoveryId: discId, angleKey: c.angle });
        const rel = c.make ? c.make(h.taskId) : undefined;
        const rawOut = c.out ?? `/api/artifacts?path=${encodeURIComponent(rel)}&raw=1`;
        svc.onTaskCompleted({ taskId: h.taskId, scopeId: 'ws:creator-v', status: 'done', summary: 'done', finishedAt: new Date().toISOString() }, rawOut);
        const del = store.discovery.getDelivery(h.delivery.id);
        assert.equal(del.status, c.expectStatus, `${c.angle}: expected status=${c.expectStatus}`);
        assert.equal(del.decisionStatus, c.expectDecision, `${c.angle}: expected decisionStatus=${c.expectDecision}`);
      }
    } finally {
      store.close();
    }
  });
});

test('T22: Discovery UI review handler honors prompt Cancel (0 requests), empty reject confirm (1 request), double-click guard, and 409 refresh', async () => {
  const requests = [];
  const toasts = [];
  let promptQueue = [];
  let nextApiImpl = async (url, opts) => {
    requests.push({ url, opts });
    return { ok: true };
  };

  function parseAttrs(tag) {
    const dataset = {};
    let disabled = false;
    const re = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let m;
    while ((m = re.exec(tag)) !== null) {
      if (m[1] === 'disabled') disabled = true;
      if (m[1].startsWith('data-') && m[2] !== undefined) {
        const camel = m[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[camel] = m[2].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      }
    }
    return { dataset, disabled };
  }

  let parsedButtons = [];
  const rootEl = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(val) {
      this._html = val;
      parsedButtons = [];
      const rowButtons = [];
      const rowStub = { querySelectorAll: () => rowButtons };
      for (const m of val.matchAll(/<button\b([^>]*)>/g)) {
        const attrs = parseAttrs(m[1]);
        if (!attrs.dataset.review) continue;
        const btn = {
          dataset: attrs.dataset,
          disabled: attrs.disabled,
          onclick: null,
          closest(sel) {
            if (sel === '.disc-creation-row') return rowStub;
            if (sel === '.disc-card') return { dataset: { discId: 'disc_ui_1' } };
            return null;
          },
        };
        rowButtons.push(btn);
        parsedButtons.push(btn);
      }
    },
    querySelectorAll(sel) {
      if (sel === '.disc-card [data-review]') return parsedButtons;
      return [];
    },
  };
  const badgeEl = { textContent: '0' };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = { getElementById: (id) => (id === 'growth-discovery' ? rootEl : id === 'growth-disc-count' ? badgeEl : null) };
  globalThis.window = { prompt: () => (promptQueue.length ? promptQueue.shift() : null) };

  try {
    let apiCalls = 0;
    const ctrl = initGrowthDiscovery({
      api: async (url, opts) => {
        if (url === '/api/discovery?limit=30') {
          return {
            items: [{ id: 'disc_ui_1', status: 'shared', title: 'UI Demo', summary: 'S', score: 80, sourceCount: 2, facts: [], openQuestions: [], topics: [] }],
            cursors: [], settings: { defaultCreationWorkstream: 'creator-ui' }, shareTargets: [],
          };
        }
        if (url === '/api/discovery/disc_ui_1') {
          return {
            discovery: { id: 'disc_ui_1', status: 'shared', title: 'UI Demo', summary: 'S', score: 80, sourceCount: 2, facts: [], openQuestions: [], topics: [] },
            items: [],
            deliveries: [{
              id: 'ddel_ui_1', discoveryId: 'disc_ui_1', revision: 1,
              destinationKind: 'workstream_creation', destinationTarget: 'creator-ui',
              angleKey: 'default', status: 'accepted', decisionStatus: 'awaiting_review',
              previewPath: 'artifacts/task_1/final.mp4', previewSha256: 'abc12345',
            }],
          };
        }
        apiCalls++;
        return nextApiImpl(url, opts);
      },
      showToast: (t) => toasts.push(t),
      refreshStatus: () => {},
    });

    await ctrl.refresh();
    const getBtn = (action) => parsedButtons.find((b) => b.dataset.review === action);

    // 1. Cancel on reject (prompt === null) -> 0 API requests!
    promptQueue = [null];
    getBtn('reject').onclick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(apiCalls, 0);

    // 2. Confirm empty on reject (prompt === '') -> 1 API request!
    promptQueue = [''];
    getBtn('reject').onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(apiCalls, 1);
    assert.equal(JSON.parse(requests.at(-1).opts.body).action, 'reject');

    // 3. Cancel on revise (prompt === null) -> 0 API requests; non-empty prompt -> 1 request & double-click blocked!
    promptQueue = [null];
    getBtn('revise').onclick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(apiCalls, 1);

    let resolveInFlight;
    nextApiImpl = (url, opts) => new Promise((resolve) => {
      requests.push({ url, opts });
      resolveInFlight = () => resolve({ ok: true, revision: { taskId: 'task_rev' } });
    });
    promptQueue = ['改前3秒', '不该发出的第二次'];
    const reviseBtn = getBtn('revise');
    reviseBtn.onclick();
    assert.equal(reviseBtn.disabled, true);
    reviseBtn.onclick(); // double click while disabled
    assert.equal(apiCalls, 2);
    resolveInFlight();
    await new Promise((r) => setTimeout(r, 20));

    // 4. HTTP 409 triggers automatic refresh() so stale card syncs.
    let listRefreshes = 0;
    let status409 = false;
    const ctrl2 = initGrowthDiscovery({
      api: async (url, opts) => {
        if (url === '/api/discovery?limit=30') {
          listRefreshes++;
          return {
            items: [{ id: 'disc_ui_1', status: 'shared', title: 'UI Demo', summary: 'S', score: 80, sourceCount: 2, facts: [], openQuestions: [], topics: [] }],
            cursors: [], settings: { defaultCreationWorkstream: 'creator-ui' }, shareTargets: [],
          };
        }
        if (url === '/api/discovery/disc_ui_1') {
          return {
            discovery: { id: 'disc_ui_1', status: 'shared', title: 'UI Demo', summary: 'S', score: 80, sourceCount: 2, facts: [], openQuestions: [], topics: [] },
            items: [],
            deliveries: [{
              id: 'ddel_ui_1', discoveryId: 'disc_ui_1', revision: 1,
              destinationKind: 'workstream_creation', destinationTarget: 'creator-ui',
              angleKey: 'default', status: 'accepted', decisionStatus: status409 ? 'selected' : 'awaiting_review',
              previewPath: 'artifacts/task_1/final.mp4', previewSha256: 'abc12345',
            }],
          };
        }
        status409 = true;
        requests.push({ url, opts });
        throw Object.assign(new Error('该预览已处理，请刷新页面'), { status: 409 });
      },
      showToast: (t) => toasts.push(t),
    });
    await ctrl2.refresh();
    const beforeRefresh = listRefreshes;
    getBtn('select').onclick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(listRefreshes, beforeRefresh + 1, '409 conflict must trigger automatic refresh()');
    assert.equal(getBtn('select'), undefined, 'after refresh, selected card hides select button');
    assert.ok(toasts.some((t) => t.includes('已处理')));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

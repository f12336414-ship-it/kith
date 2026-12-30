import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  beginCdpTabLease,
  listCdpPageTabs,
  openOrFocusCdpTab,
  pruneCdpTabs,
} from '../dist/adapters/browser/cdp-profile.js';
import { BrowserSessionCoordinator } from '../dist/adapters/browser/browser-session-coordinator.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkerStallWatchdog } from '../dist/runtime/tasks/worker-stall-watchdog.js';
import { isTransientFailureSummary } from '../dist/runtime/memory/lesson-selector.js';
import { TRANSIENT_FAILURE_RE } from '../dist/runtime/workstreams/workstream-recovery.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-tabstall-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

async function startMockCdp(initialUrls) {
  let seq = 1;
  let tabs = initialUrls.map((url) => ({ id: `tab_${seq++}`, type: 'page', url }));
  const srv = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([...tabs, { id: 'sw_1', type: 'service_worker', url: 'https://x.com/sw.js' }]));
      return;
    }
    if (u.startsWith('/json/close/')) {
      const id = decodeURIComponent(u.slice('/json/close/'.length));
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx >= 0) { tabs.splice(idx, 1); res.writeHead(200); res.end('Target is closing'); }
      else { res.writeHead(404); res.end('Not found'); }
      return;
    }
    if (u.startsWith('/json/activate/')) {
      const id = decodeURIComponent(u.slice('/json/activate/'.length));
      if (tabs.some((t) => t.id === id)) { res.writeHead(200); res.end('Target activated'); }
      else { res.writeHead(404); res.end('Not found'); }
      return;
    }
    if (u.startsWith('/json/new?')) {
      const targetUrl = decodeURIComponent(u.slice('/json/new?'.length));
      const tab = { id: `tab_${seq++}`, type: 'page', url: targetUrl };
      tabs.push(tab);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(tab));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  return {
    cdpUrl: `http://127.0.0.1:${addr.port}`,
    tabs: () => [...tabs],
    open(url) { const t = { id: `tab_${seq++}`, type: 'page', url }; tabs.push(t); return t; },
    close: () => new Promise((r) => srv.close(r)),
  };
}

test('pruneCdpTabs & beginCdpTabLease close task-opened tabs and duplicate/excess tabs while keeping >=1 tab', async () => {
  const cdp = await startMockCdp([
    'https://x.com/MBene99866',
    'https://x.com/MBene99866', // duplicate
    'about:blank',
    'https://mp.csdn.net/',
    'https://www.cnblogs.com/',
    'https://juejin.cn/',
  ]);
  try {
    const release = await beginCdpTabLease(cdp.cdpUrl, 2);
    // Task opens 3 new tabs during execution
    cdp.open('https://i.cnblogs.com/posts/edit');
    cdp.open('https://juejin.cn/editor');
    cdp.open('https://about.blank');
    assert.equal((await listCdpPageTabs(cdp.cdpUrl)).length, 9);

    // Releasing lease closes task-opened tabs + duplicates + trims excess stale tabs down to cap=2
    await release();
    const after = await listCdpPageTabs(cdp.cdpUrl);
    assert.equal(after.length, 2);

    // Even when 8 tabs exist before opening a new tab, openOrFocusCdpTab prunes before creating
    for (let i = 0; i < 6; i++) cdp.open(`https://example.com/${i}`);
    const newId = await openOrFocusCdpTab(cdp.cdpUrl, 'https://example.com/fresh');
    assert.ok(newId);
    assert.ok((await listCdpPageTabs(cdp.cdpUrl)).length <= 5);

    // Prune never closes the final remaining tab
    const pruned = await pruneCdpTabs(cdp.cdpUrl, { maxIdleTabs: 0 });
    assert.ok(pruned.remaining >= 1);
    assert.equal((await listCdpPageTabs(cdp.cdpUrl)).length, 1);
  } finally {
    await cdp.close();
  }
});

test('WorkerStallWatchdog pauses during waiting_approval and aborts hung worker cleanly while releasing browser tabs', async () => {
  await withTempDir(async (ws) => {
    const cdp = await startMockCdp(['https://cnblogs.com/']);
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus);
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const locks = new ResourceLockManager(store.locks);

    // Unit test pause-on-waiting_approval behavior
    let paused = true;
    let fired = 0;
    const wd = new WorkerStallWatchdog(35, () => paused, () => { fired++; });
    wd.start();
    await delay(65);
    assert.equal(fired, 0, 'Watchdog must NOT fire while waiting for human approval');
    paused = false;
    await delay(65);
    assert.equal(fired, 1, 'Watchdog fires cleanly once resumed and stalled');
    wd.stop();

    // End-to-end TaskLaneManager hung session + browser tab release
    let releaseCalled = 0;
    let cancelledCalled = 0;
    const manager = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine: {
        name: 'stub-acp',
        async createSession() {
          return {
            engine: 'stub-acp',
            async prompt() {
              cdp.open('https://i.cnblogs.com/posts');
              cdp.open('https://i.cnblogs.com/posts/new');
              return await new Promise(() => {}); // hang forever until cancelled!
            },
            async cancel() { cancelledCalled++; },
            async close() {},
          };
        },
      },
      sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      capabilityServer: { getMcpServerConfig: () => ({ type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/task', headers: [] }) },
      externalMcps: {
        listConfigs: () => [{ name: 'browser-use', transport: 'stdio', command: 'echo', args: [], env: { BU_CDP_URL: cdp.cdpUrl }, allowedLanes: ['task'], tags: ['browser'], enabled: true }],
        getServersForLane: () => [{ name: 'browser-use', command: 'echo', args: [], env: [{ name: 'BU_CDP_URL', value: cdp.cdpUrl }] }],
      },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      proactive,
      messageRepo: store.messages,
      billing: { record() {} },
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
      beginBrowserLease: async (url) => {
        const inner = await beginCdpTabLease(url, 2);
        return async () => { releaseCalled++; await inner(); };
      },
      stallTimeoutMs: 70,
    });

    try {
      const { task } = tasks.dispatchTask({ kind: 'ops', title: 'Stalled browser reconcile', payload: { mcpTags: ['browser'] } });
      await delay(250);
      const saved = store.tasks.getById(task.id);
      assert.equal(saved.status, 'failed');
      assert.match(saved.receipt.summary, /Worker stalled/);
      assert.equal(TRANSIENT_FAILURE_RE.test(saved.receipt.summary), true);
      assert.equal(isTransientFailureSummary(saved.receipt.summary), false); // allow retry or lesson handling explicitly
      assert.ok(cancelledCalled >= 1);
      assert.equal(releaseCalled, 1);
      assert.equal((await listCdpPageTabs(cdp.cdpUrl)).length, 1, 'Task-opened tabs cleaned up on stall abort');
      assert.equal(locks.listActive().length, 0, 'Resource locks released cleanly');
    } finally {
      await manager.dispose();
      proactive.dispose();
      store.close();
      await cdp.close();
    }
  });
});

test('BrowserSessionCoordinator protects human-pinned tabs, coordinates browser profile locks, and reuses redirected site tabs', async () => {
  await withTempDir(async (ws) => {
    const cdp = await startMockCdp(['https://juejin.cn/', 'https://x.com/home']);
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const locks = new ResourceLockManager(store.locks);
    let kicked = 0;
    const coordinator = new BrowserSessionCoordinator({ locks, onLockReleased: () => { kicked++; } });
    try {
      const releaseTask = await coordinator.beginTaskLease(cdp.cdpUrl, 2);
      const taskTab = cdp.open('https://juejin.cn/editor');

      // Concurrent human login opens CSDN AFTER task start and gets redirected to passport.csdn.net
      const humanLease = coordinator.acquireHumanLease({ ownerId: 'login_csdn', cdpUrl: cdp.cdpUrl, profileName: 'default' });
      assert.equal(humanLease.lockAcquired, true);
      const csdnTab = cdp.open('https://passport.csdn.net/login');
      humanLease.pinTarget(csdnTab.id);

      // Background task cannot claim browser:default while human login holds it
      assert.equal(locks.acquire('task_blocked', ['browser:default']).acquired, false);

      // Task lease release must close taskTab, trim excess, and NEVER close human-pinned csdnTab
      await releaseTask();
      const remaining = await listCdpPageTabs(cdp.cdpUrl);
      assert.equal(remaining.some((t) => t.id === csdnTab.id), true, 'Human-pinned tab survived task pruning');
      assert.equal(remaining.some((t) => t.id === taskTab.id), false, 'Unpinned task tab was pruned');

      // openOrFocusCdpTab focuses redirected passport.csdn.net for mp.csdn.net instead of opening a duplicate
      const matchedCsdn = await openOrFocusCdpTab(cdp.cdpUrl, 'https://mp.csdn.net/', {
        protectedIds: coordinator.getProtectedTargetIds(cdp.cdpUrl),
      });
      assert.equal(matchedCsdn, csdnTab.id);

      // Releasing human lease frees resource lock and kicks queued tasks; skipLock does not contend with task lock
      humanLease.release();
      assert.equal(kicked, 1);
      assert.equal(locks.listActive().length, 0);
      assert.equal(locks.acquire('task_holder', ['browser:default']).acquired, true);
      const taskPromptLease = coordinator.acquireHumanLease({
        ownerId: 'task_login', cdpUrl: cdp.cdpUrl, profileName: 'default', skipLock: true, targetId: csdnTab.id,
      });
      assert.equal(taskPromptLease.lockAcquired, false);
      assert.equal(coordinator.getProtectedTargetIds(cdp.cdpUrl).has(csdnTab.id), true);
      taskPromptLease.release();
      locks.releaseAll('task_holder');
    } finally {
      coordinator.dispose();
      store.close();
      await cdp.close();
    }
  });
});

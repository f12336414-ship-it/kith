import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { LoginPromptManager } from '../dist/runtime/sessions/login-prompt-manager.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { matchesLoginWait } from '../dist/runtime/workstreams/workstream-recovery.js';
import { reserveRule } from '../dist/runtime/permissions/permission-target.js';
import { taskLimits } from '../dist/runtime/permissions/permission-session.js';
import { WorkerStallWatchdog } from '../dist/runtime/tasks/worker-stall-watchdog.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-loginsync-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

test('LoginPromptManager reuses workstream prompts from Settings, wakes matching workstreams via canonical site names, and avoids noisy idle emissions', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus);
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const skills = new SkillLoader(ws, parseFrontmatter);
    const workstreams = new WorkstreamService({
      memory: mem, artifacts: store.artifacts, tasks, proactive, skills,
      workstreamRepo: store.workstreams, actionRepo: store.actions, eventBus: bus,
    });
    const runtime = new WorkstreamRuntime({
      workspaceDir: ws, workstreams, tasks, taskRepo: store.tasks, actionRepo: store.actions, proactive,
      schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
      sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      eventBus: bus,
    });
    runtime.start();

    let currentSettings = {
      sites: [
        { id: 'juejin', name: '掘金', url: 'https://juejin.cn/creator/home', authMode: 'browser', secretPrefix: 'JUEJIN' },
        { id: 'github', name: 'GitHub', url: 'https://github.com/', authMode: 'token', secretPrefix: 'GITHUB' },
      ],
    };
    const secretMap = new Map();
    const secrets = {
      get: (k) => secretMap.get(k),
      set: (k, v) => secretMap.set(k, v),
      remove: (k) => secretMap.delete(k),
    };
    const settings = { get: () => currentSettings, update: (p) => { currentSettings = { ...currentSettings, ...p }; return currentSettings; } };
    const browser = { cdpUrl: 'http://127.0.0.1:9222', isRunning: async () => true, openUrl: async () => ({ launched: true, alreadyRunning: true, cdpUrl: 'http://127.0.0.1:9222', message: 'ok' }) };
    const resolvedEvents = [];
    bus.on('login.resolved', (ev) => resolvedEvents.push(ev));

    const mgr = new LoginPromptManager(browser, secrets, { async notify() {} }, bus, undefined, settings, (site) => runtime.hasLoginWaiter(site));

    try {
      // Create blog-ops waiting for '稀土掘金' login
      workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog Ops', autonomy: 'full', platforms: ['CSDN', '稀土掘金'] });
      workstreams.updateWorkstream('blog-ops', { waitFor: 'login:稀土掘金', waitReason: '掘金会话失效' });
      assert.equal(matchesLoginWait(workstreams.getWorkstreamMeta('blog-ops'), '掘金', 'main'), true);
      assert.equal(runtime.hasLoginWaiter('掘金'), true);

      // 1) Task opens login request under ws:blog-ops, Settings opens for same site -> reuses exact requestId!
      const wsReq = await mgr.request({ scopeId: 'ws:blog-ops', site: '掘金', url: 'https://juejin.cn/creator/home', reason: 'Session expired' });
      const settingsReq = await mgr.request({ scopeId: 'main', site: '掘金', url: 'https://juejin.cn/creator/home', reason: '打开并登录 掘金', secretPrefix: 'JUEJIN' });
      assert.equal(settingsReq.requestId, wsReq.requestId);
      assert.equal(mgr.listPending().length, 1);

      // Completing via UI clears pending AND resumes blog-ops!
      const completed = await mgr.complete(settingsReq.requestId, {});
      assert.equal(completed.status, 'completed');
      assert.equal(mgr.listPending().length, 0);
      assert.equal(workstreams.getWorkstream('blog-ops').activeRunCount, 1);
      assert.equal(workstreams.getWorkstream('blog-ops').waitFor, undefined);

      // 2) Non-waiting sites (GitHub) MUST NOT spam login.resolved during routine verify-browser sync!
      const beforeCount = resolvedEvents.length;
      const syncedIdle = mgr.syncVerifiedSites([{ name: 'GitHub', url: 'https://github.com/', loggedIn: true, status: 'token_configured' }]);
      assert.deepEqual(syncedIdle, []);
      assert.equal(resolvedEvents.length, beforeCount);

      // 3) Waiting site without pending request IS resolved & woken when verify-browser or secret save confirms it!
      // Clear active task first so triggerStep can fire again
      const firstRun = workstreams.getWorkstream('blog-ops').recentRuns[0];
      const lifecycle = new TaskLifecycleService(store.tasks);
      const runClaim = lifecycle.claim(firstRun);
      lifecycle.complete(firstRun.id, runClaim.attempt.id, { taskId: firstRun.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() });
      workstreams.updateWorkstream('blog-ops', { waitFor: 'login:稀土掘金', waitReason: '再次等待登录' });

      const syncedActive = mgr.syncVerifiedSites([{ name: '掘金', url: 'https://juejin.cn/creator/home', loggedIn: true, status: 'logged_in' }]);
      assert.deepEqual(syncedActive, ['掘金']);
      assert.equal(workstreams.getWorkstream('blog-ops').activeRunCount, 1);

      // Same for saving cookie secret when GitHub waitFor is set
      workstreams.createWorkstream({ slug: 'gh-ops', title: 'GH Ops', autonomy: 'full', platforms: ['GitHub'] });
      workstreams.updateWorkstream('gh-ops', { waitFor: 'login:GitHub', waitReason: 'need token' });
      secrets.set('GITHUB_TOKEN', 'ghp_test123');
      assert.equal(mgr.syncSecretSaved('GITHUB_TOKEN'), true);
      assert.equal(workstreams.getWorkstream('gh-ops').activeRunCount, 1);
    } finally {
      mgr.dispose();
      runtime.dispose();
      workstreams.dispose();
      proactive.dispose();
      store.close();
    }
  });
});

test('reserveRule handles article_publish/article_update, taskLimits inherits full autonomy on workstream scope, and kith_request_login skips already-logged-in sessions & pauses stall watchdog', async () => {
  await withTempDir(async (ws) => {
    // 1) reserveRule semantic classification
    assert.equal(reserveRule('article_publish'), 'publish');
    assert.equal(reserveRule('article_update'), 'publish');
    assert.equal(reserveRule('edit_article'), 'publish');
    assert.equal(reserveRule('comment_reply'), 'reply');
    assert.equal(reserveRule('other'), 'restricted');

    // 2) taskLimits inheritance for non-workstream-step tasks in full-autonomy workstreams
    const nonStepTask = { id: 't1', scopeId: 'ws:blog-ops', kind: 'blog-publish', payloadJson: '{"autonomy":"full"}' };
    assert.equal(taskLimits(nonStepTask, () => 'full').fullWorkstream, true);
    assert.equal(taskLimits(nonStepTask, () => 'draft').fullWorkstream, false);
    assert.equal(taskLimits(nonStepTask).fullWorkstream, false);

    // 3) skipIfLoggedIn cookie pre-check prevents false login popup banners
    const bus = new EventBus();
    let cookieMatch = 'sessionid';
    const browser = { cdpUrl: 'http://127.0.0.1:9222', isRunning: async () => true, openUrl: async () => ({ launched: true, alreadyRunning: true, cdpUrl: 'http://127.0.0.1:9222', message: 'ok' }) };
    const secrets = { get: () => undefined, set: () => {}, remove: () => {} };
    let settingsObj = { sites: [{ id: 'juejin', name: '掘金', url: 'https://juejin.cn/creator/home', authMode: 'browser', secretPrefix: 'JUEJIN' }] };
    const settings = { get: () => settingsObj, update: (p) => { settingsObj = { ...settingsObj, ...p }; return settingsObj; } };
    const mgr = new LoginPromptManager(browser, secrets, { async notify() {} }, bus, undefined, settings);
    mgr.setSessionProbe(async () => cookieMatch);

    try {
      const skipped = await mgr.request({
        scopeId: 'ws:blog-ops', taskId: 't_task_1', skipIfLoggedIn: true,
        site: '稀土掘金', url: 'https://juejin.cn/creator/home', reason: 'Draft check',
      });
      assert.equal(skipped.status, 'completed');
      assert.equal(mgr.listPending().length, 0);
      assert.ok(settingsObj.sites[0].lastVerifiedAt);

      // When cookie is actually missing, task prompt is created, tracked per task, pauses watchdog, and auto-cleans on cancelForTask
      cookieMatch = null;
      const prompted = await mgr.request({
        scopeId: 'ws:blog-ops', taskId: 't_task_1', skipIfLoggedIn: true,
        site: '稀土掘金', url: 'https://juejin.cn/creator/home', reason: 'Need login',
      });
      assert.equal(prompted.status, 'pending');
      assert.equal(mgr.hasPendingForTask('t_task_1'), true);

      let stalled = 0;
      const wd = new WorkerStallWatchdog(30, () => mgr.hasPendingForTask('t_task_1'), () => { stalled++; });
      wd.start();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(stalled, 0, 'Watchdog must stay paused while task awaits login');
      wd.stop();

      assert.equal(mgr.cancelForTask('t_task_1'), 1);
      assert.equal(mgr.hasPendingForTask('t_task_1'), false);
      assert.equal(mgr.listPending().length, 0);
    } finally {
      mgr.dispose();
    }
  });
});

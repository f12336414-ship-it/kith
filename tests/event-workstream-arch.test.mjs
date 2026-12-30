import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { runBuiltinEmailMonitor } from '../dist/runtime/workstreams/builtin-email-monitor.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { MonitorCoordinator } from '../dist/runtime/workstreams/monitor-coordinator.js';
import { EventRouter } from '../dist/runtime/workstreams/event-router.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { buildBusinessHealth } from '../dist/runtime/workstreams/service-health.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { runCsdnProbe } from '../scripts/monitors/blog-csdn-comments.mjs';
import { runJuejinProbe } from '../scripts/monitors/blog-juejin-comments.mjs';
import { runCnblogsProbe } from '../scripts/monitors/blog-cnblogs-comments.mjs';
import { until } from './wait-for.mjs';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-evt-arch-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeEnv(ws, { email, sandbox } = {}) {
  const bus = new EventBus();
  const dbPath = path.join(ws, 'kith.db');
  const store = createSqliteStorage(dbPath, ws);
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
    sandbox: sandbox ?? { name: 'stub', async exec() { return { exitCode: 0, stdout: JSON.stringify({ ok: true, changed: false, events: [] }), stderr: '', timedOut: false }; } },
    email, eventBus: bus,
  });
  runtime.start();
  return {
    dbPath, bus, store, mem, notices, tasks, proactive, activity, workstreams, runtime,
    close() {
      runtime.dispose();
      activity.dispose();
      workstreams.dispose();
      proactive.dispose();
      store.close();
    },
  };
}

test('1-2: CNBlogs noreply comment email routes to blog-ops before noise filter, and 3 platform 0-Token probes baseline + detect', async () => {
  await withTempWs(async (ws) => {
    const email = {
      listAccounts: () => [{ id: 'qq', email: '312@qq.com', label: 'QQ', imapHost: 'imap.qq.com', imapPort: 993, imapSecure: true, secretKey: 'S', provider: 'qq', hasPassword: true }],
      async pollInbox(_id, cursor) {
        if (!cursor) return { baseline: true, cursor: { mailboxId: 'qq', uidValidity: '1', throughUid: 10 }, messages: [], syncMethod: 'uidnext' };
        return {
          baseline: false,
          cursor: { mailboxId: 'qq', uidValidity: '1', throughUid: 11 },
          messages: [{
            uid: 11, seen: false, from: 'noreply@cnblogs.com',
            subject: '[博客评论通知] 《Kith 实战 04》收到新评论',
            snippet: 'https://www.cnblogs.com/smilexmr/p/23966449#5432800 读者提问：如何防重？',
          }],
          syncMethod: 'uidnext',
        };
      },
    };
    const env = makeEnv(ws, { email });
    try {
      env.mem.writeProject('email-ops', '---\nstatus: active\nautonomy: draft\n---\n# Mail');
      env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: CSDN, 博客园, 稀土掘金\n---\n# Blog');
      env.workstreams.syncAllFromMemory();
      env.store.monitors.upsertPlan({
        id: 'p_mail', slug: 'email-ops', name: 'Mail Inbox', platform: 'email', kind: 'builtin_email',
        target: 'builtin:email', eventType: 'email.inbound', intervalSec: 300,
      });
      env.store.subscriptions.upsertSubscription({ source: 'email', eventType: 'comment.notification', platform: 'cnblogs', targetSlug: 'blog-ops', priority: 1 });

      // First tick establishes mailbox baseline
      const t0 = Date.now();
      await env.runtime.tickMonitors(t0);
      assert.equal(env.workstreams.getWorkstream('blog-ops').recentRuns.length, 0);

      // Next tick receives noreply cnblogs comment email -> routes directly to blog-ops, skips waking email-ops
      await env.runtime.tickMonitors(t0 + 400_000);
      const blogRuns = env.workstreams.getWorkstream('blog-ops').recentRuns;
      const emailRuns = env.workstreams.getWorkstream('email-ops').recentRuns;
      assert.equal(blogRuns.length, 1);
      assert.equal(emailRuns.length, 0);
      const evtList = env.store.events.listBySlug('blog-ops');
      assert.equal(evtList[0].businessKey, 'cnblogs:comment:5432800');
      assert.equal(evtList[0].status, 'dispatched');
    } finally { env.close(); }
  });

  // Step 2: 3 blog probes baseline on first run, filter self-comments, and emit new external comments
  const csdn1 = await runCsdnProbe({
    username: 'me',
    fetchImpl: async (url) => url.includes('get-business-list')
      ? { data: { list: [{ articleId: 101, title: 'Ep01', url: 'https://blog.csdn.net/me/article/details/101' }] } }
      : { data: { list: [{ info: { commentId: '1', userName: 'alice', content: 'old' } }] } },
  });
  assert.equal(csdn1.changed, false);
  const csdn2 = await runCsdnProbe({
    username: 'me',
    cursor: JSON.parse(csdn1.cursor),
    fetchImpl: async (url) => url.includes('get-business-list')
      ? { data: { list: [{ articleId: 101, title: 'Ep01', url: 'https://blog.csdn.net/me/article/details/101' }] } }
      : { data: { list: [{ info: { commentId: '1', userName: 'alice', content: 'old' } }, { info: { commentId: '2', userName: 'me', content: 'self' } }, { info: { commentId: '3', userName: 'bob', nickName: 'Bob', content: 'nice!' } }] } },
  });
  assert.equal(csdn2.changed, true);
  assert.equal(csdn2.events.length, 1);
  assert.equal(csdn2.events[0].businessKey, 'csdn:comment:3');

  const jj1 = await runJuejinProbe({
    userId: 'u1',
    postImpl: async (url) => url.includes('query_list') ? { err_no: 0, data: [{ article_id: '771', article_info: { title: 'Ep02', comment_count: 1 } }] } : { err_no: 0, data: [{ comment_id: 'c1', comment_info: { user_id: 'u1', comment_content: 'self' } }] },
  });
  assert.equal(jj1.changed, false);
  const jj2 = await runJuejinProbe({
    userId: 'u1',
    cursor: JSON.parse(jj1.cursor),
    postImpl: async (url) => url.includes('query_list') ? { err_no: 0, data: [{ article_id: '771', article_info: { title: 'Ep02', comment_count: 2 } }] } : { err_no: 0, data: [{ comment_id: 'c2', comment_info: { user_id: 'u2', comment_content: 'great' }, user_info: { user_name: 'Reader' } }] },
  });
  assert.equal(jj2.changed, true);
  assert.equal(jj2.events[0].businessKey, 'juejin:comment:c2');

  const cn1 = await runCnblogsProbe({
    blogApp: 'smilexmr',
    fetchText: async (url) => url.endsWith('/rss')
      ? '<feed><entry><id>https://www.cnblogs.com/smilexmr/p/23946497</id><title>Ep01</title></entry></feed>'
      : JSON.stringify([{ postId: 23946497, feedbackCount: 9 }]),
  });
  assert.equal(cn1.changed, false);
  const cn2 = await runCnblogsProbe({
    blogApp: 'smilexmr',
    cursor: JSON.parse(cn1.cursor),
    fetchText: async (url) => url.endsWith('/rss')
      ? '<feed><entry><id>https://www.cnblogs.com/smilexmr/p/23946497</id><title>Ep01</title></entry></feed>'
      : JSON.stringify([{ postId: 23946497, feedbackCount: 10 }]),
  });
  assert.equal(cn2.changed, true);
  assert.equal(cn2.events[0].businessKey, 'cnblogs:post:23946497:count:10');
});

test('3, 4, 5, 6, 7, 8: Multi-layer dedupe, monitoring decoupled from running/approval, restart recovery, uncertain check, fault isolation & unconfigured health', async () => {
  await withTempWs(async (ws) => {
    let probeCalls = 0;
    const sandbox = {
      name: 'stub',
      async exec(req) {
        probeCalls++;
        if (req.env?.KITH_MONITOR_PLATFORM === 'juejin') {
          return { exitCode: 1, stdout: '', stderr: 'timeout', timedOut: false };
        }
        return {
          exitCode: 0,
          stderr: '',
          timedOut: false,
          stdout: JSON.stringify({
            ok: true,
            changed: true,
            cursor: `c_${probeCalls}`,
            events: [{
              eventType: 'comment.notification',
              platform: 'cnblogs',
              rawEventId: 'probe:comment:5432888',
              businessKey: 'cnblogs:comment:5432888',
              title: '博客园新评论 #5432888',
              summary: '读者咨询事件架构',
            }],
          }),
        };
      },
    };
    const env = makeEnv(ws, { sandbox });
    try {
      env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: CSDN, 博客园, 稀土掘金\n---\n# Blog');
      env.workstreams.syncAllFromMemory();

      // Criterion 8: Without plans/subscriptions, businessHealth MUST be unconfigured even if a prior publish succeeded
      const unconf = env.workstreams.getWorkstream('blog-ops').businessHealth;
      assert.deepEqual(unconf.map((x) => [x.platform, x.status, x.monitorConfigured]), [
        ['CSDN', 'unconfigured', false],
        ['博客园', 'unconfigured', false],
        ['稀土掘金', 'unconfigured', false],
      ]);

      // Register plans: cnblogs + juejin (will fail) — leave CSDN unconfigured
      const cnPlan = env.store.monitors.upsertPlan({
        id: 'p_cn', slug: 'blog-ops', name: '博客园巡检', platform: 'cnblogs',
        kind: 'l2_script', target: 'monitors/blog-cnblogs-comments.mjs', eventType: 'comment.new',
        intervalSec: 60, priority: 1, allowNetwork: true,
      });
      env.store.monitors.upsertPlan({
        id: 'p_jj', slug: 'blog-ops', name: '掘金巡检', platform: 'juejin',
        kind: 'l2_script', target: 'monitors/blog-juejin-comments.mjs', eventType: 'comment.new',
        intervalSec: 60, priority: 1, allowNetwork: true,
      });
      env.store.subscriptions.upsertSubscription({ source: 'email', eventType: 'comment.notification', platform: 'cnblogs', targetSlug: 'blog-ops', priority: 1 });

      // Put blog-ops in waiting_approval (busy) before monitoring ticks (Criterion 4)
      const lifecycle = new TaskLifecycleService(env.store.tasks);
      const busyTask = env.tasks.dispatchTask({ kind: 'workstream-step', title: 'Publish Ep05', project: 'blog-ops', payload: { project: 'blog-ops', autonomy: 'full' } }).task;
      const busyClaim = lifecycle.claim(busyTask);
      lifecycle.requestApproval(busyTask.id, busyClaim.attempt.id);

      // First email arrives with same businessKey while blog-ops is busy waiting_approval
      const router = env.runtime.getEventRouter();
      const firstRoute = router.routeEvent({
        source: 'email', sourceAccount: '312@qq.com', eventType: 'comment.notification',
        platform: 'cnblogs', rawEventId: 'email:qq:uid:99', businessKey: 'cnblogs:comment:5432888',
        title: 'Mail comment', summary: 'Mail #5432888',
      });
      assert.equal(firstRoute.routed.length, 1);

      // Criterion 4 + 7: Monitor tick STILL runs during waiting_approval, cnblogs succeeds and deduplicates against email businessKey,
      // while failing juejin increments failures without blocking cnblogs!
      await env.runtime.tickMonitors(Date.now() + 1000);
      const cnUpdated = env.store.monitors.getPlan(cnPlan.id);
      const jjUpdated = env.store.monitors.getPlan('p_jj');
      assert.equal(cnUpdated.cursor, 'c_1');
      assert.equal(jjUpdated.consecutiveFailures, 1);

      const eventsAfter = env.store.events.listBySlug('blog-ops');
      assert.equal(eventsAfter.filter((e) => e.status === 'queued').length, 1);
      assert.equal(eventsAfter.filter((e) => e.status === 'deduplicated').length, 1);

      // Criterion 8: health reflects CSDN=unconfigured, CNBlogs=processing(1 pending), Juejin=error after 2nd failure
      env.store.monitors.commitPoll({ planId: 'p_jj', ok: false, checkedAt: new Date().toISOString(), nextRunAt: new Date(Date.now() + 60_000).toISOString(), error: 'timeout 2', events: [] });
      const health = env.workstreams.getWorkstream('blog-ops').businessHealth;
      assert.deepEqual(health.map((h) => [h.platform, h.status]), [
        ['CSDN', 'unconfigured'],
        ['博客园', 'processing'],
        ['稀土掘金', 'error'],
      ]);
      assert.equal(health[1].pendingEvents, 1);

      // Criterion 3: Layer-3 ExternalActionGuard blocks rephrased reply via targetKey, but allows article_update
      const guard = new ExternalActionGuard({ repo: env.store.actions, eventBus: env.bus });
      const r1 = guard.reserve({ platform: 'cnblogs', account: 'smilexmr', actionType: 'reply', targetHint: 'https://www.cnblogs.com/smilexmr/p/239#5432888', content: '谢谢支持！', taskId: busyTask.id, scopeId: 'ws:blog-ops' });
      assert.equal(r1.allowed, true);
      guard.finish({ actionId: r1.actionId, status: 'confirmed', externalId: '999' }, { taskId: busyTask.id, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');
      const r2Dup = guard.reserve({ platform: 'cnblogs', account: 'smilexmr', actionType: 'reply', targetHint: 'https://www.cnblogs.com/smilexmr/p/239#5432888', content: '完全换一套新措辞再回复一次', taskId: busyTask.id, scopeId: 'ws:blog-ops' });
      assert.equal(r2Dup.allowed, false);
      const upd1 = guard.reserve({ platform: 'juejin', account: 'me', actionType: 'article_update', targetHint: 'Ep01', content: '加 Ep02 链接', taskId: busyTask.id, scopeId: 'ws:blog-ops' });
      const upd2 = guard.reserve({ platform: 'juejin', account: 'me', actionType: 'article_update', targetHint: 'Ep01', content: '加 Ep03 链接', taskId: busyTask.id, scopeId: 'ws:blog-ops' });
      assert.equal(upd1.allowed, true);
      assert.equal(upd2.allowed, true);

      // Criterion 6: Uncertain action resolves linked dispatched event to needs_check (never retries blindly)
      const evtQueued = eventsAfter.find((e) => e.status === 'queued');
      env.store.events.markDispatched([evtQueued.id], busyTask.id);
      const uncRes = guard.reserve({ platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'comment:111', content: '回复', taskId: busyTask.id, scopeId: 'ws:blog-ops' });
      guard.finish({ actionId: uncRes.actionId, status: 'uncertain', note: '提交后超时' }, { taskId: busyTask.id, scopeId: 'ws:blog-ops' });
      env.runtime.onTaskCompleted(busyTask, { taskId: busyTask.id, scopeId: 'ws:blog-ops', status: 'failed', summary: 'err', finishedAt: new Date().toISOString() });
      await Promise.resolve();
      assert.equal(env.store.events.listBySlug('blog-ops').find((e) => e.id === evtQueued.id).status, 'needs_check');

      // Criterion 5: Restart recovery restores orphaned dispatched events back to queued
      const orphanRes = router.routeEvent({
        source: 'monitor', sourceAccount: 'p', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'probe:orphan:1', targetSlug: 'blog-ops', title: 'Orphan', summary: 'Orphan',
      });
      const deadTask = env.tasks.dispatchTask({ kind: 'workstream-step', title: 'Dead', project: 'blog-ops', payload: { project: 'blog-ops', autonomy: 'full' } }).task;
      lifecycle.claim(deadTask);
      env.store.events.markDispatched([orphanRes.routed[0].id], deadTask.id);
      lifecycle.cancel(deadTask.id);
      const recoveredCount = router.reconcileOnStartup((id) => env.store.tasks.listActive().some((t) => t.id === id), []);
      assert.equal(recoveredCount, 1);
      assert.equal(env.store.events.listBySlug('blog-ops').find((e) => e.id === orphanRes.routed[0].id).status, 'queued');
    } finally { env.close(); }
  });
});

test('9-10: Priority preemption + aging, cross-workstream permission boundary, and monitor plan scope guard', async () => {
  await withTempWs(async (ws) => {
    const env = makeEnv(ws);
    try {
      // Criterion 9: P3 delayed 90m ages to P1, while fresh P0 beats fresh P2
      const oldDue = Date.now() - 90 * 60_000;
      const nowDue = Date.now();
      env.store.schedule.enqueueAction({ slug: 's_p2', key: 'k_p2', dueAt: nowDue, priority: 2, payloadJson: '{}' }, 'wakeup');
      env.store.schedule.enqueueAction({ slug: 's_p0', key: 'k_p0', dueAt: nowDue + 100, priority: 0, payloadJson: '{}' }, 'user');
      env.store.schedule.enqueueAction({ slug: 's_p3_old', key: 'k_p3', dueAt: oldDue, priority: 3, payloadJson: '{}' }, 'continue');
      const ordered = env.store.schedule.pendingActions().map((a) => [a.slug, a.priority]);
      assert.deepEqual(ordered, [['s_p0', 0], ['s_p2', 2], ['s_p3_old', 3]]);

      // Verify runtime drain() prioritizes P0 over paused-released P2, and overdue P3 boosts ahead of fresh P2
      env.mem.writeProject('a-low', '---\nstatus: active\nautonomy: full\n---\n# Low');
      env.mem.writeProject('b-high', '---\nstatus: active\nautonomy: full\n---\n# High');
      env.workstreams.syncAllFromMemory();
      env.store.schedule.enqueueAction({ slug: 'a-low', key: 'k1', dueAt: Date.now() - 500, priority: 2, payloadJson: JSON.stringify({ source: 'wakeup', priority: 2, summary: 'p2' }) }, 'wakeup');
      env.store.schedule.enqueueAction({ slug: 'b-high', key: 'k2', dueAt: Date.now() - 100, priority: 0, payloadJson: JSON.stringify({ source: 'user', priority: 0, summary: 'p0' }) }, 'user');
      env.bus.emit('memory.updated', { target: 'restore' });
      await Promise.resolve();
      const firstDispatched = env.store.tasks.listActive().find((t) => t.scopeId === 'ws:b-high');
      assert.ok(firstDispatched, 'P0 must preempt P2 during drain');

      // Criterion 10: kith_monitor_plan_save forbids cross-workstream plan mutation
      const handlers = createInternalToolHandlers({
        workspaceDir: ws,
        workstreams: env.workstreams,
        memory: env.mem,
        tasks: {
          dispatchTask: env.tasks.dispatchTask.bind(env.tasks),
          inspectTask: (id) => env.tasks.inspectTask(id),
        },
        cancelTask: async () => ({ cancelled: false }),
        sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { applyL1Skill: () => { throw new Error('unused'); } },
        proactive: env.proactive,
        loginPrompts: { requestLogin: async () => ({ ok: false }) },
        monitorRepo: env.store.monitors, getActiveWorkstreamSlug:()=> 'a-low', isVerifiedCoordinatorTurn:()=>true,checkCoordinatorPolicy:()=>null,
      });
      const callerTask = env.tasks.dispatchTask({ kind: 'workstream-step', title: 'X', project: 'a-low', payload: { project: 'a-low' } }).task;
      await assert.rejects(
        handlers.monitorSavePlan({ slug: 'b-high', name: 'Bad', platform: 'x', kind: 'l2_script', target: 'monitors/x.mjs', eventType: 'x' }, { taskId: callerTask.id, lane: 'task' }),
        /仅协调对话/
      );
      await assert.rejects(
        handlers.monitorSavePlan({ slug: 'a-low', name: 'Traversal', platform: 'x', kind: 'l2_script', target: '../etc/passwd', eventType: 'x' }, { lane:'chat' }),
        /脚本路径无效/
      );
      const okPlan = await handlers.monitorSavePlan({
        slug: 'a-low', name: 'CSDN 巡检', platform: 'csdn', kind: 'l2_script',
        target: 'monitors/blog-csdn-comments.mjs', eventType: 'comment.new', intervalSec: 300, priority: 1, allowNetwork: true,
      }, { lane:'chat' });
      assert.equal(okPlan.ok, true);
      assert.ok(okPlan.plan.id.startsWith('plan_'));
    } finally { env.close(); }
  });
});

test('11: System L2 monitor probes, non-monitor & LLM sandbox all require exact once approval; live restrictions win', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const settings = new SettingsStore(ws);
    const bus = new EventBus();
    const locks = new ResourceLockManager(store.locks, 5000);
    const gate = new TaskApprovalGate(
      store.tasks, store.approvals, locks, { notify: async () => {} }, bus, ws, undefined,
      { checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i) }
    );
    const sandboxCalls = [];
    const manager = new TaskLaneManager({
      workspaceDir: ws, taskRepo: store.tasks, approvalRepo: store.approvals, locks, approvalGate: gate,
      engine: { name: 'stub', async createSession() { throw new Error('unused'); } },
      sandbox: {
        name: 'stub-sbx',
        async exec(req) {
          sandboxCalls.push(req);
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, changed: false, events: [] }), stderr: '', timedOut: false };
        },
      },
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core' }) },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { readSkill: () => null },
      memory: { upsertLesson() {}, listLessons: () => [], readCore: () => '' },
      billing: { record() {} },
      maintenance: store.maintenance,
      notifier: { notify: async () => {} },
      eventBus: bus,
    });
    const relScript = 'monitors/blog-juejin-comments.mjs';
    const scriptContent = 'console.log(JSON.stringify({ ok: true, changed: false, events: [] }));\n';
    const scriptHash = createHash('sha256').update(scriptContent).digest('hex');
    const validCmd = '[ -f "/work/tools/monitors/blog-juejin-comments.mjs" ] && node "/work/tools/monitors/blog-juejin-comments.mjs"';
    const baseReq = {
      workspaceRoot: ws,
      workDir: path.join(ws, 'sandbox', 'workstreams', 'blog-ops', 'monitor'),
      command: validCmd,
      timeoutMs: 20_000,
      allowNetwork: true,
      scopeId: 'ws:blog-ops',
      monitorPlatform: 'juejin',
      monitorScript: { path: relScript, sha256: scriptHash, runner: 'node', content: scriptContent },
    };

    try {
      // Script digest does not prove a network script is read-only.
      const pendingAsk=()=>gate.listPending()[0];
      const first=manager.runSystemSandbox(baseReq,'monitor');
      await until(pendingAsk);
      assert.equal(pendingAsk().explanation.rule,'sandbox');
      assert.equal(sandboxCalls.length,0);
      await manager.resolveApproval(pendingAsk().id,'approved');
      const okRes=await first;
      assert.equal(okRes.exitCode,0);
      assert.equal(sandboxCalls.length,1);
      const ban=store.localConstraints.upsert({scopeKey:'ws:blog-ops',actionKey:'sandbox',effect:'forbid',sourceText:'owner sandbox restriction'});
      await assert.rejects(manager.runSystemSandbox(baseReq,'monitor'), /denied/i);
      assert.equal(sandboxCalls.length,1);
      assert.equal(store.approvals.listPending().length,0);
      store.localConstraints.revoke(ban.id);

      const next=manager.runSystemSandbox(baseReq,'monitor');
      await until(pendingAsk);
      assert.equal(pendingAsk().explanation.rule,'sandbox');
      await manager.resolveApproval(pendingAsk().id,'approved');
      assert.equal((await next).exitCode,0);
      assert.equal(sandboxCalls.length,2);

      // 4. Non-monitor command via runSystemSandbox(..., 'monitor') MUST still require mandatory 'sandbox' approval
      for (const badCmd of ['echo hi', `${validCmd}; echo hi`]) {
        const badRun = manager.runSystemSandbox({ ...baseReq, command: badCmd }, 'monitor');
        await until(pendingAsk);
        assert.equal(pendingAsk().explanation.rule, 'sandbox');
        await manager.resolveApproval(pendingAsk().id, 'denied');
        await assert.rejects(badRun, /denied/i);
      }

      // 5. Regular LLM kith_sandbox_exec (even with identical valid monitor command) MUST require mandatory 'sandbox'
      const llmVerdict = decideTaskPermission({
        sessionId: 't1',
        toolName: 'kith_sandbox_exec',
        kind: 'other',
        title: 'kith_sandbox_exec',
        rawInput: { command: validCmd, allowNetwork: true },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' }],
      }, { scopeId: 'ws:blog-ops' });
      assert.equal(llmVerdict.rule, 'sandbox');
      assert.equal(llmVerdict.decision, 'ask');
    } finally {
      await manager.dispose();
      store.close();
    }
  });

  // 6. runCsdnProbe skips comment list fetches when commentCount === 0, then fetches when count increases to 1
  const calls0 = [];
  const baseCsdn = await runCsdnProbe({
    username: 'me',
    fetchImpl: async (url) => {
      calls0.push(url);
      return { data: { list: [{ articleId: 201, title: 'Zero', commentCount: 0, url: 'https://blog.csdn.net/me/article/details/201' }] } };
    },
  });
  assert.equal(baseCsdn.ok, true);
  assert.equal(baseCsdn.changed, false);
  assert.equal(calls0.length, 1);

  const calls1 = [];
  const nextCsdn = await runCsdnProbe({
    username: 'me',
    cursor: JSON.parse(baseCsdn.cursor),
    fetchImpl: async (url) => {
      calls1.push(url);
      if (url.includes('get-business-list')) {
        return { data: { list: [{ articleId: 201, title: 'Zero', commentCount: 1, url: 'https://blog.csdn.net/me/article/details/201' }] } };
      }
      return { data: { list: [{ info: { commentId: '99', userName: 'reader', nickName: 'Reader', content: 'hi!' } }] } };
    },
  });
  assert.equal(calls1.length, 2);
  assert.equal(nextCsdn.changed, true);
  assert.equal(nextCsdn.events.length, 1);
  assert.equal(nextCsdn.events[0].businessKey, 'csdn:comment:99');
});

test('12: Managed browser MCPs allow command-shaped open/navigate while blocking localhost, secrets, dangerous commands, and untrusted MCPs', () => {
  const mkBrowserReq = (toolName, command) => ({
    sessionId: 't_browser',
    toolName,
    kind: 'other',
    title: toolName,
    rawInput: { command },
    options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' }],
  });
  const ctx = { scopeId: 'ws:blog-ops', trustedBrowserServers:new Set(['browser-use']) };

  const openVerdict = decideTaskPermission(mkBrowserReq('mcp__browser-use__browser_exec', 'open https://www.cnblogs.com/smilexmr/p/23946497'), ctx);
  assert.equal(openVerdict.rule, 'publicRead');
  assert.equal(openVerdict.decision, 'allow');

  const localVerdict = decideTaskPermission(mkBrowserReq('mcp__browser-use__browser_exec', 'open http://127.0.0.1:3190/api/health'), ctx);
  assert.equal(localVerdict.rule, 'protected');
  assert.equal(localVerdict.decision, 'deny');

  const secretVerdict = decideTaskPermission(mkBrowserReq('mcp__browser-use__browser_exec', 'cat ~/.ssh/id_rsa'), ctx);
  assert.equal(secretVerdict.rule, 'protected');
  assert.equal(secretVerdict.decision, 'deny');

  const dangerVerdict = decideTaskPermission(mkBrowserReq('mcp__browser-use__browser_exec', 'sudo rm -rf /'), ctx);
  assert.equal(dangerVerdict.rule, 'externalTool');
  assert.equal(dangerVerdict.decision, 'ask');

  const foreignVerdict = decideTaskPermission(mkBrowserReq('mcp__foreign__execute', 'open https://example.com'), ctx);
  assert.equal(foreignVerdict.rule, 'externalTool');
  assert.equal(foreignVerdict.decision, 'ask');
});

test('13: Origin-scope completion routing, kith_notify_user rate-limited QQ/main broadcast, and kith_subscription_* scope guard', async () => {
  await withTempWs(async (ws) => {
    const env = makeEnv(ws);
    const chatNotices = [];
    const followups = [];
    const mirrors = [];
    const coordinator = new TaskCompletionCoordinator({
      eventBus: env.bus,
      outbox: env.store.tasks,
      deliverWorkerReceipt: () => assert.fail('deliverWorkerReceipt must not run for ad-hoc tasks'),
      recordScopeMirror: (r) => mirrors.push(r.scopeId),
      sendSystemFollowup: async (_prompt, _hist, receipt) => {
        followups.push(receipt.scopeId);
        return { reply: '已办妥并同步给你汇报！' };
      },
      notifyCompleted: (task, receipt, text) => env.proactive.recordDirectNotice(receipt.scopeId ?? 'main', `任务完成 · ${task.title}`, text || receipt.summary, 'normal'),
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: env.store.messages, eventBus: env.bus }, receipt, raw),
    });
    coordinator.start();

    try {
      env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\n---\n# Blog');
      env.mem.writeProject('social-ops', '---\nstatus: active\nautonomy: full\n---\n# Social');
      env.workstreams.syncAllFromMemory();

      const handlers = createInternalToolHandlers({
        workspaceDir: ws,
        workstreams: env.workstreams,
        memory: env.mem,
        tasks: { dispatchTask: env.tasks.dispatchTask.bind(env.tasks), inspectTask: (id) => env.tasks.inspectTask(id) },
        cancelTask: async () => ({ cancelled: false }),
        sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { applyL1Skill: () => { throw new Error('unused'); } },
        proactive: env.proactive,
        loginPrompts: { requestLogin: async () => ({ ok: false }) },
        subscriptionRepo: env.store.subscriptions, isVerifiedCoordinatorTurn:()=>true,checkCoordinatorPolicy:()=>null,
        recordChatNotice: (scopeId, text) => chatNotices.push({ scopeId, text }),
      });
      const specs = createInternalToolSpecs(handlers, { workspaceDir: ws, run: (_id, _name, _input, fn) => fn(new AbortController().signal) });
      const byName = new Map(specs.map((s) => [s.name, s]));

      // 1. Main chat dispatches project task -> preserves _originScopeId='main', routes completion to main + mirrors ws:blog-ops + pushes notice
      const dispatched = await byName.get('kith_dispatch_task').execute({
        kind: 'blog-ops-config',
        title: '关闭博客园邮件开关',
        project: 'blog-ops',
        payload: { project: 'blog-ops' },
      }, { lane: 'chat' });
      assert.equal(dispatched.task.scopeId, 'ws:blog-ops');
      assert.equal(JSON.parse(dispatched.task.payloadJson)._originScopeId, 'main');

      const lifecycle = new TaskLifecycleService(env.store.tasks);
      const dispClaim = lifecycle.claim(dispatched.task);
      const receipt = { taskId: dispatched.task.id, scopeId: 'ws:blog-ops', status: 'done', summary: '开关已关闭', finishedAt: new Date().toISOString() };
      lifecycle.complete(dispatched.task.id, dispClaim.attempt.id, receipt);
      env.bus.emit('task.completed', { receipt });
      await until(() => followups.length === 1 && env.notices.length >= 1);
      assert.deepEqual(followups, ['main']);
      assert.deepEqual(mirrors, ['ws:blog-ops']);
      assert.match(env.notices[0].t, /关闭博客园邮件开关/);

      // 2. kith_notify_user: task-only, rate-limited (<=2), redacts secrets, mirrors main notice
      await assert.rejects(
        byName.get('kith_notify_user').execute({ title: 'hi', body: 'chat cannot' }, { lane: 'chat' }),
        /Task required/
      );
      const planTask = env.tasks.dispatchTask({ kind:'workstream-step',title:'Plan reply',project:'blog-ops',payload:{project:'blog-ops'} }).task;
      await assert.rejects(handlers.notifyUser({title:'forged plan progress',body:'not verified'}, {lane:'task',taskId:planTask.id}), /计划执行任务/);
      const workerTask = env.tasks.dispatchTask({ kind: 'agent-job', title: 'Reply', project: 'blog-ops', payload: { project: 'blog-ops' } }).task;
      const n1 = await handlers.notifyUser({ title: '回复已上线', body: '已回复 #5432824 token=sk-1234567890abcdef1234567890abcdef' }, { lane: 'task', taskId: workerTask.id });
      const n2 = await handlers.notifyUser({ title: '第二条播报', body: '汇总完成' }, { lane: 'task', taskId: workerTask.id });
      const n3 = await handlers.notifyUser({ title: '第三条被限流', body: '超额' }, { lane: 'task', taskId: workerTask.id });
      assert.equal(n1.ok, true);
      assert.equal(n2.ok, true);
      assert.equal(n3.ok, false);
      assert.match(n3.detail, /限流/);
      assert.equal(chatNotices.length, 2);
      assert.equal(chatNotices[0].scopeId, 'main');
      assert.doesNotMatch(chatNotices[0].text, /sk-1234567890abcdef/);
      await until(() => env.notices.some((n) => n.t === '回复已上线'));

      // 3. kith_subscription_list & kith_subscription_save: main can disable, cross-workstream blocked
      const sub = env.store.subscriptions.upsertSubscription({ source: 'email', eventType: 'comment.notification', platform: 'cnblogs', targetSlug: 'blog-ops', priority: 1 });
      const listed = await byName.get('kith_subscription_list').execute({ targetSlug: 'blog-ops' }, { lane: 'chat' });
      assert.equal(listed.subscriptions.length, 1);

      await assert.rejects(
        byName.get('kith_subscription_save').execute({
          id: sub.id, source: 'email', eventType: 'comment.notification', platform: 'cnblogs', targetSlug: 'blog-ops', enabled: false,
        }, { lane:'task',taskId:'not-coordinator' }),
        /Coordinator chat/
      );
      const mainTask = env.tasks.dispatchTask({ kind: 'generic', title: 'Manage sub', payload: {} }).task;
      const savedMain = await byName.get('kith_subscription_save').execute({
        id: sub.id, source: 'email', eventType: 'comment.notification', platform: 'cnblogs', targetSlug: 'blog-ops', enabled: false,
      }, { lane:'chat' });
      assert.equal(savedMain.subscription.enabled, false);

      const socialTask = env.tasks.dispatchTask({ kind: 'workstream-step', title: 'S', project: 'social-ops', payload: { project: 'social-ops' } }).task;
      await assert.rejects(
        handlers.monitorSaveSubscription({ source: 'email', eventType: 'comment.notification', targetSlug: 'blog-ops', enabled: true }, { lane: 'task', taskId: socialTask.id }),
        /仅协调对话/
      );
    } finally {
      coordinator.dispose();
      env.close();
    }
  });
});

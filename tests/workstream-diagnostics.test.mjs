import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMonitoringRoutes } from '../dist/adapters/channels/web-routes-monitoring.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import {
  isEmailPlatform,
  matchesEmailAccountError,
  parsePlatformList,
} from '../dist/runtime/workstreams/platform-catalog.js';
import {
  buildBusinessHealth,
  mergeBusinessHealthIntoPlatformHealth,
} from '../dist/runtime/workstreams/service-health.js';
import {
  buildPlatformHealth,
  buildWorkstreamDiagnosis,
  extractRecoveryEvents,
} from '../dist/runtime/workstreams/workstream-diagnostics.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { partitionPendingActions } from '../dist/runtime/workstreams/workstream-state-machine.js';
import { classifyWorkerMood } from '../web/work-view-model.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-diag-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
}

test('buildPlatformHealth identifies per-platform ok, failed, uncertain action, and expired login states', () => {
  const health = buildPlatformHealth(
    {
      platforms: ['csdn', 'cnblogs', 'juejin'],
      waitFor: undefined,
      recentRuns: [
        {
          id: 't_multi', kind: 'workstream-step', title: 'Multi', queueProfile: 'heavy', status: 'failed',
          idempotencyKey: 'k1', sideEffect: true, payloadJson: '{}',
          createdAt: '2026-12-13T10:00:00Z', updatedAt: '2026-12-13T10:05:00Z',
          receipt: {
            taskId: 't_multi', status: 'failed', summary: '博客园发布失败', finishedAt: '2026-12-13T10:05:00Z',
            platformIssues: [{ platform: '博客园', status: 'failed', detail: 'MetaWeblog 500 timeout' }],
          },
        },
      ],
    },
    [
      {
        id: 'act_1', taskId: 't_multi', scopeId: 'ws:blog-ops', platform: 'juejin', account: 'acc',
        actionType: 'article', contentHash: 'abc', status: 'uncertain',
        createdAt: '2026-12-13T10:02:00Z', updatedAt: '2026-12-13T10:03:00Z',
      },
    ],
    () => ({
      taskId: 't_multi',
      traceEvents: [
        { step: 'platform', platform: 'CSDN', status: 'done', detail: '已保存草稿 ep04', at: '2026-12-13T10:01:00Z' },
        { step: 'platform', platform: '博客园', status: 'failed', detail: 'MetaWeblog 500 timeout', at: '2026-12-13T10:04:00Z' },
      ],
    })
  );

  assert.equal(health.length, 3);
  assert.deepEqual(health.map((h) => [h.platform, h.status]), [
    ['CSDN', 'ok'],
    ['博客园', 'error'],
    ['稀土掘金', 'warn'],
  ]);
  assert.match(health[2].detail, /act_1/);

  const loginHealth = buildPlatformHealth({ platforms: ['X'], waitFor: 'login:X', recentRuns: [] }, []);
  assert.equal(loginHealth[0].status, 'error');
  assert.match(loginHealth[0].detail, /登录/);
});

test('buildWorkstreamDiagnosis produces structured guides and one-click actions per failure mode', () => {
  const missingTimer = buildWorkstreamDiagnosis({
    slug: 'social-ops', title: 'X Ops', status: 'active', phase: 'waiting_user',
    waitFor: 'user', waitReason: '定时未登记，等待 Kith 自动排期。', recentRuns: [],
  });
  assert.equal(missingTimer.code, 'missing_timer');
  assert.equal(missingTimer.actions[0].kind, 'ask_fix');
  assert.equal(missingTimer.actions.some((a) => a.kind === 'set_wakeup'), false);

  const runningWithOldTimer = buildWorkstreamDiagnosis({
    slug: 'social-ops', title: 'X Ops', status: 'active', phase: 'running',
    waitFor: 'user', waitReason: '定时未登记，等待 Kith 自动排期。', recentRuns: [],
  });
  assert.equal(runningWithOldTimer, null);

  const loginErr = buildWorkstreamDiagnosis({
    slug: 'x-ops', title: 'X Ops', status: 'active', phase: 'waiting_event',
    waitFor: 'login:x', waitReason: 'Session expired', recentRuns: [],
  });
  assert.equal(loginErr.code, 'login_required');
  assert.deepEqual(loginErr.platforms, ['X']);
  assert.equal(loginErr.actions[0].kind, 'open_login');
  assert.equal(loginErr.actions[0].platform, 'X');

  const budgetErr = buildWorkstreamDiagnosis(
    {
      slug: 'blog-ops', title: 'Blog Ops', status: 'active', phase: 'circuit_open', waitFor: 'circuit_open',
      recentRuns: [{
        id: 't_budget', kind: 'workstream-step', title: 'Blog', queueProfile: 'heavy', status: 'failed',
        idempotencyKey: 'k2', sideEffect: true, payloadJson: '{}',
        createdAt: '2026-12-13T10:00:00Z', updatedAt: '2026-12-13T10:05:00Z',
        receipt: { taskId: 't_budget', status: 'failed', summary: 'Task tool budget exhausted.', finishedAt: '2026-12-13T10:05:00Z' },
      }],
    },
    [{ platform: 'CSDN', status: 'ok' }, { platform: '博客园', status: 'error', detail: '未确认' }],
    [],
    [{ id: 'r1', slug: 'blog-ops', kind: 'recovery', status: 'warn', summary: 'shell recovery', at: '2026-12-13T10:01:00Z' }]
  );
  assert.equal(budgetErr.code, 'circuit_open');
  assert.match(budgetErr.title, /工具步数耗尽/);
  assert.deepEqual(budgetErr.platforms, ['博客园']);
  assert.match(budgetErr.recoverySummary, /1 条/);
  assert.equal(budgetErr.actions[0].kind, 'ask_fix');

  const waitingUser = buildWorkstreamDiagnosis({
    slug: 'douyin-ops', title: 'Douyin', status: 'active', phase: 'waiting_user',
    waitFor: 'user', waitReason: '因本次运行为 draft 模式，请确认后续动作。', recentRuns: [],
  });
  assert.equal(waitingUser.code, 'human_check');
  assert.equal(waitingUser.actions[0].kind, 'clear_wait');
  assert.equal(waitingUser.actions[0].label, '确认并解除等待');
  assert.equal(waitingUser.actions[0].primary, true);

  const healthy = buildWorkstreamDiagnosis(
    { slug: 'ok-ws', title: 'OK', status: 'active', phase: 'ready', recentRuns: [] },
    [{ platform: 'CSDN', status: 'ok' }]
  );
  assert.equal(healthy, null);
});

test('WorkstreamService recovers trace self-recovery events across restart and enriches detail with diagnosis', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus);
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const activity = new WorkstreamActivityTracker({
      eventBus: bus, artifacts: store.artifacts, findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
    });
    const service = new WorkstreamService({
      memory: mem, artifacts: store.artifacts, tasks, proactive,
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: store.workstreams, actionRepo: store.actions, activity, messageRepo: store.messages, eventBus: bus,
    });

    service.createWorkstream({ slug: 'blog-ops', title: 'Blog Ops', autonomy: 'full', platforms: ['CSDN', '博客园'] });
    const { task } = tasks.dispatchTask({
      kind: 'workstream-step', title: 'Publish EP03', project: 'blog-ops',
      payload: { project: 'blog-ops', autonomy: 'full', retryCount: 1 },
    });
    const lifecycle = new TaskLifecycleService(store.tasks);
    const taskClaim = lifecycle.claim(task);
    lifecycle.complete(task.id, taskClaim.attempt.id, {
      taskId: task.id, scopeId: 'ws:blog-ops', status: 'failed', summary: '博客园发布中断',
      platformIssues: [{ platform: '博客园', status: 'failed', detail: '登录超时' }],
      finishedAt: '2026-12-13T12:00:00Z',
    });
    store.maintenance.offloadArtifact(task.id, 'trace.json', JSON.stringify({
      taskId: task.id,
      durationMs: 1200,
      traceEvents: [
        { step: 'lessons', cleanBaseline: false, lessonIds: ['l1', 'l2'], at: '2026-12-13T11:58:00Z' },
        { step: 'shell_recovery', at: '2026-12-13T11:58:30Z' },
        { step: 'platform', platform: 'CSDN', status: 'done', detail: '已发布并校验', at: '2026-12-13T11:59:00Z' },
        { step: 'platform', platform: '博客园', status: 'failed', detail: '登录超时', at: '2026-12-13T11:59:45Z' },
        { step: 'error', error: '博客园 session timeout', at: '2026-12-13T11:59:50Z' },
      ],
    }));
    store.actions.reserve({
      id: 'act_diag_1', platform: 'cnblogs', account: 'smilexmr', actionType: 'article', contentHash: 'hash_ep03', taskId: task.id, scopeId: 'ws:blog-ops',
    });

    // Note: activity tracker has 0 live in-memory events (simulates fresh restart).
    const detail = service.getWorkstreamDetail('blog-ops');
    assert.ok(detail);
    assert.equal(detail.workstream.diagnosis.code, 'uncertain_action');
    assert.deepEqual(detail.workstream.platformHealth.map((p) => [p.platform, p.status]), [
      ['CSDN', 'ok'],
      ['博客园', 'error'],
    ]);
    const rec = extractRecoveryEvents('blog-ops', detail.workstream.recentRuns, (r) => activity.readTaskTrace(r));
    assert.ok(rec.some((e) => e.kind === 'recovery' && /自动退避重试/.test(e.summary)));
    assert.ok(rec.some((e) => e.kind === 'recovery' && /切换内置工具方案/.test(e.summary)));
    assert.ok(rec.some((e) => e.kind === 'tool' && e.platform === 'CSDN'));
    assert.ok(detail.activity.some((e) => e.kind === 'recovery' && /切换内置工具方案/.test(e.summary)));

    service.dispose();
    store.close();
  });
});

test('buildPlatformHealth preserves prior platform outcomes across queued retries and flags needs_human_check', () => {
  const preserved = buildPlatformHealth(
    {
      platforms: ['CSDN', '博客园'],
      waitFor: undefined,
      recentRuns: [
        {
          id: 't_rec', kind: 'workstream-step', title: 'Recovery run', queueProfile: 'workspace', status: 'queued',
          idempotencyKey: 'k2', sideEffect: false, payloadJson: '{}',
          createdAt: '2026-12-14T01:05:00Z', updatedAt: '2026-12-14T01:05:00Z',
        },
        {
          id: 't_prev', kind: 'workstream-step', title: 'Prev run', queueProfile: 'workspace', status: 'failed',
          idempotencyKey: 'k1', sideEffect: true, payloadJson: '{}',
          createdAt: '2026-12-14T01:00:00Z', updatedAt: '2026-12-14T01:02:00Z',
        },
      ],
    },
    [],
    (task) => task.id === 't_rec'
      ? { taskId: 't_rec', traceEvents: [] }
      : {
        taskId: 't_prev',
        traceEvents: [
          { step: 'platform', platform: 'CSDN', status: 'done', detail: '已发布 ep03', at: '2026-12-14T01:01:00Z' },
          { step: 'platform', platform: '博客园', status: 'failed', detail: 'MetaWeblog timeout', at: '2026-12-14T01:02:00Z' },
        ],
      }
  );
  assert.deepEqual(preserved.map((p) => [p.platform, p.status]), [
    ['CSDN', 'ok'],
    ['博客园', 'error'],
  ]);

  const humanCheck = buildPlatformHealth({
    platforms: ['X'],
    waitFor: undefined,
    recentRuns: [{
      id: 't_hc', kind: 'workstream-step', title: 'X Ep04', queueProfile: 'workspace', status: 'needs_human_check',
      idempotencyKey: 'k3', sideEffect: true, payloadJson: '{}',
      createdAt: '2026-12-14T01:00:00Z', updatedAt: '2026-12-14T01:03:00Z',
    }],
  });
  assert.equal(humanCheck[0].status, 'warn');
  assert.match(humanCheck[0].detail, /核对/);
});

test('buildPlatformHealth settles stale running trace on finished runs and buildWorkstreamDiagnosis uses failed run for circuit_open', () => {
  const trace = (task) => task.id === 't_fail'
    ? { taskId: 't_fail', traceEvents: [{ step: 'platform', platform: '稀土掘金', status: 'running', detail: '发布 Ep02', at: '2026-12-14T04:30:00Z' }] }
    : { taskId: 't_done', traceEvents: [] };
  const doneRun = {
    id: 't_done', kind: 'memory-sync', title: 'Sync', queueProfile: 'workspace', status: 'done',
    idempotencyKey: 'k_done', sideEffect: false, payloadJson: '{}',
    createdAt: '2026-12-14T04:54:00Z', updatedAt: '2026-12-14T04:56:00Z',
    receipt: { taskId: 't_done', status: 'done', summary: '已完成纯本地进度同步', finishedAt: '2026-12-14T04:56:00Z' },
  };
  const failedRun = {
    id: 't_fail', kind: 'workstream-step', title: 'Step', queueProfile: 'workspace', status: 'failed',
    idempotencyKey: 'k_fail', sideEffect: true, payloadJson: '{}',
    createdAt: '2026-12-14T04:30:00Z', updatedAt: '2026-12-14T04:32:00Z',
    receipt: { taskId: 't_fail', status: 'failed', summary: 'python3 命令被策略拦截', finishedAt: '2026-12-14T04:32:00Z' },
  };

  const settledFail = buildPlatformHealth({ platforms: ['稀土掘金'], waitFor: 'circuit_open', recentRuns: [failedRun] }, [], trace);
  assert.equal(settledFail[0].status, 'error');

  const upgradedDone = buildPlatformHealth({ platforms: ['CSDN', '稀土掘金'], waitFor: undefined, recentRuns: [doneRun, failedRun] }, [], trace);
  assert.deepEqual(upgradedDone.map((p) => [p.platform, p.status]), [['CSDN', 'ok'], ['稀土掘金', 'ok']]);

  const diag = buildWorkstreamDiagnosis(
    { slug: 'blog-ops', title: 'Blog', status: 'active', phase: 'circuit_open', waitFor: 'circuit_open', waitReason: '操作被拒绝：python3', recentRuns: [doneRun, failedRun] },
    settledFail,
  );
  assert.equal(diag.code, 'circuit_open');
  assert.match(diag.cause, /python3/);
  assert.doesNotMatch(diag.cause, /纯本地进度同步/);
  assert.equal(diag.actions.find((a) => a.kind === 'open_trace')?.taskId, 't_fail');
});

test('buildWorkstreamDiagnosis surfaces typed humanCheckReason copy for approval_interrupted and model_review', () => {
  const mkHc = (humanCheckReason) => ({
    id: 't_' + humanCheckReason, kind: 'workstream-step', title: 'Step', queueProfile: 'workspace', status: 'needs_human_check',
    humanCheckReason, idempotencyKey: 'k_' + humanCheckReason, sideEffect: true, payloadJson: '{}',
    createdAt: '2026-12-14T01:00:00Z', updatedAt: '2026-12-14T01:03:00Z',
  });
  const apprDiag = buildWorkstreamDiagnosis({ slug: 'blog-ops', title: 'Blog', status: 'active', phase: 'waiting_user', recentRuns: [mkHc('approval_interrupted')] });
  assert.equal(apprDiag.code, 'human_check');
  assert.match(apprDiag.title, /审批.*中断/);

  const modelDiag = buildWorkstreamDiagnosis({ slug: 'blog-ops', title: 'Blog', status: 'active', phase: 'waiting_user', recentRuns: [mkHc('model_review')] });
  assert.equal(modelDiag.code, 'human_check');
  assert.match(modelDiag.title, /模型连接/);
});

test('parsePlatformList + monitor health merge unifies desk mood, platform pills, and diagnosis across email and blog monitors', async () => {
  assert.deepEqual(parsePlatformList('email (163, qq, gmail)'), ['163 邮箱', 'QQ 邮箱', 'Gmail']);
  assert.deepEqual(parsePlatformList('CSDN, 博客园, 稀土掘金'), ['CSDN', '博客园', '稀土掘金']);
  assert.equal(isEmailPlatform('163 邮箱'), true);
  assert.equal(matchesEmailAccountError('Gmail', 'benemikhael78_gmail_com · benemikhael78@gmail.com: Unexpected close'), true);
  assert.equal(matchesEmailAccountError('163 邮箱', 'benemikhael78_gmail_com · benemikhael78@gmail.com: Unexpected close'), false);
  assert.equal(matchesEmailAccountError('163 邮箱', 'Network timeout'), true);

  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus);
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const activity = new WorkstreamActivityTracker(store.tasks, store.maintenance, proactive, store.workstreams, bus);
    const service = new WorkstreamService({
      memory: mem, artifacts: store.artifacts, tasks, proactive, activity,
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: store.workstreams, actionRepo: store.actions,
      monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
      eventBus: bus,
    });

    // 1. email (163, qq, gmail) with single-failure gmail error -> Gmail=error, 163/QQ=ok, diagnosis=platform_issue (no website login btn), mood=sick
    service.createWorkstream({ slug: 'email-ops', title: 'Email', autonomy: 'draft', status: 'active', platforms: parsePlatformList('email (163, qq, gmail)') });
    const nowIso = new Date().toISOString();
    const nextIso = new Date(Date.now() + 60_000).toISOString();
    store.monitors.upsertPlan({
      id: 'mon_email', slug: 'email-ops', name: '邮箱巡检', platform: 'email', kind: 'builtin_email',
      target: 'builtin:email', eventType: 'email.message', intervalSec: 60, allowNetwork: true, nextRunAt: nextIso,
    });
    store.monitors.commitPoll({
      planId: 'mon_email', ok: false, checkedAt: nowIso, nextRunAt: nextIso,
      error: 'benemikhael78_gmail_com · benemikhael78@gmail.com: Unexpected close', events: [],
    });

    const emailErrWs = service.getWorkstream('email-ops');
    assert.deepEqual(emailErrWs.platforms, ['163 邮箱', 'QQ 邮箱', 'Gmail']);
    // Even if SQLite holds a legacy naive-comma-split platforms_json, read projection normalizes it automatically.
    store.workstreams.updateControl('email-ops', { platforms: ['email (163', 'qq', 'gmail)'] });
    const legacyEmailWs = service.getWorkstream('email-ops');
    assert.deepEqual(legacyEmailWs.platforms, ['163 邮箱', 'QQ 邮箱', 'Gmail']);
    assert.deepEqual(legacyEmailWs.platformHealth.map((p) => [p.platform, p.status]), [
      ['163 邮箱', 'ok'],
      ['QQ 邮箱', 'ok'],
      ['Gmail', 'error'],
    ]);
    assert.deepEqual(emailErrWs.platformHealth.map((p) => [p.platform, p.status]), [
      ['163 邮箱', 'ok'],
      ['QQ 邮箱', 'ok'],
      ['Gmail', 'error'],
    ]);
    assert.equal(emailErrWs.diagnosis.code, 'platform_issue');
    assert.equal(emailErrWs.diagnosis.actions.some((a) => a.kind === 'open_login'), false);
    assert.equal(classifyWorkerMood(emailErrWs), 'sick');

    // 2. Email monitor recovers -> all 3 pills ok, diagnosis null, mood=slacking even with stale historical error activity
    store.monitors.commitPoll({ planId: 'mon_email', ok: true, checkedAt: new Date(Date.now() + 1000).toISOString(), nextRunAt: nextIso, events: [] });
    const emailOkWs = service.getWorkstream('email-ops');
    assert.deepEqual(emailOkWs.platformHealth.map((p) => p.status), ['ok', 'ok', 'ok']);
    assert.equal(emailOkWs.diagnosis, null);
    assert.equal(classifyWorkerMood({ ...emailOkWs, latestActivity: { status: 'error', summary: 'old error' } }), 'slacking');

    // 3. blog-ops: active healthy Juejin monitor upgrades idle -> ok, needs_check CNBlogs event escalates idle -> error, merge preserves run statuses
    service.createWorkstream({ slug: 'blog-ops', title: 'Blog', autonomy: 'full', status: 'active', platforms: ['CSDN', '博客园', '稀土掘金'] });
    store.monitors.upsertPlan({
      id: 'mon_jj', slug: 'blog-ops', name: '掘金巡检', platform: 'juejin', kind: 'l2_script',
      target: 'monitors/blog-juejin-comments.mjs', eventType: 'comment.new', intervalSec: 300, allowNetwork: true, nextRunAt: new Date(Date.now() + 300_000).toISOString(),
    });
    store.monitors.commitPoll({ planId: 'mon_jj', ok: true, checkedAt: nowIso, nextRunAt: new Date(Date.now() + 300_000).toISOString(), events: [] });
    store.monitors.upsertPlan({
      id: 'mon_cn', slug: 'blog-ops', name: '博客园巡检', platform: 'cnblogs', kind: 'l2_script',
      target: 'monitors/blog-cnblogs-comments.mjs', eventType: 'comment.new', intervalSec: 300, allowNetwork: true, nextRunAt: new Date(Date.now() + 300_000).toISOString(),
    });
    const ncEvt = store.events.ingest({
      source: 'monitor', sourceAccount: 'cnblogs', eventType: 'comment.new', platform: 'cnblogs',
      rawEventId: 'cn-nc-1', targetSlug: 'blog-ops', priority: 1, title: 'NC', summary: 'NC', payload: {},
    }).record;
    store.events.markDispatched([ncEvt.id], 'task-none');
    store.events.resolveByIds([ncEvt.id], 'needs_check', 'needs verify');

    const blogWs = service.getWorkstream('blog-ops');
    assert.deepEqual(blogWs.platformHealth.map((p) => [p.platform, p.status]), [
      ['CSDN', 'idle'],
      ['博客园', 'error'],
      ['稀土掘金', 'ok'],
    ]);
    assert.equal(classifyWorkerMood(blogWs), 'sick');

    // Also test direct mergeBusinessHealthIntoPlatformHealth boundary for unconfigured platforms
    const merged = mergeBusinessHealthIntoPlatformHealth(
      [{ platform: 'CSDN', status: 'ok' }, { platform: '稀土掘金', status: 'idle' }],
      buildBusinessHealth(
        { slug: 'blog-ops', platforms: ['CSDN', '稀土掘金'], status: 'active' },
        [],
        [],
        [],
      ),
    );
    assert.deepEqual(merged.map((m) => [m.platform, m.status]), [['CSDN', 'ok'], ['稀土掘金', 'idle']]);

    service.dispose();
    store.close();
  });
});

test('partitionPendingActions, inFlight platformHealth, typed unresolvedActionCount merge, and multi-run diagnosis scan', () => {
  const mkAct = (id, status, taskId) => ({
    id, taskId, scopeId: 'ws:dy', platform: 'douyin', account: 'acc', actionType: 'publish',
    contentHash: id, status, createdAt: '2026-12-16T14:00:00Z', updatedAt: '2026-12-16T14:01:00Z',
  });
  const part = partitionPendingActions(
    [
      mkAct('act_live', 'reserved', 't_run'),
      mkAct('act_orphan_done', 'reserved', 't_done'),
      mkAct('act_orphan_no_task', 'reserved', undefined),
      mkAct('act_unc', 'uncertain', 't_run'),
    ],
    new Set(['t_run']),
  );
  assert.deepEqual(part.inFlightActions.map((a) => a.id), ['act_live']);
  assert.deepEqual(part.unresolvedActions.map((a) => a.id), ['act_orphan_done', 'act_orphan_no_task', 'act_unc']);

  // inFlightActions produce status='running', no uncertainActionId
  const platHealth = buildPlatformHealth(
    { platforms: ['抖音'], waitFor: undefined, recentRuns: [] },
    [],
    undefined,
    part.inFlightActions,
  );
  assert.equal(platHealth[0].status, 'running');
  assert.equal(platHealth[0].detail, '外发执行中 (act_live)');
  assert.equal(platHealth[0].uncertainActionId, undefined);

  // Stale failed trace from an earlier run must NOT mask a live in-flight reserved action on retry
  const retryHealth = buildPlatformHealth(
    {
      platforms: ['抖音'], waitFor: undefined, recentRuns: [
        { id: 't_run', kind: 'workstream-step', title: 'Retry publish', queueProfile: 'workspace', status: 'running', idempotencyKey: 'kr2', sideEffect: true, payloadJson: '{}', createdAt: '2026-12-16T14:05:00Z', updatedAt: '2026-12-16T14:06:00Z' },
        { id: 't_fail', kind: 'workstream-step', title: 'Failed publish', queueProfile: 'workspace', status: 'failed', idempotencyKey: 'kr1', sideEffect: true, payloadJson: '{}', createdAt: '2026-12-16T14:00:00Z', updatedAt: '2026-12-16T14:01:00Z' },
      ],
    },
    [],
    (t) => t.id === 't_fail'
      ? { taskId: 't_fail', traceEvents: [{ step: 'platform', platform: '抖音', status: 'failed', detail: 'network timeout', at: '2026-12-16T14:01:00Z' }] }
      : { taskId: 't_run', traceEvents: [] },
    part.inFlightActions,
  );
  assert.equal(retryHealth[0].status, 'running');
  assert.equal(retryHealth[0].detail, '外发执行中 (act_live)');
  assert.equal(retryHealth[0].uncertainActionId, undefined);

  // mergeBusinessHealthIntoPlatformHealth uses typed unresolvedActionCount instead of Chinese substring match
  const mergedProcessing = mergeBusinessHealthIntoPlatformHealth(
    [{ platform: '抖音', status: 'idle' }],
    [{
      platform: '抖音', monitorConfigured: true, status: 'processing', consecutiveFailures: 0,
      pendingEvents: 1, unresolvedActionCount: 0, detail: '包含外发关键词的普通待处理事件',
    }],
  );
  assert.equal(mergedProcessing[0].status, 'running');

  const mergedUnresolved = mergeBusinessHealthIntoPlatformHealth(
    [{ platform: '抖音', status: 'idle' }],
    [{
      platform: '抖音', monitorConfigured: true, status: 'processing', consecutiveFailures: 0,
      pendingEvents: 0, unresolvedActionCount: 1, detail: 'custom detail without keyword',
    }],
  );
  assert.equal(mergedUnresolved[0].status, 'warn');

  // buildWorkstreamDiagnosis scans ALL recentRuns for waiting_approval (even if not recentRuns[0])
  const diag = buildWorkstreamDiagnosis({
    slug: 'dy', title: '抖音', status: 'active', phase: 'running', recentRuns: [
      { id: 't_run', kind: 'media', title: 'Render', queueProfile: 'heavy', status: 'running', idempotencyKey: 'k1', sideEffect: false, payloadJson: '{}', createdAt: '2026-12-16T14:00:00Z', updatedAt: '2026-12-16T14:02:00Z' },
      { id: 't_wait', kind: 'workstream-step', title: 'Approve Publish', queueProfile: 'workspace', status: 'waiting_approval', idempotencyKey: 'k2', sideEffect: true, payloadJson: '{}', createdAt: '2026-12-16T14:00:00Z', updatedAt: '2026-12-16T14:01:00Z' },
    ],
  });
  assert.equal(diag?.code, 'approval_pending');
  assert.equal(diag?.actions.find((a) => a.kind === 'open_trace')?.taskId, 't_wait');
});

test('Human verification flow resolves needs_check events (verified/queued/dismissed) and paused workstreams avoid false stale-monitor errors', async () => {
  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const pausedHealth = buildBusinessHealth(
        { slug: 'dy', platforms: ['抖音'], status: 'paused' },
        [{
          id: 'p_dy', slug: 'dy', name: '抖音', platform: 'douyin', kind: 'l2_script', target: 'monitors/dy.mjs',
          eventType: 'comment.new', intervalSec: 300, consecutiveFailures: 0, status: 'active',
          nextRunAt: '2020-01-01T00:00:00.000Z', createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z',
        }],
        [], [], [],
      );
      assert.equal(pausedHealth[0].status, 'paused');
      assert.equal(pausedHealth[0].detail, '工位已暂停');

      const diagCheck = buildWorkstreamDiagnosis(
        { slug: 'blog-ops', title: '博客', status: 'active', phase: 'ready', recentRuns: [] },
        [{ platform: '博客园', status: 'error', detail: '有 1 条事件待人工核实' }],
      );
      assert.equal(diagCheck?.actions[0].kind, 'open_monitoring');
      assert.equal(diagCheck?.actions[0].primary, true);
      assert.equal(diagCheck?.actions.find((a) => a.kind === 'ask_fix')?.primary, undefined);

      const ev1 = store.events.ingest({
        source: 'monitor', sourceAccount: 'cnblogs', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cb:1:20', businessKey: 'cnblogs:post:1:count:20', targetSlug: 'blog-ops',
        priority: 1, title: 'Evt1', summary: 'Count 19->20', payload: { url: 'https://www.cnblogs.com/test/p/1' },
      }).record;
      store.events.markDispatched([ev1.id], 'task_1');
      store.events.resolveByIds([ev1.id], 'needs_check', '缺少确认凭证');

      assert.equal(store.events.resolveHumanCheck('other-ws', ev1.id, 'verified'), null);

      const requeuedSlugs = [];
      const route = createMonitoringRoutes({
        monitors: store.monitors,
        subscriptions: store.subscriptions,
        events: store.events,
        getDetail: () => null,
        runPlanNow: async () => { throw new Error('unused'); },
        onEventRequeued: (s) => requeuedSlugs.push(s),
      });

      const sendReq = async (pathname, body) => {
        let status = 0;
        let json;
        await route.handle({
          method: 'POST', ownerSessionKey: 'paired-owner-fixture',
          url: new URL(`http://127.0.0.1${pathname}`),
          readJson: async () => body,
          sendJson: (s, d) => { status = s; json = d; },
        });
        return { status, json };
      };

      const resQueued = await sendReq(`/api/workstreams/blog-ops/events/${ev1.id}/resolve`, { decision: 'queued' });
      assert.equal(resQueued.status, 200);
      assert.equal(resQueued.json.event.status, 'queued');
      assert.deepEqual(requeuedSlugs, ['blog-ops']);

      // Re-enter needs_check and test 'verified' & 404 on second attempt
      store.events.markDispatched([ev1.id], 'task_2');
      store.events.resolveByIds([ev1.id], 'needs_check', 'check again');
      const resVerified = await sendReq(`/api/workstreams/blog-ops/events/${ev1.id}/resolve`, { decision: 'verified' });
      assert.equal(resVerified.status, 200);
      assert.equal(resVerified.json.event.status, 'verified');
      assert.equal(resVerified.json.event.settlementReason, 'human_verified');

      await assert.rejects(
        () => sendReq(`/api/workstreams/blog-ops/events/${ev1.id}/resolve`, { decision: 'dismissed' }),
        /Pending needs_check event not found/,
      );
      await assert.rejects(
        () => sendReq(`/api/workstreams/blog-ops/events/${ev1.id}/resolve`, { decision: 'bad' }),
        /Invalid decision/,
      );

      // Test 'dismissed' on a fresh event
      const ev2 = store.events.ingest({
        source: 'monitor', sourceAccount: 'cnblogs', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cb:2:5', businessKey: 'cnblogs:post:2:count:5', targetSlug: 'blog-ops',
        priority: 1, title: 'Evt2', summary: 'Count 4->5', payload: {},
      }).record;
      store.events.markDispatched([ev2.id], 'task_3');
      store.events.resolveByIds([ev2.id], 'needs_check', 'check');
      const resDismiss = await sendReq(`/api/workstreams/blog-ops/events/${ev2.id}/resolve`, { decision: 'dismissed', note: '博主自评' });
      assert.equal(resDismiss.status, 200);
      assert.equal(resDismiss.json.event.status, 'failed');
      assert.equal(resDismiss.json.event.settlementReason, 'human_dismissed');
      assert.equal(resDismiss.json.event.lastError, '博主自评');
    } finally {
      store.close();
    }
  });
});

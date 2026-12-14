import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstream-activity.js';
import {
  buildPlatformHealth,
  buildWorkstreamDiagnosis,
  extractRecoveryEvents,
} from '../dist/runtime/workstream-diagnostics.js';
import { WorkstreamService } from '../dist/runtime/workstream-service.js';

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
    store.tasks.claim(task);
    store.tasks.finish({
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

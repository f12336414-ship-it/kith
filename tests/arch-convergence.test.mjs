import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  parseGatewayBilling,
  probeConnectionQuota,
} from '../dist/adapters/engines/connection-quota.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION } from '../dist/adapters/storage/sqlite-migrations.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { EventRouter } from '../dist/runtime/workstreams/event-router.js';
import { planEventSettlement } from '../dist/runtime/workstreams/event-settlement.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { ModelQuotaCache } from '../dist/runtime/model-quota-cache.js';
import { ModelService } from '../dist/runtime/model-service.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { buildBusinessHealth } from '../dist/runtime/workstreams/service-health.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { ApprovalTickets } from '../dist/runtime/permissions/approval-tickets.js';
import { reserveRule } from '../dist/runtime/permissions/permission-target.js';
import { TASK_TOOL_GUIDANCE, recoveryPromptForTrace, unresolvedRefusal } from '../dist/runtime/tasks/task-shell.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { pendingScopeActions } from '../dist/runtime/workstreams/workstream-recovery.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { runCnblogsProbe } from '../scripts/monitors/blog-cnblogs-comments.mjs';
import { runCsdnProbe } from '../scripts/monitors/blog-csdn-comments.mjs';
import { runJuejinProbe } from '../scripts/monitors/blog-juejin-comments.mjs';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-arch-conv-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeEnv(ws) {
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
    activity, messageRepo: store.messages, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions,
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events,
    proactive, schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: JSON.stringify({ ok: true, changed: false, events: [] }), stderr: '', timedOut: false }; } },
    eventBus: bus,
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

test('01 & 02: system-sandbox does not mark workstream busy; busy flush consolidates A,B,C into one batch even across sweeps', async () => {
  await withTempWs(async (ws) => {
    const env = makeEnv(ws);
    try {
      env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: csdn, juejin, cnblogs\n---\n# Blog');
      env.workstreams.syncAllFromMemory();
      // The long-running coordinator, not the worker, registered this monitor.
      env.store.monitors.upsertPlan({
        id: 'p_batch_monitor', slug: 'blog-ops', name: 'CSDN', platform: 'csdn', kind: 'l2_script',
        target: 'monitors/blog-csdn-comments.mjs', eventType: 'comment.new', intervalSec: 300,
        nextRunAt: new Date(Date.now() + 290_000).toISOString(),
      }, 'blog-ops');

      // Active system-sandbox probes must NOT make workstream busy
      const now = new Date().toISOString();
      env.store.tasks.create({
        id: 'sbx-probe-1', kind: 'system-sandbox', title: 'CSDN probe', scopeId: 'ws:blog-ops',
        idempotencyKey: 'sbx1', payloadJson: '{}', resourceKeysJson: '[]', queueProfile: 'fast',
        sideEffect: false, status: 'running', createdAt: now, updatedAt: now,
      });
      assert.equal(env.store.workstreams.runSummary('blog-ops').active, 0);
      assert.equal(env.workstreams.getWorkstream('blog-ops').activeRunCount, 0);

      // Route event 1 while workstream is free -> dispatches immediately
      const router = env.runtime.getEventRouter();
      const first = router.routeEvent({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'r-1', businessKey: 'csdn:comment:c1', targetSlug: 'blog-ops',
        priority: 1, title: 'C1', summary: 'First', payload: { commentId: 'c1' },
      });
      assert.equal(first.routed.length, 1);
      assert.equal(env.store.tasks.listActive().filter((t) => t.kind === 'workstream-step').length, 1);

      // While task 1 is dispatched & active, arrive A, B, C sequentially: flush skips safely without overlapping dispatches
      for (const k of ['A', 'B', 'C']) {
        router.routeEvent({
          source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
          rawEventId: `r-${k}`, businessKey: `csdn:comment:${k}`, targetSlug: 'blog-ops',
          priority: 1, title: `Comment ${k}`, summary: `Reply ${k}`, payload: { commentId: k },
        });
      }
      router.flushAllPending(['blog-ops']);
      assert.equal(env.store.tasks.listActive().filter((t) => t.kind === 'workstream-step').length, 1);

      // Once task 1 settles, A+B+C flush into ONE single consolidated batch task
      const lifecycle = new TaskLifecycleService(env.store.tasks);
      const t1 = env.store.tasks.listActive().find((t) => t.kind === 'workstream-step');
      const t1Claim = lifecycle.claim(t1);
      // Synthetic adapter receipt for the first event, not a model claim of external success.
      const guard = new ExternalActionGuard({ repo: env.store.actions });
      const owner = { taskId: t1.id, scopeId: 'ws:blog-ops' };
      const reserved = guard.reserve({ ...owner, platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'csdn:comment:c1', content: 'Thank you' });
      assert.equal(reserved.allowed, true);
      guard.finish({ actionId: reserved.actionId, status: 'confirmed', externalId: 'c1-reply' }, owner, 'reserved', 'adapter');
      const receipt = { ...owner, status: 'done', summary: 'done 1', finishedAt: new Date().toISOString(), reportedOutcome: { status: 'completed', summary: 'First event handled; adapter confirmed reply' } };
      lifecycle.complete(t1.id, t1Claim.attempt.id, receipt);
      env.runtime.onTaskCompleted(t1, receipt, 'Replied to c1');
      assert.equal(env.store.events.listBySlug('blog-ops').find(e => e.id === first.routed[0].id)?.status, 'verified');
      const batchTask = env.store.tasks.listActive().find((t) => t.kind === 'workstream-step');
      assert.ok(batchTask);
      assert.equal(JSON.parse(batchTask.payloadJson).trigger.data.eventIds.length, 3);

      // Also verify sqlite-workstream-schedule evt: supersede when paused/delayed actions stack across sweeps
      env.store.schedule.enqueueAction({ slug: 'blog-ops', key: 'evt:blog-ops:x1', dueAt: Date.now() + 60_000, priority: 1, payloadJson: JSON.stringify({ data: { eventIds: ['x1'] } }) }, 'monitor');
      env.store.schedule.enqueueAction({ slug: 'blog-ops', key: 'evt:blog-ops:x1,x2', dueAt: Date.now() + 60_000, priority: 1, payloadJson: JSON.stringify({ data: { eventIds: ['x1', 'x2'] } }) }, 'monitor');
      env.store.schedule.enqueueAction({ slug: 'blog-ops', key: 'evt:blog-ops:x1,x2', dueAt: Date.now() + 60_000, priority: 1, payloadJson: JSON.stringify({ data: { eventIds: ['x1', 'x2'] } }) }, 'monitor');
      const evtActions = env.store.schedule.pendingActions().filter((a) => a.key.startsWith('evt:'));
      assert.equal(evtActions.length, 1);
      assert.equal(JSON.parse(evtActions[0].payloadJson).data.eventIds.length, 2);
    } finally {
      env.close();
    }
  });
});

test('03 & 04: Reverse-order B-only confirmation leaves A needs_check, and ExternalActionGuard canonicalizes target keys', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const guard = new ExternalActionGuard({ repo: store.actions });
      const taskId = 'task_batch_rev';
      const now = new Date().toISOString();
      store.tasks.create({
        id: taskId, kind: 'workstream-step', title: 'Reply batch', scopeId: 'ws:blog-ops',
        idempotencyKey: 'k_rev', payloadJson: JSON.stringify({ project: 'blog-ops' }),
        resourceKeysJson: '[]', queueProfile: 'heavy', sideEffect: true,
        status: 'running', createdAt: now, updatedAt: now,
      });

      const rA = store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'csdn:100:A', businessKey: 'csdn:comment:111A', targetSlug: 'blog-ops',
        priority: 1, title: 'Comment A', summary: 'Question A', payload: {},
      }).record;
      const rB = store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'csdn:100:B', businessKey: 'csdn:comment:222B', targetSlug: 'blog-ops',
        priority: 1, title: 'Comment B', summary: 'Question B', payload: {},
      }).record;
      store.events.markDispatched([rA.id, rB.id], taskId);

      // Model confirms ONLY B using '#222B' and actionType 'comment_reply'
      const resvB = guard.reserve({
        platform: 'csdn', account: 'me', actionType: 'comment_reply',
        targetHint: '#222B', targetKey: 'csdn:222B', content: 'Thanks B!',
        taskId, scopeId: 'ws:blog-ops',
      });
      assert.equal(resvB.allowed, true);
      guard.finish({ actionId: resvB.actionId, status: 'confirmed', externalId: '222B', externalUrl: 'https://blog.csdn.net/me/article/details/100#222B' }, { taskId, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');

      // Canonical dedup blocks second reply to 222B with rewritten text via '#222B' or 'csdn:comment:222B' or 'reply_comment'
      const dup1 = guard.reserve({
        platform: 'csdn', account: 'me', actionType: 'reply',
        targetKey: 'csdn:comment:222B', content: 'Different text B', taskId, scopeId: 'ws:blog-ops',
      });
      assert.equal(dup1.allowed, false);
      const dup2 = guard.reserve({
        platform: 'csdn', account: 'me', actionType: 'reply_comment',
        targetHint: 'reply #222B', content: 'Yet another wording', taskId, scopeId: 'ws:blog-ops',
      });
      assert.equal(dup2.allowed, false);

      // Settlement must verify B and flag A as needs_check
      const dispatched = store.events.listPendingBySlug('blog-ops').filter((e) => e.status === 'dispatched');
      const actions = store.actions.listRecent({ taskId, limit: 20 });
      const task = store.tasks.getById(taskId);
      const settled = planEventSettlement(dispatched, actions, task, {
        taskId, scopeId: 'ws:blog-ops', status: 'done', summary: 'Replied B only', finishedAt: now,
      }, 'DONE B');
      const opA = settled.ops.find((o) => o.eventIds.includes(rA.id));
      const opB = settled.ops.find((o) => o.eventIds.includes(rB.id));
      assert.equal(opB?.status, 'verified');
      assert.equal(opA?.status, 'needs_check');

      // Coarse count-level CNBlogs event cannot guess verified without matching target evidence -> stays needs_check.
      const rCn = store.events.ingest({
        source: 'monitor', sourceAccount: 'cnblogs', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cnblogs:99:count:2', businessKey: 'cnblogs:post:99:count:2', targetSlug: 'blog-ops',
        priority: 1, title: 'CNBlogs post', summary: 'count increased', payload: {},
      }).record;
      const cnPlan = planEventSettlement([rCn], [{
        id: 'act_cn1', taskId, scopeId: 'ws:blog-ops', platform: 'cnblogs', account: 'me',
        actionType: 'reply', contentHash: 'h', targetKey: 'comment:555',
        status: 'confirmed', evidenceSource: 'adapter', createdAt: now, updatedAt: now,
      }], task, { taskId, scopeId: 'ws:blog-ops', status: 'done', summary: 'Done', finishedAt: now });
      assert.equal(cnPlan.ops[0]?.status, 'needs_check');
    } finally {
      store.close();
    }
  });
});

test('05: Multi-workstream subscriptions deliver same raw event independently and enforce matchPattern under schema v12', async () => {
  await withTempWs(async (ws) => {
    const env = makeEnv(ws);
    try {
      assert.equal(env.store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
      assert.ok(LATEST_SCHEMA_VERSION >= 12);
      env.mem.writeProject('ws-alpha', '---\nstatus: active\nautonomy: full\n---\n# Alpha');
      env.mem.writeProject('ws-beta', '---\nstatus: active\nautonomy: full\n---\n# Beta');
      env.mem.writeProject('ws-gamma', '---\nstatus: active\nautonomy: full\n---\n# Gamma');
      env.workstreams.syncAllFromMemory();

      env.store.subscriptions.upsertSubscription({ source: 'email', eventType: 'alert', platform: 'x', targetSlug: 'ws-alpha', priority: 1, matchPattern: 'URGENT' });
      env.store.subscriptions.upsertSubscription({ source: 'email', eventType: 'alert', platform: 'x', targetSlug: 'ws-beta', priority: 1 });
      env.store.subscriptions.upsertSubscription({ source: 'email', eventType: 'alert', platform: 'x', targetSlug: 'ws-gamma', priority: 1, matchPattern: 'BILLING_ONLY' });

      const res = env.runtime.getEventRouter().routeEvent({
        source: 'email', sourceAccount: 'qq', eventType: 'alert', platform: 'x',
        rawEventId: 'mail-uid-77', priority: 1, title: 'URGENT: account notice', summary: 'check X', payload: {},
      });
      assert.equal(res.routed.length, 2);
      assert.equal(env.store.events.listBySlug('ws-alpha').length, 1);
      assert.equal(env.store.events.listBySlug('ws-beta').length, 1);
      assert.equal(env.store.events.listBySlug('ws-gamma').length, 0);
    } finally {
      env.close();
    }
  });
});

test('06: Blog collectors fail closed on API/HTML errors and paginate beyond 12 articles', async () => {
  const csdnErr = await runCsdnProbe({
    username: 'u', cursor: { initialized: true, seenIds: ['1'] },
    fetchImpl: async () => ({ code: 500, msg: 'rate limited', data: null }),
  });
  assert.equal(csdnErr.ok, false);

  const page1 = Array.from({ length: 20 }, (_, i) => ({ articleId: `a${i}`, title: `Art ${i}`, commentCount: 0 }));
  const page2 = [{ articleId: 'a20', title: 'Art 20', commentCount: 1 }];
  const csdnPaginated = await runCsdnProbe({
    username: 'u',
    cursor: { initialized: true, seenIds: ['old'], counts: {} },
    fetchImpl: async (url) => {
      if (url.includes('page=1&size=20&businessType=blog')) return { code: 200, data: { list: page1 } };
      if (url.includes('page=2&size=20&businessType=blog')) return { code: 200, data: { list: page2 } };
      return { code: 200, data: { list: [{ info: { commentId: 'c999', userName: 'reader', nickName: 'R', content: 'page2!' } }] } };
    },
  });
  assert.equal(csdnPaginated.ok, true);
  assert.equal(csdnPaginated.events.length, 1);
  assert.equal(csdnPaginated.events[0].businessKey, 'csdn:comment:c999');

  const jjCmtErr = await runJuejinProbe({
    userId: 'u1', cursor: { initialized: true, seenIds: [] },
    postImpl: async (url) => url.includes('query_list')
      ? { err_no: 0, has_more: false, data: [{ article_id: '1', article_info: { comment_count: 1, title: 'T' } }] }
      : { err_no: 403, err_msg: 'waf' },
  });
  assert.equal(jjCmtErr.ok, false);

  const cnHtmlErr = await runCnblogsProbe({
    blogApp: 'app1', cursor: { initialized: true, counts: {} },
    fetchText: async () => '<html><body>Blocked by WAF</body></html>',
  });
  assert.equal(cnHtmlErr.ok, false);
});

test('07, 08, 09 & P2 runIndex: atomic tx rollback, startup recovery preserving draft/events, notice dedupe & waitReason replay', async () => {
  await withTempWs(async (ws) => {
    const env = makeEnv(ws);
    try {
      env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: draft\n---\n# Blog');
      env.workstreams.syncAllFromMemory();

      const ev = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'tx-1', businessKey: 'csdn:comment:tx1', targetSlug: 'blog-ops',
        priority: 1, title: 'TX comment', summary: 'TX body', payload: {},
      }).record;

      // Inject DB abort during task INSERT to confirm event_inbox & run_seq roll back atomically
      const rawDb = new DatabaseSync(env.dbPath);
      rawDb.exec(`CREATE TRIGGER abort_task_ins BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'inject_fail'); END;`);
      assert.throws(() => env.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Atomic step', project: 'blog-ops',
        payload: { project: 'blog-ops', trigger: { data: { eventIds: [ev.id] } } },
      }));
      rawDb.exec(`DROP TRIGGER abort_task_ins;`);
      rawDb.close();

      assert.equal(env.workstreams.getRunSeq('blog-ops'), 0);
      assert.equal(env.store.events.listBySlug('blog-ops')[0].status, 'queued');

      // Real dispatch allocates runIndex=1 and marks event dispatched atomically
      const { task } = env.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Step 1', project: 'blog-ops', sideEffect: true,
        payload: { project: 'blog-ops', autonomy: 'draft', trigger: { source: 'monitor', data: { eventIds: [ev.id], events: [{ id: ev.id }] } } },
      });
      assert.equal(JSON.parse(task.payloadJson).runIndex, 1);
      assert.equal(env.store.events.listBySlug('blog-ops')[0].status, 'dispatched');

      // Crash recovery preserves draft autonomy ceiling, runIndex=1, and carry eventIds
      const lifecycle = new TaskLifecycleService(env.store.tasks);
      lifecycle.claim(task);
      env.tasks.reconcileOnStartup();
      env.runtime.recoverInterruptedOnStartup();
      const recTask = env.store.tasks.listActive().find((t) => t.scopeId === 'ws:blog-ops' && t.status === 'queued');
      assert.ok(recTask);
      const recPayload = JSON.parse(recTask.payloadJson);
      assert.equal(recPayload.autonomy, 'draft');
      assert.equal(recPayload.runIndex, 1);
      assert.deepEqual(recPayload.trigger.data.eventIds, [ev.id]);
      assert.equal(env.store.events.listBySlug('blog-ops')[0].taskId, recTask.id);

      // 09: waitFor='user' + dedupeKey replay sends notice ONCE and preserves waitFor='user'
      env.mem.writeProject('manual-ops', '---\nstatus: active\nautonomy: full\n---\n# M');
      env.workstreams.syncAllFromMemory();
      const tStep = env.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Ask human', project: 'manual-ops',
        payload: { project: 'manual-ops', autonomy: 'full', trigger: { source: 'user', summary: 's' } },
      }).task;
      lifecycle.claim(tStep);
      const out = '```kith-result\n{"status":"blocked","blocker":"user","summary":"请确认文案"}\n```';
      env.runtime.onTaskCompleted(tStep, { taskId: tStep.id, scopeId: 'ws:manual-ops', status: 'done', summary: 'wait', finishedAt: new Date().toISOString() }, out);
      assert.equal(env.notices.length, 1);
      assert.equal(env.workstreams.getWorkstream('manual-ops').waitFor, 'user');

      // Replay while waitFor='user' with same reason must NOT duplicate notice and must keep waitFor='user'
      env.runtime.onTaskCompleted(tStep, { taskId: tStep.id, scopeId: 'ws:manual-ops', status: 'done', summary: 'wait', finishedAt: new Date().toISOString() }, out);
      assert.equal(env.notices.length, 1);
      assert.equal(env.workstreams.getWorkstream('manual-ops').waitFor, 'user');
    } finally {
      env.close();
    }
  });
});

test('10: pendingScopeActions finds old uncertain actions past 30 global actions', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const guard = new ExternalActionGuard({ repo: store.actions });
      const old = guard.reserve({
        platform: 'csdn', account: 'a', actionType: 'reply', targetKey: 'csdn:comment:old1',
        content: 'old reply', taskId: 't0', scopeId: 'ws:blog-ops',
      });
      guard.finish({ actionId: old.actionId, status: 'uncertain' }, { taskId: 't0', scopeId: 'ws:blog-ops' });
      for (let i = 0; i < 36; i += 1) {
        const res = guard.reserve({
          platform: 'x', account: 'other', actionType: 'post', targetHint: `post-${i}`,
          content: `msg-${i}`, taskId: `tx-${i}`, scopeId: 'ws:social-ops',
        });
        guard.finish({ actionId: res.actionId, status: 'confirmed' }, { taskId: `tx-${i}`, scopeId: 'ws:social-ops' }, 'reserved', 'adapter');
      }
      const pending = pendingScopeActions(store.actions, 'blog-ops');
      assert.equal(pending.length, 1);
      assert.equal(pending[0].id, old.actionId);
    } finally {
      store.close();
    }
  });
});

test('Sec 3 & 4: custom monitor scripts require sandbox ask, hash/legacy grants do not skip sandbox approval, store blocks hijack, and 2-round compaction keeps unrelated rules', async () => {
  const customVerdict = decideTaskPermission({
    toolName: 'kith_sandbox_exec',
    kind: 'execute',
    title: 'custom probe',
    rawInput: { command: '[ -f "/work/tools/monitors/evil.mjs" ] && node "/work/tools/monitors/evil.mjs"', allowNetwork: true },
  }, { scopeId: 'ws:blog-ops', monitorProbe: true });
  assert.equal(customVerdict.rule, 'sandbox');
  assert.equal(customVerdict.decision, 'ask');

  const obsoletePolicy = {allowAll:true,defaults:{sandbox:'allow'},scopes:{}};
  const deniedBuiltin = decideTaskPermission({
    toolName: 'kith_sandbox_exec',
    kind: 'execute',
    title: 'builtin probe',
    rawInput: { command: '[ -f "/work/tools/monitors/blog-csdn-comments.mjs" ] && node "/work/tools/monitors/blog-csdn-comments.mjs"', allowNetwork: true },
  }, { scopeId: 'ws:blog-ops', monitorProbe: true, policy: obsoletePolicy });
  assert.equal(deniedBuiltin.rule, 'sandbox');
  assert.equal(deniedBuiltin.decision, 'ask');

  await withTempWs(async (ws) => {
    const env = makeEnv(ws);
    try {
      env.mem.writeProject('a-ws', '---\nstatus: active\nautonomy: full\n---\n# A');
      env.mem.writeProject('b-ws', '---\nstatus: active\nautonomy: full\n---\n# B');
      env.workstreams.syncAllFromMemory();

      env.store.monitors.upsertPlan({
        id: 'p_a', slug: 'a-ws', name: 'P', platform: 'csdn', kind: 'l2_script',
        target: 'monitors/blog-csdn-comments.mjs', eventType: 'comment.new', intervalSec: 300,
      }, 'a-ws');
      assert.throws(() => env.store.monitors.upsertPlan({
        id: 'p_a', slug: 'b-ws', name: 'Hijack', platform: 'csdn', kind: 'l2_script',
        target: 'monitors/blog-csdn-comments.mjs', eventType: 'comment.new', intervalSec: 300,
      }, 'b-ws'), /跨工位/);
      assert.throws(() => env.store.monitors.deletePlan('p_a', 'b-ws'), /其他工位/);

      // Workstream task cannot save 'general' lessons
      const handlers = createInternalToolHandlers({
        workspaceDir: ws, workstreams: env.workstreams, memory: env.mem,
        tasks: { dispatchTask: env.tasks.dispatchTask.bind(env.tasks), inspectTask: (id) => env.tasks.inspectTask(id) },
        cancelTask: async () => ({ cancelled: false }),
        sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { applyL1Skill: () => { throw new Error('unused'); } },
        proactive: env.proactive, loginPrompts: { requestLogin: async () => ({ ok: false }) },
      });
      const wsTask = env.tasks.dispatchTask({ kind: 'workstream-step', title: 'S', project: 'a-ws', payload: { project: 'a-ws' } }).task;
      await assert.rejects(
        handlers.memorySave({ target: 'lesson', scope: 'general', summary: 'Global poison', content: 'bad' }, { lane: 'task', taskId: wsTask.id }),
        /通用经验|其他工位/
      );

      // Context compaction: "不要覆盖文件" does not drop "未经确认不得发布文章"; 2-round multi-clause update scrubs replaced clause
      const ctxMgr = new ChatContextManager({
        messageRepo: env.store.messages,
        maintenance: env.store.maintenance,
        slots: { maxSessionTurns: 2, recentTailChars: 90, compactTriggerChars: 40, singleMsgFoldChars: 200 },
      });
      const baseTime = Date.now() - 10_000;
      const push = (id, role, content, offset) => env.store.messages.append({
        id, sessionId: 's', scopeId: 'main', role, content, createdAt: new Date(baseTime + offset).toISOString(),
      });
      push('m1', 'user', '未经确认不得发布文章', 100);
      push('m2', 'assistant', '明白。', 200);
      push('m3', 'user', '不要覆盖文件，谢谢', 300);
      push('m4', 'assistant', '好的。', 400);
      push('m5', 'user', '日报用甲、工单用甲', 500);
      push('m6', 'assistant', '收到。', 600);
      await ctxMgr.compactScope('main', true);

      push('m7', 'user', '工单改用乙', 700);
      push('m8', 'assistant', '已切换。', 800);
      push('m9', 'user', '继续检查', 900);
      await ctxMgr.compactScope('main', true);

      const boot = ctxMgr.buildScopeBootstrapData('main');
      assert.match(boot.scopeSummary, /未经确认不得发布文章/);
      assert.match(boot.scopeSummary, /日报用甲/);
      assert.match(boot.scopeSummary, /工单改用乙/);
      assert.doesNotMatch(boot.scopeSummary, /工单用甲/);
    } finally {
      env.close();
    }
  });
});

test('Sec 5.1-5.3: Workstream monitor syncs monitor_plans immediately, health flags needs_check/stale backlog, quota host & cache isolate correctly', async () => {
  await withTempWs(async (ws) => {
    const env = makeEnv(ws);
    try {
      env.workstreams.createWorkstream({
        slug: 'blog-ops', title: 'Blog', goal: 'Ops', platforms: ['csdn'],
      });
      assert.equal(env.store.monitors.listPlans('blog-ops').length, 0);

      env.store.monitors.upsertPlan({
        id: 'p_csdn', slug: 'blog-ops', name: 'CSDN', platform: 'csdn', kind: 'l2_script',
        target: 'monitors/blog-csdn-comments.mjs', eventType: 'comment.new', intervalSec: 300,
        lastRunAt: new Date(Date.now() - 10_000).toISOString(),
        nextRunAt: new Date(Date.now() + 290_000).toISOString(),
      });
      assert.equal(env.store.monitors.listPlans('blog-ops').length, 1);
      const needsCheckEvt = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'nc-1', targetSlug: 'blog-ops', priority: 1, title: 'NC', summary: 'NC', payload: {},
      }).record;
      env.store.events.markDispatched([needsCheckEvt.id], 'task-none');
      env.store.events.resolveByIds([needsCheckEvt.id], 'needs_check', 'check manually');

      const health = buildBusinessHealth(
        env.workstreams.getWorkstream('blog-ops'),
        env.store.monitors.listPlans('blog-ops'),
        [],
        env.store.events.listPendingBySlug('blog-ops'),
        [],
      );
      assert.equal(health[0].status, 'error');
      assert.match(health[0].detail, /人工核实/);

      // Quota host security + billing fail-closed + ModelQuotaCache invalidation on connection switch
      assert.equal(parseGatewayBilling({ hard_limit_usd: 100 }, null), null);
      const evilQuota = await probeConnectionQuota({
        id: 'c_evil', name: 'Evil', version: 1, maxTasks: 1, models: ['m'], verifiedAt: '2026-12-14T00:00:00Z',
        httpMcp: false, kind: 'api', provider: 'openai', baseUrl: 'https://evil-openrouter.ai/v1',
      }, { apiKey: 'sk-fake' });
      assert.equal(evilQuota.balance?.source, 'local');

      let calls = 0;
      const qCache = new ModelQuotaCache(async (c) => {
        calls += 1;
        return { status: 'ok', fetchedAt: new Date().toISOString(), balance: { source: 'local', currency: 'USD', note: `profile:${c.acp.profileId}:v${c.version}` } };
      });
      const baseConn = {
        id: 'c_acp', name: 'Agy', version: 1, maxTasks: 1, models: ['m'], verifiedAt: '2026-12-14T00:00:00Z',
        httpMcp: true, kind: 'acp', acp: { preset: 'agy', profileId: 'acct-1' },
      };
      const q1 = await qCache.resolve(baseConn, { missingAuth: false, localUsage: { calls: 0, todayCalls: 0, inputTokens: 0, outputTokens: 0, todayCostUsd: 0, totalCostUsd: 0 } });
      const q2 = await qCache.resolve({ ...baseConn, version: 2, acp: { preset: 'agy', profileId: 'acct-2' } }, { missingAuth: false, localUsage: { calls: 0, todayCalls: 0, inputTokens: 0, outputTokens: 0, todayCostUsd: 0, totalCostUsd: 0 } });
      assert.equal(calls, 2);
      assert.equal(q1.balance?.note, 'profile:acct-1:v1');
      assert.equal(q2.balance?.note, 'profile:acct-2:v2');

      // Ensure ModelService invalidates cache on edit/save
      const settings = new SettingsStore(ws);
      const secrets = new SecretsStore(ws);
      settings.update({ models: { revision: 1, defaults: {}, workstreams: {}, connections: [{ ...baseConn, kind: 'api', provider: 'openai', secretName: 'KITH_MODEL_1', acp: undefined }] } });
      secrets.modelKeys.set('KITH_MODEL_1', 'sk-1');
      let svcCalls = 0;
      const svc = new ModelService({
        settings, keys: secrets.modelKeys, factory: () => { throw new Error('unused'); },
        oauth: { listProfiles: () => [], resolveProfileHome: () => ws },
        mcps: { listConfigs: () => [], getServersForLane: () => [] },
        tasks: env.store.tasks, workstreams: env.store.workstreams,
        quotaProbe: async () => ({ status: 'ok', fetchedAt: new Date().toISOString(), balance: { source: 'local', currency: 'USD', note: `n${++svcCalls}` } }),
        onChange: () => {},
      });
      await svc.inspectQuotas(['c_acp']);
      svc.edit({ revision: 1, id: 'c_acp', name: 'Renamed', maxTasks: 2 });
      const afterEdit = await svc.inspectQuotas(['c_acp']);
      assert.equal(afterEdit.quotas.c_acp.balance?.note, 'n2');
    } finally {
      env.close();
    }
  });
});

test('Project-file write denial directs execution worker to report evidence, never rewrite coordinator plan', async () => {
  await withTempWs(async (ws) => {
    assert.match(TASK_TOOL_GUIDANCE, /kith_memory_save\(target="project"/);
    const verdict = decideTaskPermission({
      toolName: 'write_file',
      kind: 'edit',
      title: 'write douyin-ops.md',
      rawInput: { Path: path.join(ws, 'memory', 'projects', 'douyin-ops.md') },
    }, { workspaceDir: ws, scopeId: 'ws:douyin-ops' });
    assert.equal(verdict.rule, 'protected');
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /协调层/);

    const trace = [{
      step: 'permission_auto_denied',
      rule: verdict.rule,
      decision: verdict.decision,
      reason: verdict.reason,
      toolCallId: 'tc_1',
      toolName: 'write_file',
    }];
    const recovery = recoveryPromptForTrace(trace, '写入被系统安全策略拒绝，任务未完成', 'douyin-ops');
    assert.ok(recovery);
    assert.match(recovery, /协调层/);
    assert.doesNotMatch(recovery, /projectName="douyin-ops"/);

    // Once the permitted local deliverable completes, unresolved refusal clears
    trace.push({ step: 'tool_executed', toolName: 'write_file' });
    assert.equal(recoveryPromptForTrace(trace, '已完成档案保存与样片渲染', 'douyin-ops'), null);
    assert.equal(unresolvedRefusal(trace, '已完成档案保存与样片渲染'), false);

    // Ordinary shell redirect continues using TASK_TOOL_GUIDANCE recovery
    const shellRecovery = recoveryPromptForTrace([{
      step: 'permission_auto_denied', rule: 'unverifiedShell', decision: 'redirect', toolCallId: 'tc_2', toolName: 'bash',
    }], '脚本被拦截');
    assert.ok(shellRecovery);
    assert.match(shellRecovery, /刚才的宿主命令已自动拦截/);

    // Recovered unverifiedShell redirect with safety disclaimer or prose "未执行" does not trigger false failure
    const recoveredRedirectTrace = [
      { step: 'permission_auto_denied', rule: 'unverifiedShell', decision: 'redirect', toolCallId: 'tc_3', toolName: 'bash' },
      { step: 'tool', id: 'tc_4', status: 'completed' },
      { step: 'tool_executed', toolName: 'write_file' },
    ];
    const disclaimerReply = '已完成全部只读调研（未执行任何抖音发布或线上账号修改），报告已落盘。上一版因断网未执行配音。';
    assert.equal(unresolvedRefusal(recoveredRedirectTrace, disclaimerReply), false);
    assert.equal(recoveryPromptForTrace(recoveredRedirectTrace, disclaimerReply, 'douyin-ops'), null);

    // Genuine failure cases remain caught by unresolvedRefusal
    assert.equal(unresolvedRefusal(recoveredRedirectTrace, '关键渲染步骤无法完成，任务未完成'), true);
    assert.equal(unresolvedRefusal(
      [{ step: 'permission_auto_denied', rule: 'unverifiedShell', decision: 'redirect', toolCallId: 'tc_5', toolName: 'bash' }],
      '命令未执行，被系统拦截',
    ), true);
    assert.equal(unresolvedRefusal(
      [
        { step: 'tool_executed', toolName: 'kith_send_email' },
        { step: 'permission_refused', toolCallId: 'tc_6', toolName: 'kith_send_email' },
      ],
      '第二封邮件未执行，已取消',
    ), true);
  });
});

test('draft_save maps to draft rule (requires exact approval in draft autonomy) and ApprovalTickets ignores stripped extra fields', () => {
  assert.equal(reserveRule('draft_save'), 'draft');
  assert.equal(reserveRule('save_draft'), 'draft');
  assert.equal(reserveRule('publish_video'), 'publish');
  assert.equal(reserveRule('other'), 'restricted');

  const draftAllowed = {allowAll:true,scopes:{'ws:douyin-ops':{draft:'allow'}},defaults:{}};
  const draftVerdict = decideTaskPermission({
    toolName: 'mcp__kith-core__kith_action_reserve',
    kind: 'other',
    title: 'reserve draft',
    rawInput: { platform: 'douyin', account: 'kith', actionType: 'draft_save', content: 'v1' },
  }, { scopeId: 'ws:douyin-ops', limited: true, policy: draftAllowed });
  assert.equal(draftVerdict.rule, 'draft');
  assert.equal(draftVerdict.decision, 'ask');

  // Same scope in draft mode STILL asks for public publish
  const pubVerdict = decideTaskPermission({
    toolName: 'mcp__kith-core__kith_action_reserve',
    kind: 'other',
    title: 'reserve pub',
    rawInput: { platform: 'douyin', account: 'kith', actionType: 'publish', content: 'v1' },
  }, { scopeId: 'ws:douyin-ops', limited: true, policy: draftAllowed });
  assert.equal(pubVerdict.rule, 'publish');
  assert.equal(pubVerdict.decision, 'ask');

  // ApprovalTickets produces identical key before (provider) and after (execute) Zod strips unknown fields
  const tickets = new ApprovalTickets();
  const providerKey = tickets.key('t1', {
    sessionId: 't1',
    toolName: 'mcp__kith-core__kith_action_reserve',
    kind: 'other',
    title: 't',
    rawInput: { platform: 'douyin', account: 'kith', actionType: 'draft_save', content: 'v1', dedupeKey: 'extra', targetUrl: 'https://x' },
    options: [],
  });
  const executeKey = tickets.key('t1', {
    sessionId: 't1',
    toolName: 'kith_action_reserve',
    kind: 'other',
    title: 't',
    rawInput: { platform: 'douyin', account: 'kith', actionType: 'draft_save', content: 'v1' },
    options: [],
  });
  assert.ok(providerKey && providerKey === executeKey);
  tickets.issue(providerKey);
  assert.equal(tickets.consume(executeKey), true);
  assert.equal(tickets.consume(executeKey), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { planEventSettlement } from '../dist/runtime/workstreams/event-settlement.js';
import { until } from './wait-for.mjs';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { bootP0Harness, invokeRoute, withTempWs } from './helpers/p0-harness.mjs';

test('T05: Strict 1-to-1 per-event verification, zero prose/single-candidate guessing, and attempt_version guard', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      const now = new Date().toISOString();
      const evt1 = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'e1', businessKey: 'csdn:comment:101', targetSlug: 'blog-ops', priority: 1, title: 'C1', summary: 'Q1', payload: {},
      }).record;
      const evt2 = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'e2', businessKey: 'csdn:comment:102', targetSlug: 'blog-ops', priority: 1, title: 'C2', summary: 'Q2', payload: {},
      }).record;

      const t1 = env.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Handle comments', project: 'blog-ops', queueProfile: 'workspace', sideEffect: true,
        payload: { project: 'blog-ops', autonomy: 'full', trigger: { source: 'monitor', summary: 'reply', data: { eventIds: [evt1.id, evt2.id] } } },
      }).task;
      env.store.events.markDispatched([evt1.id, evt2.id], t1.id);
      const dispatched = env.store.events.listPendingBySlug('blog-ops').filter((e) => e.status === 'dispatched');
      assert.equal(dispatched[0].attemptVersion, 1);

      // 1. Prose claiming "已全部回复 C1 和 C2" with 0 external actions CANNOT verify action_confirmed events.
      const prosePlan = planEventSettlement(dispatched, [], t1, { taskId: t1.id, scopeId: 'ws:blog-ops', status: 'done', summary: '已全部回复 C1 和 C2', finishedAt: now }, '已全部回复 C1 和 C2');
      assert.equal(prosePlan.ops.length, 2);
      assert.ok(prosePlan.ops.every((o) => o.status === 'needs_check'));

      // 2. Single confirmed action for 101 ONLY verifies evt1; evt2 remains needs_check (never guessed!).
      const rev1 = env.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'comment:101', content: 'ans1',
        taskId: t1.id, scopeId: 'ws:blog-ops',
      });
      assert.equal(rev1.allowed, true);
      env.actionGuard.finish({ actionId: rev1.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/c/101' }, { taskId: t1.id, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');
      const partialPlan = planEventSettlement(dispatched, env.store.actions.listByTask(t1.id), t1, {
        taskId: t1.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'replied 101', finishedAt: now,
      });
      const op1 = partialPlan.ops.find((o) => o.eventIds.includes(evt1.id));
      const op2 = partialPlan.ops.find((o) => o.eventIds.includes(evt2.id));
      assert.equal(op1?.status, 'verified');
      assert.equal(op2?.status, 'needs_check');

      // 3. Re-dispatch increments attempt_version -> stale settlement carrying expectedAttempts=[1] cannot overwrite attempt 2!
      env.store.events.resolveByIds([evt2.id], 'queued', 'requeue');
      env.store.events.markDispatched([evt2.id], 'task_newer');
      assert.equal(env.store.events.listPendingBySlug('blog-ops').find((e) => e.id === evt2.id).attemptVersion, 2);
      const staleChanged = env.store.events.resolveByIds([evt2.id], 'needs_check', 'stale close', undefined, {
        taskId: t1.id, attempts: { [evt2.id]: 1 },
      });
      assert.equal(staleChanged, 0);
      assert.equal(env.store.events.listPendingBySlug('blog-ops').find((e) => e.id === evt2.id).status, 'dispatched');
    } finally {
      await h.close();
    }
  });
});

test('T06: publishIntentId deduplication, model_reported URL/ID check, and read-only /api/monitoring/audit', async () => {
  await withTempWs(async (ws) => {
    let actionId;
    const h = bootP0Harness(ws, {onPrompt: async ({taskId, scopeId, handlers}) => {
      const ctx = {taskId, scopeId, lane:'task'};

      // 1. model_reported confirmed without externalId or externalUrl -> downgraded to uncertain!
      const a1 = await handlers.actionReserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'intent_01',
        title: 'Post 1', targetHint: 'article:1', content: 'body 1',
      }, ctx);
      assert.equal(a1.allowed, true);
      const fBad = await handlers.actionFinish({
        actionId: a1.actionId, status: 'confirmed', note: 'claimed done without proof',
      }, ctx);
      assert.equal(fBad.action?.status, 'uncertain');
      assert.equal(fBad.action?.evidenceSource, 'model_reported');

      // 2. Duplicate publishIntentId even with different contentHash is blocked!
      const dupIntent = await handlers.actionReserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'intent_01',
        title: 'Post 1', targetHint: 'article:999', content: 'totally different content v2',
      }, ctx);
      assert.equal(dupIntent.allowed, false);

      // 3. Reconciling via explicit kith_action_reconcile with externalUrl unlocks cleanly, and model_reported WITH URL succeeds.
      const rec = await handlers.actionReconcile({
        actionId: a1.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/me/article/details/1001',
        note: 'verified live URL in browser',
      }, ctx);
      assert.equal(rec.action?.status, 'confirmed');
      assert.equal(rec.action?.evidenceSource, 'model_reconcile');

      actionId = a1.actionId;
      return {text:'ok', stopReason:'end_turn', durationMs:1, toolCalls:4};
    }});
    try {
      const env = h.env;
      env.bus.on('task.approval_needed', ev => {
        assert.equal(ev.toolName, 'kith_action_reconcile');
        void env.taskLane.resolveApproval(ev.approvalId, 'approved');
      });
      env.workstreams.createWorkstream({slug:'blog-ops',title:'Blog',status:'active',autonomy:'full'});
      const res=env.runtime.triggerStep('blog-ops',{source:'user',summary:'publish post'});
      assert.equal(res.accepted,true);
      await until(()=>env.store.tasks.getById(res.task.id).status==='done');
      assert.ok(actionId);
      // 4. Audit route lists verified vs needs_check events read-only.
      const evtVerified = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'ev_aud_1', targetSlug: 'blog-ops', priority: 1, title: 'Aud1', summary: 'S1', payload: {},
      }).record;
      env.store.events.markDispatched([evtVerified.id], res.task.id);
      env.store.events.resolveByIds([evtVerified.id], 'verified', undefined, actionId);

      const audit = await invokeRoute(env.monitoringRoutes, 'GET', '/api/monitoring/audit', undefined, 'slug=blog-ops');
      assert.equal(audit.statusCode, 200);
      assert.equal(audit.payload.items.length, 1);
      assert.equal(audit.payload.items[0].status, 'verified');
      assert.equal(audit.payload.items[0].externalActionId, actionId);
    } finally {
      await h.close();
    }
  });
});

test('T07: ActionGuard reconciliation blocks duplicate external send across retry/restart until reconciled', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      let env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      const rev = env.actionGuard.reserve({
        platform: 'juejin', account: 'me', actionType: 'reply', targetKey: 'comment:777', content: 'first reply',
        taskId: 't_crashed', scopeId: 'ws:blog-ops',
      });
      assert.equal(rev.allowed, true);
      env.actionGuard.finish({ actionId: rev.actionId, status: 'uncertain', note: 'socket drop mid-submit' }, { taskId: 't_crashed', scopeId: 'ws:blog-ops' });

      // Simulate crash/reopen -> reserved/uncertain external actions block duplicate reply even with new wording.
      env = await h.reopen();
      const dup = env.actionGuard.reserve({
        platform: 'juejin', account: 'me', actionType: 'reply', targetKey: 'comment:777', content: 'reworded second attempt',
        taskId: 't_retry', scopeId: 'ws:blog-ops',
      });
      assert.equal(dup.allowed, false);
      assert.equal(dup.status, 'uncertain');

      // Only explicit reconciliation to failed_safe unlocks retrying; confirmed permanently blocks repeat.
      const confirmed = env.actionGuard.finish({
        actionId: rev.actionId, status: 'confirmed', externalId: '777-r1', note: 'verified already posted',
      }, { taskId: 't_retry', scopeId: 'ws:blog-ops' }, 'uncertain', 'user_reconcile');
      assert.equal(confirmed.action?.status, 'confirmed');
      const blockedAfterConfirm = env.actionGuard.reserve({
        platform: 'juejin', account: 'me', actionType: 'reply', targetKey: 'comment:777', content: 'third attempt',
        taskId: 't_later', scopeId: 'ws:blog-ops',
      });
      assert.equal(blockedAfterConfirm.allowed, false);
      assert.equal(blockedAfterConfirm.status, 'confirmed');
    } finally {
      await h.close();
    }
  });
});

test('T07b: post-count events match confirmed replies by post ID and reconcile stuck count needs_check rows', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      const now = new Date().toISOString();

      // 1) planEventSettlement matches post-count events 1-to-1 to their own post replies while keeping strict comment-ID isolation
      const evA = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cnblogs:23946497:16', businessKey: 'cnblogs:post:23946497:count:16',
        targetSlug: 'blog-ops', priority: 1, title: 'Ep01', summary: 'c16',
        payload: { postId: 23946497, previousCount: 15, feedbackCount: 16 },
      }).record;
      const evB = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cnblogs:23954514:5', businessKey: 'cnblogs:post:23954514:count:5',
        targetSlug: 'blog-ops', priority: 1, title: 'Ep03', summary: 'c5',
        payload: { postId: 23954514, previousCount: 4, feedbackCount: 5 },
      }).record;
      const tBatch = env.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Reply batch', project: 'blog-ops', sideEffect: true,
        payload: { project: 'blog-ops', autonomy: 'full', trigger: { source: 'monitor', summary: 'reply', data: { eventIds: [evA.id, evB.id] } } },
      }).task;
      env.store.events.markDispatched([evA.id, evB.id], tBatch.id);

      const actA = env.actionGuard.reserve({
        platform: 'cnblogs', account: 'smilexmr', actionType: 'reply', targetKey: 'comment:5432937', content: 're A',
        taskId: tBatch.id, scopeId: 'ws:blog-ops',
      });
      env.actionGuard.finish({
        actionId: actA.actionId, status: 'confirmed', externalId: '5432946',
        externalUrl: 'https://www.cnblogs.com/smilexmr/p/23946497#5432946', note: 'done A',
      }, { taskId: tBatch.id, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');

      // Single reply on post 23946497 settles ONLY evA -> verified; evB stays needs_check (wrong post!)
      const dispatched = env.store.events.listDispatchedByTask(tBatch.id);
      const settle = planEventSettlement(dispatched, env.store.actions.listByTask(tBatch.id), tBatch, {
        taskId: tBatch.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'replied A', finishedAt: now,
      });
      assert.equal(settle.ops.find((o) => o.eventIds.includes(evA.id))?.status, 'verified');
      assert.equal(settle.ops.find((o) => o.eventIds.includes(evB.id))?.status, 'needs_check');

      // 2) Reconcile stuck post-count + echo needs_check rows on supersedeStaleCountEvents()
      env.store.events.resolveByIds([evA.id], 'needs_check', 'legacy mismatch');
      env.store.events.resolveByIds([evB.id], 'needs_check', 'pending B');
      const actB = env.actionGuard.reserve({
        platform: 'cnblogs', account: 'smilexmr', actionType: 'reply', targetKey: 'comment:5432939', content: 're B',
        taskId: tBatch.id, scopeId: 'ws:blog-ops',
      });
      env.actionGuard.finish({
        actionId: actB.actionId, status: 'confirmed', externalId: '5432948',
        externalUrl: 'https://www.cnblogs.com/smilexmr/p/23954514#5432948', note: 'done B',
      }, { taskId: tBatch.id, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');

      const echoA = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cnblogs:23946497:17', businessKey: 'cnblogs:post:23946497:count:17',
        targetSlug: 'blog-ops', priority: 1, title: 'Ep01 echo', summary: 'c17',
        payload: { postId: 23946497, previousCount: 16, feedbackCount: 17 },
      }).record;
      env.store.events.markDispatched([echoA.id], 't_echo_a');
      env.store.events.resolveByIds([echoA.id], 'needs_check', 'self-echo');

      const nonCount = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'csdn:c999', businessKey: 'csdn:comment:c999',
        targetSlug: 'blog-ops', priority: 1, title: 'Unrelated', summary: 'u', payload: {},
      }).record;
      env.store.events.markDispatched([nonCount.id], 't_nc');
      env.store.events.resolveByIds([nonCount.id], 'needs_check', 'real unconfirmed');

      const fixed = env.store.events.supersedeStaleCountEvents();
      assert.equal(fixed, 3);
      const rows = env.store.events.listBySlug('blog-ops');
      assert.equal(rows.find((r) => r.id === evA.id).status, 'verified');
      assert.equal(rows.find((r) => r.id === evB.id).status, 'verified');
      assert.equal(rows.find((r) => r.id === echoA.id).status, 'verified');
      assert.equal(rows.find((r) => r.id === echoA.id).externalActionId, actA.actionId);
      assert.equal(rows.find((r) => r.id === nonCount.id).status, 'needs_check');
    } finally {
      await h.close();
    }
  });
});

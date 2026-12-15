import test from 'node:test';
import assert from 'node:assert/strict';
import { planEventSettlement } from '../dist/runtime/event-settlement.js';
import { ExternalActionGuard } from '../dist/runtime/external-action-guard.js';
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
      env.actionGuard.finish({ actionId: rev1.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/c/101' }, { taskId: t1.id, scopeId: 'ws:blog-ops' });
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
    const h = bootP0Harness(ws);
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      const res = env.runtime.triggerStep('blog-ops', { source: 'user', summary: 'publish post' });
      assert.equal(res.accepted, true);
      env.store.tasks.claim(res.task);
      const owner = { taskId: res.task.id, scopeId: 'ws:blog-ops' };
      const ctx = { taskId: res.task.id, scopeId: 'ws:blog-ops' };

      // 1. model_reported confirmed without externalId or externalUrl -> downgraded to uncertain!
      const a1 = await env.handlers.actionReserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'intent_01',
        title: 'Post 1', targetHint: 'article:1', content: 'body 1',
      }, ctx);
      assert.equal(a1.allowed, true);
      const fBad = await env.handlers.actionFinish({
        actionId: a1.actionId, status: 'confirmed', note: 'claimed done without proof',
      }, ctx);
      assert.equal(fBad.action?.status, 'uncertain');
      assert.equal(fBad.action?.evidenceSource, 'model_reported');

      // 2. Duplicate publishIntentId even with different contentHash is blocked!
      const dupIntent = await env.handlers.actionReserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'intent_01',
        title: 'Post 1', targetHint: 'article:999', content: 'totally different content v2',
      }, ctx);
      assert.equal(dupIntent.allowed, false);

      // 3. Reconciling via explicit kith_action_reconcile with externalUrl unlocks cleanly, and model_reported WITH URL succeeds.
      const rec = await env.handlers.actionReconcile({
        actionId: a1.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/me/article/details/1001',
        note: 'verified live URL in browser',
      }, ctx);
      assert.equal(rec.action?.status, 'confirmed');
      assert.equal(rec.action?.evidenceSource, 'model_reconcile');

      // 4. Audit route lists verified vs needs_check events read-only.
      const evtVerified = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'ev_aud_1', targetSlug: 'blog-ops', priority: 1, title: 'Aud1', summary: 'S1', payload: {},
      }).record;
      env.store.events.markDispatched([evtVerified.id], res.task.id);
      env.store.events.resolveByIds([evtVerified.id], 'verified', undefined, a1.actionId);

      const audit = await invokeRoute(env.monitoringRoutes, 'GET', '/api/monitoring/audit', undefined, 'slug=blog-ops');
      assert.equal(audit.statusCode, 200);
      assert.equal(audit.payload.items.length, 1);
      assert.equal(audit.payload.items[0].status, 'verified');
      assert.equal(audit.payload.items[0].externalActionId, a1.actionId);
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

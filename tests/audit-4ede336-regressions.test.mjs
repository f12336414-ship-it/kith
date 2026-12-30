import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { ImNotifier } from '../dist/adapters/channels/im-notifier.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { isCreationCandidateReady } from '../dist/domain/discovery/creation.js';
import { DEFAULT_CONTEXT_SLOTS } from '../dist/kernel/context-budget.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { createDiscoveryToolHandlers } from '../dist/runtime/discovery-tool-handlers.js';
import { planEventSettlement } from '../dist/runtime/workstreams/event-settlement.js';
import { ModelRouter } from '../dist/runtime/model-routing.js';
import { ModelService } from '../dist/runtime/model-service.js';
import { parseMonitorScriptOutput } from '../dist/runtime/workstreams/workstream-protocol.js';
import { bootP0Harness, invokeRoute, sha256, withTempWs } from './helpers/p0-harness.mjs';
import { until } from './wait-for.mjs';

const REAL_MINI_MP4 = Buffer.from(
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMWbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAACgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAkB0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAACgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAAoAAAAAAABAAAAAAG4bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAyAAAAAgBVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABY21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAASNzdGJsAAAAv3N0c2QAAAAAAAAAAQAAAK9hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDEgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANWF2Y0MBZAAK/+EAGGdkAAqs2UQmwEQAAAMABAAAAwDIPEiWWAEABmjr48siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAI7GAAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAQAAAgAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAAC2wAAAAEAAAAUc3RjbwAAAAAAAAABAAADRgAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTAxAAAACGZyZWUAAALjbWRhdAAAAq4GBf//qtxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjMgMDQ4MGNiMCAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0yIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtZXM9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj0yNSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAACVliIQAK//+2OfzLKf02rvwrMSZiqXDqy9r4GQm3R0JYLgNYPaJ',
  'base64',
);

const HEADER_ONLY_24B_MP4 = Buffer.from('000000186674797069736f6d0000000069736f6d6d703431', 'hex');

function seedReady(store, key, score, shareEligible = true) {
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
    discoveryId: id, score, creationEligible: true, shareEligible, facts: [`Verified ${key}`],
  });
  return id;
}

const seedDiscSettings = (e, p = {}) =>
  e.settings.update({
    discovery: { ...e.discovery.getSettings(), enabled: true, quietHoursStart: '00:00', quietHoursEnd: '00:00', defaultCreationWorkstream: 'blog-ops', ...p },
  });

test('Audit #1: ws:discovery read-only blocks kith_notify_user, pauseCreate blocks non-user creation, model feedback cannot trigger block_source or make_video', async () => {
  const sent = [];
  let notifyErr = '';
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, {
      channels: [
        { destination: () => 'qq:demo:owner', isVerifiedPersonalTarget: () => true, notify: async () => { sent.push('qq'); } },
        { destination: () => 'feishu:mock', isVerifiedPersonalTarget: () => false, notify: async () => { sent.push('feishu'); } },
      ],
      onPrompt: async ({ specs, taskId, scopeId }) => {
        const s = specs.find((x) => x.name === 'kith_notify_user');
        try { await s.execute({ title: 'sample', body: 'offline-only' }, { lane: 'task', taskId, scopeId }); }
        catch (err) { notifyErr = err.message; }
        return { text: 'done', stopReason: 'end_turn', toolCalls: 1, durationMs: 1 };
      },
    });
    try {
      const e = h.env;
      e.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', autonomy: 'full', status: 'active' });
      e.tasks.dispatchTask({ kind: 'ops', title: 'Explore', project: 'discovery', queueProfile: 'workspace' }, undefined, {
        origin: 'discovery', readOnly: true, allowDiscoveryReadOnly: true, denyPlatformWrites: true,
      });
      await until(() => Boolean(notifyErr), 3000, 15);
      assert.match(notifyErr, /拒绝|denied|禁止/i);
      assert.deepEqual(sent, []);

      // pauseCreate blocks automatic handoff and model feedback cannot trigger creation or block_source.
      seedDiscSettings(e, { pauseCreate: true });
      const discId = seedReady(e.store, 'paused-topic', 85);
      assert.throws(() => e.discovery.handoffToCreation({ discoveryId: discId }), (err) => err.code === 'CREATION_PAUSED');
      const hh = createDiscoveryToolHandlers(e.store.discovery, (ctx) => ctx.scopeId, (i) =>
        Promise.resolve({ ok: true, ...e.discovery.recordFeedback({ ...i, scope: 'kith' }) }));
      const fbTool = createInternalToolSpecs(hh).find((s) => s.name === 'kith_discovery_feedback');
      assert.equal(fbTool.parameters.kind.values.includes('make_video'), false);
      assert.equal(fbTool.parameters.kind.values.includes('block_source'), false);
      const fbRes = e.discovery.recordFeedback({ discoveryId: discId, scope: 'kith', kind: 'make_video' });
      assert.equal(fbRes.taskId, undefined);
      assert.throws(() => e.discovery.recordFeedback({ discoveryId: discId, scope: 'kith', kind: 'block_source' }), /屏蔽/);
      assert.equal(e.store.discovery.listDeliveries({ discoveryId: discId }).length, 0);
    } finally {
      await h.close();
    }
  });
});

test('Audit #2 & #6 JSON: model_reconcile requires public URL, local externalId stays needs_check, confirmed actions settle before platformIssues/failed, strict monitor JSON', async () => {
  const meta = {
    slug: 'blog-ops', id: 'p', name: 'comments', platform: 'csdn', eventType: 'comment.new',
    target: 'q', priority: 1, configJson: JSON.stringify({ requiredOutcome: 'action_confirmed' }),
  };
  for (const badOut of ['', '{}', '{"unexpected":true}']) {
    assert.equal(parseMonitorScriptOutput(badOut, meta, () => 'x').ok, false);
  }
  const downgradeAttempt = parseMonitorScriptOutput(JSON.stringify({ ok: true, events: [{ rawEventId: '101', requiredOutcome: 'read_only' }] }), meta, () => 'x');
  assert.equal(downgradeAttempt.events[0].requiredOutcome, 'action_confirmed');

  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, {
      onPrompt: async ({ taskId, scopeId, handlers }) => {
        const ctx = { taskId, scopeId, lane: 'task' };
        const a = await handlers.actionReserve({ platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'comment:101', content: 'sample' }, ctx);
        await handlers.actionFinish({ actionId: a.actionId, status: 'uncertain', note: 'result unknown' }, ctx);
        const r = await handlers.actionReconcile({ actionId: a.actionId, status: 'confirmed', note: 'prose only checked' }, ctx);
        assert.equal(r.updated, false);
        return { text: 'ok', stopReason: 'end_turn', durationMs: 1, toolCalls: 3 };
      },
    });
    try {
      const e = h.env;
      e.bus.on('task.approval_needed', ev => {
        assert.equal(ev.toolName, 'kith_action_reconcile');
        void e.taskLane.resolveApproval(ev.approvalId, 'approved');
      });
      e.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', autonomy: 'full', status: 'active' });
      const evt = e.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'r1', businessKey: 'csdn:comment:101', targetSlug: 'blog-ops', priority: 1, title: 'C1', summary: 'Q1', payload: {},
      }).record;
      e.runtime.triggerStep('blog-ops', { source: 'user', actor: 'user', summary: 'check', data: { eventIds: [evt.id] } });
      await until(() => e.store.events.listBySlug('blog-ops')[0].status === 'needs_check');
      assert.equal(e.store.events.listBySlug('blog-ops')[0].settlementReason, 'uncertain_external_action');

      // Test 2: model_reported local-label externalId cannot verify; trusted confirmed stays verified despite platformIssues or failed receipt; empty read_only cannot verify.
      const evt2 = e.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'r2', businessKey: 'csdn:comment:202', targetSlug: 'blog-ops', priority: 1, title: 'C2', summary: 'Q2', payload: {},
      }).record;
      const t2 = e.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Settle checks', project: 'blog-ops', queueProfile: 'workspace', sideEffect: true,
        payload: { project: 'blog-ops', autonomy: 'full', trigger: { source: 'monitor', summary: 'reply', data: { eventIds: [evt2.id] } } },
      }).task;
      const ctx2 = { taskId: t2.id, scopeId: 'ws:blog-ops', lane: 'task' };
      const localAct = await e.handlers.actionReserve({ platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'comment:202', content: 'local' }, ctx2);
      await e.handlers.actionFinish({ actionId: localAct.actionId, status: 'confirmed', externalId: 'local-label' }, ctx2);
      const rcDone = { taskId: t2.id, scopeId: t2.scopeId, status: 'done', summary: 'done', finishedAt: new Date().toISOString() };
      assert.equal(planEventSettlement([evt2], e.store.actions.listByTask(t2.id), t2, rcDone).ops[0].status, 'needs_check');

      // Confirmed with valid externalUrl stays verified even on platformIssues or receipt.status === 'failed'!
      const trustedAct = e.actionGuard.reserve({ platform: 'juejin', account: 'me', actionType: 'reply', targetKey: 'comment:303', content: 'real', taskId: t2.id, scopeId: 'ws:blog-ops' });
      e.actionGuard.finish({ actionId: trustedAct.actionId, status: 'confirmed', externalUrl: 'https://juejin.cn/post/1#303', note: 'verified' }, { taskId: t2.id, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');
      const evt3 = { ...evt2, id: 'evt_303', platform: 'juejin', businessKey: 'juejin:comment:303' };
      const jList = e.store.actions.listByTask(t2.id);
      assert.equal(planEventSettlement([evt3], jList, t2, { ...rcDone, platformIssues: [{ platform: 'juejin', detail: 'timeout' }] }).ops[0].status, 'verified');
      assert.equal(planEventSettlement([evt3], jList, t2, { ...rcDone, status: 'failed' }).ops[0].status, 'verified');
      assert.equal(planEventSettlement([{ ...evt2, requiredOutcome: 'read_only' }], [], t2, rcDone).ops[0].status, 'needs_check');
    } finally {
      await h.close();
    }
  });
});

test('Audit #3: Atomic goal settlement rolls back and recovers on replay without letting worker create a wakeup timer', async () => {
  const wakeAt = new Date(Date.now() + 3_600_000).toISOString();
  const raw = '\n```kith-next\n' + JSON.stringify({ action: 'wait', waitFor: 'time', reason: 'next hour', wakeAtIso: wakeAt }) + '\n```';
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, { onPrompt: async () => ({ text: raw, stopReason: 'end_turn', toolCalls: 0, durationMs: 1 }) });
    try {
      let e = h.env;
      e.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', autonomy: 'full', status: 'active' });
      const db = new DatabaseSync(e.dbPath);
      db.exec("CREATE TRIGGER stop_timer BEFORE UPDATE ON workstream_runs WHEN NEW.applied=1 BEGIN SELECT RAISE(ABORT,'settlement failure'); END;");
      const r = e.runtime.triggerStep('blog-ops', { source: 'user', actor: 'user', summary: 'test time' });
      await until(() => e.store.tasks.getById(r.task.id).status === 'done');
      await new Promise((res) => setTimeout(res, 60));

      const stats = () => {
        const db2 = new DatabaseSync(e.dbPath);
        try {
          return db2.prepare("SELECT wait_for AS w,(SELECT count(*) FROM seen_signals WHERE wake_when IS NOT NULL) AS timers,(SELECT count(*) FROM pending_task_deliveries) AS unacked,(SELECT applied FROM workstream_runs WHERE task_id=?) AS applied FROM workstreams WHERE slug='blog-ops'").get(r.task.id);
        } finally { db2.close(); }
      };
      const pre = stats();
      assert.notEqual(pre.w, 'time');
      assert.equal(pre.applied, 0);
      assert.equal(pre.unacked, 1);
      assert.equal(pre.timers,0,'worker-supplied timer cannot become a coordinator schedule');

      db.exec('DROP TRIGGER stop_timer');
      db.close();
      e = await h.reopen();
      await until(() => {
        const db3 = new DatabaseSync(e.dbPath);
        try {
          const s = db3.prepare("SELECT wait_for AS w,(SELECT count(*) FROM seen_signals WHERE wake_when IS NOT NULL) AS timers,(SELECT count(*) FROM pending_task_deliveries) AS unacked,(SELECT applied FROM workstream_runs WHERE task_id=?) AS applied FROM workstreams WHERE slug='blog-ops'").get(r.task.id);
          return s.timers === 0 && s.unacked === 0 && s.w === 'user' && s.applied === 1;
        } finally { db3.close(); }
      });
    } finally {
      await h.close();
    }
  });
});

test('Audit #4 & #5: Idempotent resumeAll, cancelled event stays frozen, and manual workstream permits only authenticated user trigger', async () => {
  let hit = 0;
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, { onPrompt: async () => { hit++; return { text: 'ok', stopReason: 'end_turn', toolCalls: 0, durationMs: 2 }; } });
    try {
      let e = h.env;
      await invokeRoute(e.chatTaskRoutes, 'POST', '/api/emergency-stop', {});
      const r1 = await invokeRoute(e.chatTaskRoutes, 'POST', '/api/emergency-resume', {});
      const genAfterFirst = r1.payload.control.stopGeneration;
      e.taskLane.deps.locks.acquire('blocker', ['desk:booking']);
      const t = e.tasks.dispatchTask({ kind: 'ops', title: 'unique', resourceKeys: ['desk:booking'], queueProfile: 'fast' }, undefined, { origin: 'user_web' }).task;
      const r2 = await invokeRoute(e.chatTaskRoutes, 'POST', '/api/emergency-resume', {});
      assert.equal(r2.payload.control.stopGeneration, genAfterFirst, 'repeated resumeAll must be idempotent');
      e.taskLane.deps.locks.releaseAll('blocker');
      e.taskLane.kick();
      await until(() => e.store.tasks.getById(t.id).status === 'done');
      assert.equal(hit, 1);

      // Cancelled claimed event stays needs_check across restart (no auto redispatch).
      e.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', autonomy: 'full', status: 'active' });
      const ev = e.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'r_cancel', businessKey: 'csdn:comment:901', targetSlug: 'blog-ops', priority: 1, title: 'Q', summary: 'S', payload: {},
      }).record;
      const trig = e.runtime.triggerStep('blog-ops', { source: 'user', actor: 'user', summary: 'claim', data: { eventIds: [ev.id] } });
      await e.taskLane.cancelTask(trig.task.id);
      assert.equal(e.store.events.listPendingBySlug('blog-ops')[0].status, 'needs_check');
      e = await h.reopen();
      await new Promise((res) => setTimeout(res, 60));
      assert.equal(e.tasks.listTasks(20).filter((x) => x.scopeId === 'ws:blog-ops').length, 1);
      assert.equal(e.store.events.listPendingBySlug('blog-ops')[0].attempts, 1);

      // Manual-mode workstream: blocks unprivileged source=user / system, admits authenticated Web route.
      e.workstreams.createWorkstream({ slug: 'manual-work', title: 'Manual', status: 'active', autonomy: 'manual' });
      assert.equal(e.runtime.triggerStep('manual-work', { source: 'user', summary: 'unprivileged' }).reason, 'manual_mode');
      assert.equal(e.runtime.triggerStep('manual-work', { source: 'continue', actor: 'system', summary: 'auto' }).reason, 'manual_mode');
      const webRoutes = createKnowledgeRoutes({
        memory: e.mem, skills: { listSkills: () => [], readSkill: () => null }, artifacts: e.store.artifacts,
        workstreams: {
          listWorkstreams: () => e.workstreams.listWorkstreams(),
          createWorkstream: (i) => e.workstreams.createWorkstream(i),
          updateWorkstream: (s, p) => e.runtime.updateAndResume(s, p),
          triggerWorkstream: (slug, note, limit) => e.runtime.triggerStep(slug, { source: 'user', actor: 'user', summary: note ?? '', autonomyLimit: limit }),
        },
      });
      await assert.rejects(invokeRoute(webRoutes, 'POST', '/api/workstreams/manual-work/trigger', { note:'program' }),{statusCode:403});
      const webTrig = await invokeRoute(webRoutes, 'POST', '/api/workstreams/manual-work/trigger', { note: 'human click' }, '', 'fixture-owner');
      assert.equal(webTrig.statusCode, 200);
      assert.equal(webTrig.payload.accepted, true);
    } finally {
      await h.close();
    }
  });
});

test('Audit #6: Paused email poll late result has 0 side effects and registered monitor mismatch requires approval even if sandbox=allow', async () => {
  const started = Promise.withResolvers();
  const poll = Promise.withResolvers();
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, {
      email: { listAccounts: () => [{ id: 'u', email: 'u@example.com', label: 'demo', hasPassword: true }], pollInbox: async () => { started.resolve(); return poll.promise; } },
    });
    try {
      const e = h.env;
      e.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', autonomy: 'full', status: 'active' });
      e.store.monitors.upsertPlan({
        id: 'pm', slug: 'blog-ops', name: 'Inbox', platform: 'email', kind: 'builtin_email',
        target: 'builtin:email', eventType: 'email', intervalSec: 60, status: 'active', nextRunAt: new Date(0).toISOString(),
      });
      const flight = e.runtime.tickMonitors(1000);
      await started.promise;
      e.store.monitors.setPlanStatus('pm', 'paused');
      poll.resolve({
        cursor: { mailboxId: 'm', uidValidity: '1', throughUid: 42 }, baseline: false,
        messages: [{ uid: 42, from: 'Alice <a@example.org>', subject: 'Meeting schedule', snippet: 'next', seen: false, date: '2026-12-15T11:00:00.000Z' }],
      });
      await flight;
      assert.equal(e.store.monitors.getPlan('pm').status, 'paused');
      assert.equal(e.store.proactive.getSignalCursor('email-monitor:blog-ops:u:INBOX'), undefined);
      assert.equal(e.tasks.listTasks(20).length, 0);
      assert.equal(e.deliveries.length, 0);

      // Custom monitor script requires a fresh once approval.
      const rel = 'monitors/test-case.mjs';
      const full = path.join(ws, 'tools', rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const script = 'console.log(JSON.stringify({ok:true,changed:false,events:[]}))';
      fs.writeFileSync(full, script);
      e.store.monitors.upsertPlan({
        id: 'p_reg', slug: 'blog-ops', name: 'Test', platform: 'csdn', kind: 'l2_script',
        target: rel, eventType: 'comment.new', intervalSec: 60, allowNetwork: false, nextRunAt: new Date(1000).toISOString(),
      });
      const monTick = e.runtime.tickMonitors(2000);
      await until(() => e.gate.listPending().length === 1);
      await e.taskLane.resolveApproval(e.gate.listPending()[0].id, 'denied', 'dimension mismatch');
      await monTick;
      assert.equal(e.sandboxCalls.length, 0);
    } finally {
      await h.close();
    }
  });
});

test('Audit #7 & #8: Atomic creation handoff, archive block, durable notice dedupe ledger, private_share pause/quiet/uncertain & verified targets', async () => {
  await withTempWs(async (ws) => {
    let tgCalls = 0;
    let qqCalls = 0;
    const h = bootP0Harness(ws, {
      channels: [
        { destination: () => 'qq:app:test', isVerifiedPersonalTarget: () => true, notify: async () => { qqCalls++; if (qqCalls === 1) throw new Error('temporary 429'); } },
        { destination: () => 'tg:unverified', isVerifiedPersonalTarget: () => false, notify: async () => { tgCalls++; return 'uncertain'; } },
      ],
    });
    try {
      let e = h.env;
      e.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', autonomy: 'full', status: 'active' });
      seedDiscSettings(e, { privateShareTarget: 'qq:app:test' });
      const discId = seedReady(e.store, 'atomic-art', 85, false);

      // 1. Atomic creation task binding failure rolls back BOTH task and delivery cleanly!
      const db = new DatabaseSync(e.dbPath);
      db.exec("CREATE TRIGGER binding_failed BEFORE UPDATE OF task_id ON discovery_deliveries WHEN NEW.task_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'test: binding failure'); END;");
      assert.throws(() => e.discovery.handoffToCreation({ discoveryId: discId }), /binding failure/);
      db.exec('DROP TRIGGER binding_failed');
      db.close();
      assert.equal(e.store.discovery.listDeliveries({}).length, 0);
      assert.equal(e.tasks.listTasks(20).length, 0);

      // Clean retry after fault succeeds; no-media completion allows clean retry creating NEW attempt task; awaiting_review blocks archive!
      const h1 = e.discovery.handoffToCreation({ discoveryId: discId, triggeredBy: 'user' });
      await until(() => e.store.discovery.getDelivery(h1.delivery.id).status === 'failed');
      const h2 = e.discovery.handoffToCreation({ discoveryId: discId, triggeredBy: 'user' });
      assert.equal(h2.deduplicated, false);
      assert.notEqual(h2.taskId, h1.taskId);
      await until(() => e.store.tasks.getById(h2.taskId).status === 'done');
      e.store.discovery.updateDelivery(h2.delivery.id, { status: 'accepted', decisionStatus: 'awaiting_review' });
      const dbAge = new DatabaseSync(e.dbPath);
      dbAge.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('2025-01-01T10:00:00Z', h2.taskId);
      dbAge.close();
      assert.equal(e.store.archive.archiveOlderThan(90).archivedTasks, 0);

      // 2. Notice durable dedupe ledger prevents duplicate sends across restart!
      e.proactive.recordDirectNotice('topic', 'notice', 'body', 'urgent', 'stable-key-1');
      await until(() => qqCalls === 1);
      await new Promise((r) => setTimeout(r, 25));
      await e.proactive.delivery.retry(Date.now() + 120_000);
      assert.equal(qqCalls, 2);
      const callsBeforeReopen = qqCalls;
      e = await h.reopen();
      e.proactive.recordDirectNotice('topic', 'notice', 'body', 'urgent', 'stable-key-1');
      await new Promise((res) => setTimeout(res, 40));
      assert.equal(qqCalls, callsBeforeReopen);

      // 3. Unverified tg: target excluded from listShareTargets; pauseShare blocks retry; resuming completes retry & updates delivery status!
      e.store.discovery.upsertResearch({ discoveryId: discId, status: 'dismissed' });
      assert.deepEqual(e.discovery.listShareTargets().map((r) => r.id), ['qq:app:test']);
      const tgNotifier = new ImNotifier(e.settings, e.secrets, 'telegram');
      assert.equal(tgNotifier.isVerifiedPersonalTarget(), false);

      qqCalls = 0;
      const privId = seedReady(e.store, 'priv-retry', 92);
      const batch = await e.discovery.deliverSelectedShares(Date.now());
      assert.equal(batch.shared[0].privateDelivered, undefined);
      assert.equal(qqCalls, 1);

      seedDiscSettings(e, { pauseShare: true, privateShareTarget: 'qq:app:test' });
      await e.proactive.delivery.retry(Date.now() + 120_000);
      assert.equal(qqCalls, 1, 'paused share must block retry');

      seedDiscSettings(e, { pauseShare: false, privateShareTarget: 'qq:app:test' });
      await e.proactive.delivery.retry(Date.now() + 300_000);
      assert.equal(qqCalls, 2);
      const privDel = e.store.discovery.listDeliveries({ discoveryId: privId }).find((d) => d.destinationKind === 'private_im');
      assert.equal(privDel.status, 'accepted');
    } finally {
      await h.close();
    }
  });
});

test('Audit #9, #10, #11, #12: 10+ constraints across compactions, HN gaps/budgets/41st candidate, playable MP4 & expectedSha256, fallback delete & chat failover', async () => {
  let hnIds = [103, 102, 101];
  let block105 = false;
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, {
      fetchImpl: async (u) => {
        if (u.includes('newstories.json')) return Response.json(hnIds);
        const id = Number(u.match(/item\/(\d+)\.json/)[1]);
        if (block105 && id === 105) return new Response('', { status: 503 });
        return Response.json({ id, title: 'demo ' + id, url: 'https://example.org/' + id, time: 1720000000 });
      },
    });
    try {
      const e = h.env;
      e.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', autonomy: 'full', status: 'active' });

      // #9: 10 independent rules across 6 compactions stay alive until revoked.
      const ctx = new ChatContextManager({
        messageRepo: e.store.messages, maintenance: e.store.maintenance,
        slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
      });
      let seq = 0;
      const addMsg = (content) => e.store.messages.append({
        id: 'm' + (++seq), sessionId: 's', scopeId: 'main', role: 'user',
        createdAt: new Date(Date.parse('2026-12-14T18:00:00Z') + seq * 1000).toISOString(), content,
      });
      const earlyRule = '发邮件必须先确认';
      addMsg(earlyRule);
      for (let k = 0; k < 9; k++) addMsg(`专题${k}必须使用中文`);
      for (let j = 0; j < 6; j++) {
        for (let i = 0; i < 16; i++) addMsg(`日常沟通${i}资料摘要`.repeat(20));
        ctx.compactScope('main', true);
      }
      const cState = e.store.messages.getScopeContext('main');
      assert.equal(cState.constraints.length, 10);
      const boot = ctx.buildScopeBootstrapData('main');
      assert.ok((boot.scopeConstraints ?? []).some((c) => c.includes(earlyRule)));

      // #10a: HN all-fail persists gap 105 and next poll recovers 105!
      const cfg = { key: 'hn_news', source: 'hackernews', maxItems: 2, enabled: true, query: 'newstories' };
      await e.discovery.collectSource(cfg);
      hnIds = [104, 103, 102, 101];
      await e.discovery.collectSource(cfg);
      hnIds = [105, 104];
      block105 = true;
      const failRun = await e.discovery.collectSource(cfg);
      assert.equal(failRun.ok, false);
      assert.deepEqual(e.store.discovery.getCursor('hn_news').gaps, ['105']);
      hnIds = [106, 104];
      block105 = false;
      const recRun = await e.discovery.collectSource(cfg);
      assert.equal(recRun.ok, true);
      assert.equal(e.store.discovery.getCursor('hn_news').gaps, undefined);
      assert.ok(e.discovery.listDiscoveries({ limit: 20 }).some((d) => d.title === 'demo 105'));

      // #10b & #10c: Round window matches maxRoundMinutes, screen limit respected, dead-research retry creates new task.
      seedDiscSettings(e, { maxRoundMinutes: 10, maxDeepReadPerRound: 3, maxScreenItemsPerRound: 5 });
      const seenLimits = [];
      const origList = e.store.discovery.listDiscoveries.bind(e.store.discovery);
      e.store.discovery.listDiscoveries = (q) => { const rows = origList(q); if (q?.status === 'candidate') seenLimits.push(q.limit); return rows; };
      const topicA = e.store.discovery.commitSourceBatch({
        sourceKey: 'gh_ai', source: 'github', accountScope: 'public', enabled: true, ok: true,
        checkedAt: '2026-12-15T02:00:00.000Z', nextRunAt: '2026-12-15T03:00:00.000Z', nextCursor: 'c_round',
        items: [{
          source: 'github', accountScope: 'public', rawItemId: 'round-a',
          url: 'https://github.com/demo/round-a', canonicalUrl: 'https://github.com/demo/round-a',
          entityKey: 'github:demo/round-a', title: 'Repo round-a', summary: 'Summary round-a',
        }],
      }).affectedDiscoveryIds[0];
      e.store.discovery.upsertResearch({ discoveryId: topicA, score: 95 });
      const t0 = Date.parse('2026-12-15T03:00:00Z');
      const d1 = e.discovery.dispatchAutoResearchRound(t0);
      assert.equal(seenLimits.at(-1), 5);
      const roundRec = e.store.discovery.listRoundsByDay('2026-12-15')[0];
      assert.equal((Date.parse(roundRec.deadlineAt) - t0) / 60_000, 10);
      await until(() => e.discovery.getDiscovery(topicA).discovery.status === 'candidate');
      const d2 = e.discovery.dispatchAutoResearchRound(t0 + 26 * 3_600_000);
      assert.notEqual(d2.dispatched?.taskId, d1.dispatched?.taskId);

      // #10d: 40 rejected high-score candidates don't block 41st eligible topic.
      for (let i = 0; i < 40; i++) {
        const xId = seedReady(e.store, 'rej_' + i, 99);
        const del = e.store.discovery.reserveDelivery({
          discoveryId: xId, revision: 1, destinationKind: 'workstream_creation', destinationTarget: 'blog-ops', angleKey: 'default',
        });
        e.store.discovery.updateDelivery(del.record.id, { decisionStatus: 'rejected', status: 'failed' });
      }
      const id41 = seedReady(e.store, 'eligible_41', 70);
      assert.equal(isCreationCandidateReady(e.discovery.getDiscovery(id41), 'blog-ops'), true);
      assert.equal(e.discovery.dispatchAutoCreationHandoffs().length, 1);

      // #11: Rejects 24B MP4 stub & unowned path & select without expectedSha256; accepts real playable MP4 + matching sha.
      const createRes = e.discovery.handoffToCreation({ discoveryId: id41, angleKey: 'vid', triggeredBy: 'user' });
      fs.mkdirSync(path.join(ws, 'artifacts', 'shared'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'artifacts', 'shared', 'old.mp4'), HEADER_ONLY_24B_MP4);
      e.discovery.onTaskCompleted(
        { taskId: createRes.taskId, scopeId: 'ws:blog-ops', status: 'done', summary: 'bad path', finishedAt: new Date().toISOString() },
        'artifacts/shared/old.mp4',
      );
      assert.equal(e.store.discovery.getDelivery(createRes.delivery.id).status, 'failed');

      const retryStub = e.discovery.handoffToCreation({ discoveryId: id41, angleKey: 'vid', triggeredBy: 'user' });
      const badRel = e.store.artifacts.offloadArtifactBinary(retryStub.taskId, 'stub.mp4', HEADER_ONLY_24B_MP4);
      e.discovery.onTaskCompleted({ taskId: retryStub.taskId, scopeId: 'ws:blog-ops', status: 'done', summary: 'stub', finishedAt: new Date().toISOString() }, badRel);
      assert.equal(e.store.discovery.getDelivery(retryStub.delivery.id).status, 'failed');

      const retryReal = e.discovery.handoffToCreation({ discoveryId: id41, angleKey: 'vid', triggeredBy: 'user' });
      const realRel = e.store.artifacts.offloadArtifactBinary(retryReal.taskId, 'real.mp4', REAL_MINI_MP4);
      e.discovery.onTaskCompleted({ taskId: retryReal.taskId, scopeId: 'ws:blog-ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() }, realRel);
      const awaiting = e.store.discovery.getDelivery(retryReal.delivery.id);
      assert.equal(awaiting.decisionStatus, 'awaiting_review');
      assert.throws(() => e.discovery.reviewCreationDelivery({ deliveryId: awaiting.id, action: 'select' }), (err) => err.code === 'PREVIEW_MISMATCH');
      assert.equal(e.discovery.reviewCreationDelivery({ deliveryId: awaiting.id, action: 'select', expectedSha256: awaiting.previewSha256 }).delivery.decisionStatus, 'selected');

      // #12: Blocks deleting connection referenced by taskFallbacks or chatFallbacks, AND chat failover uses configured chatFallbacks only.
      const settings = new SettingsStore(ws);
      const secrets = new SecretsStore(ws);
      const profiles = ['a1', 'a2', 'a3'].map((id) => ({ id, loggedIn: true, account: `${id}@t.local` }));
      const oauth = { listProfiles: () => profiles, resolveProfileHome: (p, id) => path.join(ws, p, id) };
      const mcps = { listConfigs: () => [], getServersForLane: () => [] };
      const usedConns = [];
      const factory = (item) => ({
        name: `${item.kind}:${item.name}`,
        testConnection: async () => ({ ok: true, engine: item.kind, detail: 'ok', latencyMs: 1, httpMcp: true, models: ['m1'] }),
        async createSession() {
          usedConns.push(item.id);
          if (item.name === 'PrimaryChat') throw new Error('429 Rate Limit');
          return { sessionId: 's_' + item.id, async prompt() { return { text: 'ok', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 }; }, async cancel() {}, async close() {} };
        },
        async dispose() {},
      });
      const svc = new ModelService({ settings, keys: secrets.modelKeys, factory, oauth, mcps, tasks: e.store.tasks, workstreams: e.store.workstreams, onChange() {} });
      const rev = () => settings.get().models.revision;
      const p1 = await svc.probe({ revision: rev(), kind: 'acp', preset: 'agy', profileId: 'a1', name: 'PrimaryChat', model: '', maxTasks: 1 });
      const c1 = svc.save({ token: p1.token }).id;
      const p2 = await svc.probe({ revision: rev(), kind: 'acp', preset: 'agy', profileId: 'a2', name: 'TaskBak', model: '', maxTasks: 1 });
      const c2 = svc.save({ token: p2.token }).id;
      const p3 = await svc.probe({ revision: rev(), kind: 'acp', preset: 'agy', profileId: 'a3', name: 'ChatBak', model: '', maxTasks: 1 });
      const c3 = svc.save({ token: p3.token }).id;
      svc.assign({
        revision: rev(),
        defaults: { chat: { connectionId: c1, model: 'm1' }, task: { connectionId: c1, model: 'm1' }, taskFallbacks: [{ connectionId: c2, model: 'm1' }], chatFallbacks: [{ connectionId: c3, model: 'm1' }] },
        workstreams: {},
      });
      assert.throws(() => svc.remove({ revision: rev(), id: c2 }), /改派/);
      assert.throws(() => svc.remove({ revision: rev(), id: c3 }), /改派/);
      const chatRouter = new ModelRouter('chat', settings, factory, mcps, {
        resolveChatPin: (s) => svc.pinChat(s),
        onChatLimit: (pin, r, s) => svc.reportConnectionLimit(pin.connectionId, r, s, false, 'chat'),
      });
      const sess = await chatRouter.createSession({ lane: 'chat', scopeId: 'main', cwd: ws, mcpServers: [], onPermission: async () => ({ outcome: 'cancelled', reason: 'no' }) });
      assert.deepEqual(usedConns, [c1, c3]);
      await sess.close();
    } finally {
      await h.close();
    }
  });
});

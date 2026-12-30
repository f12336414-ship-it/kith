import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { ModelCooldownTracker } from '../dist/runtime/model-failover.js';
import { ModelService } from '../dist/runtime/model-service.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskCompletionCoordinator } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { prepareTask } from '../dist/runtime/workstreams/workstream-context.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-rec-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeHarness(ws, opts = {}) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, opts.pinModel);
  const notices = [];
  let rtRef = null;
  const proactive = new ProactiveEngine(
    store.proactive, mem, { notify: async (t, b, u) => notices.push({ t, b, u }) }, bus, undefined,
    (w) => rtRef?.onWakeup(w) ?? false
  );
  const skills = new SkillLoader(ws, parseFrontmatter);
  const activity = new WorkstreamActivityTracker({
    eventBus: bus, artifacts: store.artifacts, findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  activity.start();
  const workstreams = new WorkstreamService({
    memory: mem, artifacts: store.artifacts, tasks, proactive, skills,
    workstreamRepo: store.workstreams, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
    activity, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions, verifications: store.verifications,
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events, proactive,
    schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
    eventBus: bus,
    retryBaseMs: opts.retryBaseMs ?? 15,
    halfOpenDelayMs: opts.halfOpenDelayMs ?? 60_000,
    failoverModel: opts.failoverModel,
  });
  rtRef = runtime;
  runtime.start();
  const coordinator = new TaskCompletionCoordinator({
    eventBus: bus, outbox: store.tasks, readArtifact: (f) => store.maintenance.readArtifact(f),
    deliverWorkerReceipt: (task, receipt, raw) => runtime.onTaskCompleted(task, receipt, raw),
    sendSystemFollowup: async () => ({ reply: 'ok' }),
    deliverFallback: () => {},
  });
  coordinator.start();
  const lifecycle = new TaskLifecycleService(store.tasks);
  return {
    bus, store, lifecycle, mem, tasks, notices, proactive, activity, workstreams, runtime, coordinator,
    close() {
      coordinator.dispose();
      runtime.dispose();
      activity.dispose();
      workstreams.dispose();
      proactive.dispose();
      store.close();
    },
  };
}

test('P0: uncertain external action triggers read-only reconciliation (never blind repost); escalates cleanly if retry fails', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws, { retryBaseMs: 15 });
    try {
      h.workstreams.createWorkstream({ slug: 'x-ops', title: 'X Ops', autonomy: 'full', platforms: ['X'] });
      const { task: t1 } = h.runtime.triggerStep('x-ops', { source: 'user', summary: 'Post Ep04' });
      const c1 = h.lifecycle.claim(t1);
      h.lifecycle.markSideEffect(t1.id, c1.attempt.id);
      h.store.actions.reserve({
        id: 'act_unc_1', platform: 'X', account: '@test', actionType: 'post', contentHash: 'h1',
        taskId: t1.id, scopeId: 'ws:x-ops',
      });
      // Finish fails while action is still reserved/uncertain.
      const receipt1 = { taskId: t1.id, scopeId: 'ws:x-ops', status: 'failed', summary: 'ETIMEDOUT', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(t1.id, c1.attempt.id, receipt1);
      h.bus.emit('task.completed', { receipt: receipt1 });

      // Read-only reconcile scheduled at +5s in production; verify pending action in schedule and test trigger directly via due time wait or prepareTask.
      const queued = h.store.schedule.pendingActions();
      assert.equal(queued.length, 1);
      const opts = JSON.parse(queued[0].payloadJson);
      assert.equal(opts.recoveryMode, 'reconcile_readonly');
      assert.equal(opts.autonomyLimit, 'manual');

      // Re-run via immediate trigger mimicking schedule drain and verify prepareTask keeps it non-side-effecting!
      h.store.schedule.finishAction('x-ops', queued[0].key);
      const { task: t2 } = h.runtime.triggerStep('x-ops', opts);
      assert.equal(t2.sideEffect, false);
      const prepared = prepareTask(t2, { workstreams: h.workstreams, memory: h.mem });
      assert.notEqual(prepared, 'cancel');
      assert.notEqual(prepared, 'defer');
      assert.equal(prepared.sideEffect, false);

      // If the read-only reconcile itself fails, it opens circuit_open instead of looping.
      const c2 = h.lifecycle.claim(t2);
      const receipt2 = { taskId: t2.id, scopeId: 'ws:x-ops', status: 'failed', summary: 'still uncertain', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(t2.id, c2.attempt.id, receipt2);
      h.bus.emit('task.completed', { receipt: receipt2 });
      assert.equal(h.workstreams.getWorkstream('x-ops').phase, 'circuit_open');
    } finally { h.close(); }
  });
});

test('P0: partial platform failure retries ONLY failed platform, budget exhaustion splits once, and time blocker without a coordinator timer requires review', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws, { retryBaseMs: 15 });
    try {
      h.workstreams.createWorkstream({ slug: 'blog', title: 'Blog', autonomy: 'full', platforms: ['CSDN', '博客园', '稀土掘金'] });
      const { task: t1 } = h.runtime.triggerStep('blog', { source: 'user', summary: 'Publish EP04' });
      const c1 = h.lifecycle.claim(t1);
      const receipt1 = {
        taskId: t1.id, scopeId: 'ws:blog', status: 'done', summary: '博客园超时',
        platformIssues: [{ platform: '博客园', status: 'failed', detail: 'HTTP 502 Bad Gateway' }],
        finishedAt: new Date().toISOString(),
      };
      const partial = 'partial\n```kith-result\n{"status":"incomplete","summary":"One assigned platform remains"}\n```';
      receipt1.reportedOutcome={status:'incomplete',summary:'One assigned platform remains'};
      h.lifecycle.complete(t1.id, c1.attempt.id, receipt1, partial);
      h.bus.emit('task.completed', { receipt: receipt1, rawOutput: partial });

      await delay(50);
      const runs = h.workstreams.getWorkstream('blog').recentRuns;
      assert.equal(runs.length, 2);
      const t2 = runs[0];
      assert.equal(JSON.parse(t2.payloadJson).recoveryMode, 'platform_subset');
      const prep2 = prepareTask(t2, { workstreams: h.workstreams, memory: h.mem });
      assert.deepEqual(JSON.parse(prep2.payloadJson).platforms, ['博客园']);

      // Worker cannot register a new schedule by reporting a time blocker.
      const c2 = h.lifecycle.claim(t2);
      const rawWait = '已收尾\n```kith-result\n{"status":"blocked","blocker":"time","summary":"稍后复检阅读量"}\n```';
      const receipt2 = { taskId: t2.id, scopeId: 'ws:blog', status: 'done', summary: 'done', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(t2.id, c2.attempt.id, receipt2, rawWait);
      h.bus.emit('task.completed', { receipt: receipt2, rawOutput: rawWait });
      assert.equal(h.workstreams.getWorkstream('blog').nextWakeup,null);
      assert.equal(h.workstreams.getWorkstream('blog').waitFor,'user');

      // Budget exhaustion on a new workstream triggers 1 budget_split continuation.
      h.workstreams.createWorkstream({ slug: 'bsplit', title: 'BSplit', autonomy: 'full' });
      const { task: b1 } = h.runtime.triggerStep('bsplit', { source: 'user', summary: 'Long task' });
      const cb1 = h.lifecycle.claim(b1);
      const rBudget = { taskId: b1.id, scopeId: 'ws:bsplit', status: 'failed', summary: 'Task tool budget exhausted.', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(b1.id, cb1.attempt.id, rBudget);
      h.bus.emit('task.completed', { receipt: rBudget });
      const pending = h.store.schedule.pendingActions();
      assert.equal(pending.length, 1);
      assert.equal(JSON.parse(pending[0].payloadJson).recoveryMode, 'budget_split');
    } finally { h.close(); }
  });
});

test('P1: ModelService cools down rate-limited connection and fails over to compatible backup ACP connection', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-failover-'));
  const settings = new SettingsStore(ws);
  const secrets = new SecretsStore(ws);
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  t.after(() => { store.close(); fs.rmSync(ws, { recursive: true, force: true }); });

  const profiles = ['acc1', 'acc2'].map((id) => ({ id, loggedIn: true, account: `${id}@test.local` }));
  const oauth = { listProfiles: () => profiles, resolveProfileHome: (p, id) => path.join(ws, p, id) };
  const browserMcp = { enabled: true, allowedLanes: ['task'], tags: ['browser'], name: 'web', transport: 'stdio', command: 'browser' };
  const mcps = { listConfigs: () => [browserMcp], getServersForLane: () => [browserMcp] };
  const factory = (item) => ({
    name: `${item.kind}:${item.name}`,
    testConnection: async () => ({ ok: true, engine: item.kind, detail: 'ok', latencyMs: 5, httpMcp: true, models: ['m1'] }),
    async createSession() { return { sessionId: 's1', async close() {} }; },
    async dispose() {},
  });

  const svc = new ModelService({
    settings, keys: secrets.modelKeys, factory, oauth, mcps, tasks: store.tasks, onChange() {},
    workstreams: { list: () => [{ slug: 'x-ops', title: 'X', platforms: ['X'] }], getBySlug: () => ({ slug: 'x-ops', title: 'X', platforms: ['X'] }) },
  });
  const rev = () => settings.get().models.revision;
  const addAcp = async (profileId) => {
    const p = await svc.probe({ revision: rev(), kind: 'acp', preset: 'agy', profileId, name: profileId, model: '', maxTasks: 1 });
    return svc.save({ token: p.token }).id;
  };
  const c1 = await addAcp('acc1');
  const c2 = await addAcp('acc2');
  const apiProbe = await svc.probe({ revision: rev(), kind: 'api', provider: 'openai', name: 'api-only', key: 'k-secret', model: 'gpt-4o', maxTasks: 1 });
  const cApi = svc.save({ token: apiProbe.token }).id;
  svc.assign({
    revision: rev(),
    defaults: { chat: { connectionId: cApi, model: 'gpt-4o' }, task: { connectionId: c1, model: 'm1' }, taskFallbacks: [{ connectionId: c2, model: 'm1' }, { connectionId: cApi, model: 'gpt-4o' }] },
    workstreams: {},
  });

  // Failover requiring browser MUST select explicit ACP backup c2, NEVER api-only cApi.
  const backup = svc.reportConnectionLimit(c1, '429 Rate Limit Exceeded', 'ws:x-ops', true);
  assert.deepEqual(backup, { connectionId: c2, model: 'm1' });
  assert.match(svc.list().connections.find((c) => c.id === c1).status, /冷却中/);

  // Subsequent new tasks without explicit override automatically skip cooling-down c1!
  const nextPin = svc.pinTask('ws:x-ops', { mcpTags: ['browser'] });
  assert.equal(nextPin.connectionId, c2);

  // Clearing cooldown restores c1.
  svc.clearCooldown(c1);
  assert.equal(svc.pinTask('ws:x-ops', { mcpTags: ['browser'] }).connectionId, c1);

  const tracker = new ModelCooldownTracker();
  tracker.markUnhealthy('x', '429', 1000, 100);
  assert.equal(tracker.isCoolingDown('x', 500), true);
  assert.equal(tracker.isCoolingDown('x', 1100), false);
});

test('P2: circuit_open from transient errors auto-schedules half-open probe after cooldown and recovers cleanly', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws, { retryBaseMs: 10, halfOpenDelayMs: 250 });
    try {
      h.workstreams.createWorkstream({ slug: 'net-ws', title: 'Net WS', autonomy: 'full' });
      const { task: t1 } = h.runtime.triggerStep('net-ws', { source: 'user', summary: 'Step 1' });
      for (let i = 0; i < 3; i++) {
        const cur = h.workstreams.getWorkstream('net-ws').recentRuns[0];
        const curClaim = h.lifecycle.claim(cur);
        const rec = { taskId: cur.id, scopeId: 'ws:net-ws', status: 'failed', summary: 'HTTP 503 Service Unavailable', finishedAt: new Date().toISOString() };
        h.lifecycle.complete(cur.id, curClaim.attempt.id, rec);
        h.bus.emit('task.completed', { receipt: rec });
        if (i < 2) {
          for (let w = 0; w < 50 && h.workstreams.getWorkstream('net-ws').recentRuns.length < i + 2; w++) {
            await delay(10);
          }
        }
      }

      assert.equal(h.workstreams.getWorkstream('net-ws').phase, 'circuit_open');
      // Wait for half-open timer (+250ms) to fire automatically!
      for (let w = 0; w < 100 && h.workstreams.getWorkstream('net-ws').recentRuns.length < 4; w++) {
        await delay(10);
      }
      const afterHalfOpen = h.workstreams.getWorkstream('net-ws');
      assert.equal(afterHalfOpen.recentRuns.length, 4);
      const probeTask = afterHalfOpen.recentRuns[0];
      assert.equal(JSON.parse(probeTask.payloadJson).trigger.source, 'half_open');

      // When the half-open probe succeeds, circuit stays clear and workstream returns healthy.
      const pClaim = h.lifecycle.claim(probeTask);
      const okRec = { taskId: probeTask.id, scopeId: 'ws:net-ws', status: 'done', summary: 'Recovered!', finishedAt: new Date().toISOString() };
      const okRaw = 'ok\n```kith-result\n{"status":"completed","summary":"All clear"}\n```';
      h.lifecycle.complete(probeTask.id, pClaim.attempt.id, okRec, okRaw);
      h.bus.emit('task.completed', { receipt: okRec, rawOutput: okRaw });
      assert.equal(h.workstreams.getWorkstream('net-ws').status, 'active');
      assert.equal(h.store.schedule.getCircuit('net-ws'), null);
    } finally { h.close(); }
  });
});

test('Startup auto-recovery resumes clean interrupted runs, reconciles uncertain actions read-only, preserves interrupted approvals, and unblocks manual triggers', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws, { retryBaseMs: 15 });
    try {
      // 1a) Interrupted workstream with effectStarted=1 and no uncertain actions -> downgrades to reconcile_readonly
      h.workstreams.createWorkstream({ slug: 'social-ops', title: 'Social Ops', autonomy: 'full', platforms: ['X'] });
      const { task: tSoc } = h.runtime.triggerStep('social-ops', { source: 'user', summary: 'Ep04 US morning peak' });
      const cSoc = h.lifecycle.claim(tSoc);
      h.lifecycle.markSideEffect(tSoc.id, cSoc.attempt.id);
      h.lifecycle.updateCheckpoint(tSoc.id, JSON.stringify({ stage: 'tool', detail: 'File artifacts/x/ep03-harness-diagram.png (completed)' }), cSoc.attempt.id);

      // 1b) Clean pre-effect interrupted active workstream (effectStarted=0, no uncertain actions) -> auto-resumes full on continue
      h.workstreams.createWorkstream({ slug: 'clean-ops', title: 'Clean Ops', autonomy: 'full', platforms: ['X'] });
      const { task: tClean } = h.runtime.triggerStep('clean-ops', { source: 'user', summary: 'Ep05 pre-effect' });
      h.lifecycle.claim(tClean);

      // 2) Interrupted active workstream WITH uncertain external action -> read-only reconcile citing action ID
      h.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog Ops', autonomy: 'full', platforms: ['CSDN', '博客园'] });
      const { task: tBlog } = h.runtime.triggerStep('blog-ops', { source: 'user', summary: 'Publish blog Ep03' });
      const cBlog = h.lifecycle.claim(tBlog);
      h.lifecycle.markSideEffect(tBlog.id, cBlog.attempt.id);
      h.store.actions.reserve({
        id: 'act_82f24943', platform: 'csdn', account: 'default', actionType: 'publish', contentHash: 'h_csdn',
        taskId: tBlog.id, scopeId: 'ws:blog-ops',
      });

      // 3) Interrupted human approval MUST remain needs_human_check on startup, but manual user click still clears & unblocks
      h.workstreams.createWorkstream({ slug: 'approval-ops', title: 'Approval Ops', autonomy: 'full' });
      const { task: tAppr } = h.runtime.triggerStep('approval-ops', { source: 'user', summary: 'Sensitive write' });
      const cAppr = h.lifecycle.claim(tAppr);
      h.lifecycle.markSideEffect(tAppr.id, cAppr.attempt.id);
      h.lifecycle.requestApproval(tAppr.id, cAppr.attempt.id);

      // 4) Non-crash human-check reasons (model_review, receipt_unavailable, legacy/unknown undefined) MUST fail closed
      h.workstreams.createWorkstream({ slug: 'model-ops', title: 'Model Ops', autonomy: 'full' });
      const { task: tModel } = h.runtime.triggerStep('model-ops', { source: 'user', summary: 'Model check' });
      h.lifecycle.pauseForReview(tModel.id, 'model_review');

      h.workstreams.createWorkstream({ slug: 'receipt-ops', title: 'Receipt Ops', autonomy: 'full' });
      const { task: tReceipt } = h.runtime.triggerStep('receipt-ops', { source: 'user', summary: 'Receipt write' });
      const cReceipt = h.lifecycle.claim(tReceipt);
      h.lifecycle.pauseForReview(tReceipt.id, 'receipt_unavailable', { attemptId: cReceipt.attempt.id, recovery: true });

      h.workstreams.createWorkstream({ slug: 'legacy-ops', title: 'Legacy Ops', autonomy: 'full' });
      const { task: tLegacy } = h.runtime.triggerStep('legacy-ops', { source: 'user', summary: 'Legacy row' });
      const cLegacy = h.lifecycle.claim(tLegacy);
      h.lifecycle.pauseForReview(tLegacy.id, 'crash_interrupted', { attemptId: cLegacy.attempt.id, recovery: true });
      const legacyDb = new DatabaseSync(path.join(ws, 'kith.db'));
      try { legacyDb.prepare('UPDATE tasks SET human_check_reason = NULL WHERE id = ?').run(tLegacy.id); } finally { legacyDb.close(); }

      // Simulate process restart reconciliation (without any manual receipt_json override)
      h.tasks.reconcileOnStartup();
      const guard = new ExternalActionGuard({ repo: h.store.actions, eventBus: h.bus });
      guard.reconcileOnStartup();

      assert.equal(h.store.tasks.getById(tSoc.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(tSoc.id).humanCheckReason, 'crash_interrupted');
      assert.equal(h.store.tasks.getById(tBlog.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(tBlog.id).humanCheckReason, 'crash_interrupted');
      assert.equal(h.store.tasks.getById(tAppr.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(tAppr.id).humanCheckReason, 'approval_interrupted');

      const recovered = h.runtime.recoverInterruptedOnStartup();
      assert.deepEqual(recovered.sort(), ['blog-ops', 'clean-ops', 'social-ops']);

      // social-ops (effectStarted=1, uncertain=0) keeps original needs_human_check until reconcile_readonly completes done
      assert.equal(h.store.tasks.getById(tSoc.id).status, 'needs_human_check');
      const nextSoc = h.workstreams.getWorkstream('social-ops').recentRuns[0];
      assert.equal(nextSoc.status, 'queued');
      assert.equal(nextSoc.sideEffect, false);
      assert.equal(nextSoc.capabilityCeiling?.readOnly, true);
      assert.equal(nextSoc.capabilityCeiling?.denyPlatformWrites, true);
      const socPayload = JSON.parse(nextSoc.payloadJson);
      assert.equal(socPayload.trigger.source, 'continue');
      assert.equal(socPayload.recoveryMode, 'reconcile_readonly');
      assert.equal(socPayload.supersedesTaskId, tSoc.id);
      assert.match(socPayload.trigger.summary, /ep03-harness-diagram\.png/);

      // clean-ops (effectStarted=0, uncertain=0) auto-resumed full continue run, keeping original needs_human_check until done
      assert.equal(h.store.tasks.getById(tClean.id).status, 'needs_human_check');
      const nextClean = h.workstreams.getWorkstream('clean-ops').recentRuns[0];
      assert.equal(nextClean.status, 'queued');
      assert.equal(nextClean.sideEffect, true);
      const cleanPayload = JSON.parse(nextClean.payloadJson);
      assert.equal(cleanPayload.trigger.source, 'continue');
      assert.equal(cleanPayload.recoveryMode, 'transient');
      assert.equal(cleanPayload.supersedesTaskId, tClean.id);
      assert.equal(cleanPayload.autonomy, 'full');

      // blog-ops recovered to reconcile_readonly with uncertain action ID cited, keeping original needs_human_check until done
      assert.equal(h.store.tasks.getById(tBlog.id).status, 'needs_human_check');
      const nextBlog = h.workstreams.getWorkstream('blog-ops').recentRuns[0];
      assert.equal(nextBlog.status, 'queued');
      assert.equal(nextBlog.sideEffect, false);
      const blogPayload = JSON.parse(nextBlog.payloadJson);
      assert.equal(blogPayload.recoveryMode, 'reconcile_readonly');
      assert.equal(blogPayload.supersedesTaskId, tBlog.id);
      assert.match(blogPayload.trigger.summary, /act_82f24943/);

      // Non-crash human_check reasons remain needs_human_check
      assert.equal(h.store.tasks.getById(tModel.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(tReceipt.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(tLegacy.id).status, 'needs_human_check');

      // approval-ops kept needs_human_check until user manually clicks re-trigger
      assert.equal(h.store.tasks.getById(tAppr.id).status, 'needs_human_check');
      const autoBlocked = h.runtime.triggerStep('approval-ops', { source: 'monitor', summary: 'auto' });
      assert.equal(autoBlocked.accepted, false);
      assert.equal(autoBlocked.reason, 'already_running');
      const userClick = h.runtime.triggerStep('approval-ops', { source: 'user', actor: 'user', summary: 'Retry manually' });
      assert.equal(userClick.accepted, true);
      assert.equal(JSON.parse(userClick.task.payloadJson).supersedesTaskId, tAppr.id);
      assert.equal(h.store.tasks.getById(tAppr.id).status, 'needs_human_check');
      const ucClaim = h.lifecycle.claim(userClick.task);
      const doneAt = new Date().toISOString();
      const apprDone = { taskId: userClick.task.id, scopeId: 'ws:approval-ops', status: 'done', summary: 'ok', finishedAt: doneAt };
      h.lifecycle.complete(userClick.task.id, ucClaim.attempt.id, apprDone);
      h.runtime.onTaskCompleted(userClick.task, apprDone);
      await Promise.resolve();
      // tAppr had markSideEffect=true: unverified done keeps it needs_human_check until explicit confirmation
      assert.equal(h.store.tasks.getById(tAppr.id).status, 'needs_human_check');
      h.runtime.confirmVerification('approval-ops', { taskId: tAppr.id, outcome: 'confirmed', note: 'verified live' });
      assert.equal(h.store.tasks.getById(tAppr.id).status, 'cancelled');
      assert.equal(h.store.tasks.getById(tAppr.id).humanCheckReason, undefined);
    } finally { h.close(); }
  });
});

test('Clean recovery tasks clear circuit_open live and on startup without altering workflow status', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: 稀土掘金\nwakeAt: 2026-12-13T10:55:00+08:00\nwaitFor: circuit_open\nwaitReason: 旧失败\n---\n# Blog');
      h.workstreams.syncAllFromMemory();
      const failed = h.tasks.dispatchTask({ kind: 'workstream-step', title: 'Step', project: 'blog-ops', sideEffect: true, payload: { project: 'blog-ops', autonomy: 'full' } }).task;
      const fClaim = h.lifecycle.claim(failed);
      h.lifecycle.complete(failed.id, fClaim.attempt.id, { taskId: failed.id, scopeId: 'ws:blog-ops', status: 'failed', summary: 'old fail', finishedAt: new Date().toISOString() });
      h.store.schedule.openCircuit('blog-ops', failed.id, 'failed');
      h.workstreams.updateWorkstream('blog-ops', { waitFor: 'circuit_open', waitReason: '旧失败' });

      // 1. Non-scheduler recovery task in ws:blog-ops succeeds -> clears circuit_open and stale wakeAt without applying kith-next done
      const fixTask = h.tasks.dispatchTask({ kind: 'memory-sync', title: 'Fix sync', project: 'blog-ops', sideEffect: false, payload: {} }).task;
      const fixClaim = h.lifecycle.claim(fixTask);
      const fixDoneAt = new Date().toISOString();
      h.lifecycle.complete(fixTask.id, fixClaim.attempt.id, { taskId: fixTask.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'fixed', finishedAt: fixDoneAt });
      h.bus.emit('task.completed', {
        receipt: { taskId: fixTask.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'fixed', finishedAt: fixDoneAt },
        rawOutput: '```kith-result\n{"status":"completed","summary":"should not close"}\n```',
      });
      await Promise.resolve();
      assert.equal(h.store.schedule.getCircuit('blog-ops'), null);
      let curWs = h.workstreams.getWorkstream('blog-ops');
      assert.equal(curWs.waitFor, undefined);
      assert.equal(curWs.phase, 'ready');
      assert.equal(curWs.status, 'active');
      assert.doesNotMatch(h.mem.readProject('blog-ops') || '', /^wakeAt:/m);
      assert.equal(h.workstreams.getWorkstreamDetail('blog-ops').workstream.diagnosis, null);

      // 2. Startup recovery clears stale circuit_open when latest run is already clean done
      h.store.schedule.openCircuit('blog-ops', failed.id, 'failed');
      h.workstreams.updateWorkstream('blog-ops', { waitFor: 'circuit_open', waitReason: '残留熔断' });
      const recovered = h.runtime.recoverInterruptedOnStartup();
      assert.deepEqual(recovered, ['blog-ops']);
      assert.equal(h.store.schedule.getCircuit('blog-ops'), null);
      curWs = h.workstreams.getWorkstream('blog-ops');
      assert.equal(curWs.waitFor, undefined);
      assert.equal(curWs.phase, 'ready');
      assert.doesNotMatch(h.mem.readProject('blog-ops') || '', /waitFor:\s*circuit_open/);

      // 3. Startup recovery also cleans leftover expired wakeAt frontmatter when waitFor is empty and latest run is done
      h.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: 稀土掘金\nwakeAt: 2026-12-13T10:55:00+08:00\n---\n# Blog');
      h.workstreams.syncAllFromMemory();
      assert.equal(h.workstreams.getWorkstreamDetail('blog-ops').workstream.diagnosis?.code, 'missing_timer');
      const cleaned = h.runtime.recoverInterruptedOnStartup();
      assert.equal(cleaned.includes('blog-ops'), true);
      assert.doesNotMatch(h.mem.readProject('blog-ops') || '', /^wakeAt:/m);
      assert.equal(h.workstreams.getWorkstream('blog-ops').phase, 'ready');
      assert.equal(h.workstreams.getWorkstreamDetail('blog-ops').workstream.diagnosis, null);
    } finally { h.close(); }
  });
});

test('Startup recovery resumes interrupted readOnly reconcile task under circuit_open, clears circuit after action settlement, and supersedes obsolete count events', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      const guard = new ExternalActionGuard({ repo: h.store.actions, eventBus: h.bus });
      h.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: CSDN, 博客园\nwaitFor: circuit_open\nwaitReason: 未决外发待核实\n---\n# Blog');
      h.workstreams.syncAllFromMemory();

      // Seed obsolete lower-count needs_check rows alongside newer verified rows and active queued row
      h.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cnblogs:23946497:12', businessKey: 'cnblogs:post:23946497:count:12',
        targetSlug: 'blog-ops', priority: 1, title: 'c12', summary: 's12', payload: {},
      });
      const oldEv = h.store.events.listPendingBySlug('blog-ops').find((e) => e.businessKey?.endsWith(':12'));
      h.store.events.markDispatched([oldEv.id], 't_old_12');
      h.store.events.resolveByIds([oldEv.id], 'needs_check', 'stale');

      h.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cnblogs:23946497:15', businessKey: 'cnblogs:post:23946497:count:15',
        targetSlug: 'blog-ops', priority: 1, title: 'c15', summary: 's15', payload: {},
      });
      const verEv = h.store.events.listPendingBySlug('blog-ops').find((e) => e.businessKey?.endsWith(':15'));
      h.store.events.markDispatched([verEv.id], 't_ver_15');
      h.store.events.resolveByIds([verEv.id], 'verified');

      const nonCountNeedsCheck = h.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'csdn:noncount:1', businessKey: 'csdn:comment:c99',
        targetSlug: 'blog-ops', priority: 1, title: 'nc', summary: 'snc', payload: {},
      }).record;
      h.store.events.markDispatched([nonCountNeedsCheck.id], 't_nc');
      h.store.events.resolveByIds([nonCountNeedsCheck.id], 'needs_check', 'still pending');

      const queuedEv = h.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cnblogs:23946497:16', businessKey: 'cnblogs:post:23946497:count:16',
        targetSlug: 'blog-ops', priority: 1, title: 'c16', summary: 's16', payload: {},
      }).record;

      // Seed uncertain action + circuit_open + crash_interrupted workstream-reconcile task
      const origTask = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'CSDN publish', project: 'blog-ops', sideEffect: true, payload: { project: 'blog-ops', autonomy: 'full' },
      }).task;
      h.lifecycle.claim(origTask);
      const res = guard.reserve({
        taskId: origTask.id, scopeId: 'ws:blog-ops', platform: 'csdn', account: 'm0_59392335',
        actionType: 'publish', title: 'Ep06', content: 'body',
      });
      h.lifecycle.cancel(origTask.id, { receipt: { taskId: origTask.id, scopeId: 'ws:blog-ops', status: 'cancelled', summary: 'restarted', finishedAt: new Date().toISOString() } });
      guard.reconcileOnStartup();
      h.store.schedule.openCircuit('blog-ops', origTask.id, 'effect_started');

      const interruptedReconcile = h.tasks.dispatchTask({
        kind: 'workstream-reconcile', title: 'CSDN 只读核验新文章 172508267', project: 'blog-ops', sideEffect: true,
        payload: { project: 'blog-ops', readOnly: true, autonomy: 'full', actionId: res.actionId, candidateArticleUrl: 'https://blog.csdn.net/m0_59392335/article/details/172508267' },
      }).task;
      const irClaim = h.lifecycle.claim(interruptedReconcile);
      h.lifecycle.pauseForReview(interruptedReconcile.id, 'crash_interrupted', { attemptId: irClaim.attempt.id, recovery: true });

      // Startup recovery supersedes count:12, keeps non-count needs_check, and resumes reconcile_readonly WITHOUT prematurely dropping circuit_open
      const recovered = h.runtime.recoverInterruptedOnStartup();
      assert.equal(recovered.includes('blog-ops'), true);
      assert.equal(h.store.events.listBySlug('blog-ops').find((e) => e.id === oldEv.id).status, 'verified');
      assert.equal(h.store.events.listBySlug('blog-ops').find((e) => e.id === nonCountNeedsCheck.id).status, 'needs_check');
      assert.equal(h.store.tasks.getById(interruptedReconcile.id).status, 'needs_human_check');
      assert.notEqual(h.store.schedule.getCircuit('blog-ops'), null, 'circuit_open must remain armed until reconcile finishes');

      const resumedTask = h.store.tasks.listActive().find((t) => t.kind === 'workstream-step' && t.id !== origTask.id);
      assert.ok(resumedTask, 'Read-only reconcile step was re-dispatched despite circuit_open');
      const prepared = prepareTask(resumedTask, { workstreams: h.workstreams, memory: h.mem });
      assert.notEqual(prepared, 'defer');
      assert.notEqual(prepared, 'cancel');
      assert.equal(prepared.sideEffect, false);
      const resumedPayload = JSON.parse(resumedTask.payloadJson);
      assert.equal(resumedPayload.recoveryMode, 'reconcile_readonly');
      assert.match(resumedPayload.trigger.summary, /172508267/);

      // Completing reconcile_readonly after trusted readonly settlement clears circuit_open AND flushes queued count:16 event
      guard.finish({
        actionId: res.actionId, status: 'confirmed', externalId: '172508267',
        externalUrl: 'https://blog.csdn.net/m0_59392335/article/details/172508267', note: 'confirmed live',
      }, { taskId: resumedTask.id, scopeId: 'ws:blog-ops' }, 'uncertain', 'verified_readonly');
      const resClaim = h.lifecycle.claim(resumedTask);
      const doneAt = new Date().toISOString();
      const doneReceipt = { taskId: resumedTask.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'confirmed', finishedAt: doneAt };
      h.lifecycle.complete(resumedTask.id, resClaim.attempt.id, doneReceipt);
      h.runtime.onTaskCompleted(resumedTask, doneReceipt, '```kith-result\n{"status":"incomplete","summary":"继续评论处理"}\n```');
      await delay(30);

      assert.equal(h.store.schedule.getCircuit('blog-ops'), null);
      assert.notEqual(h.workstreams.getWorkstream('blog-ops').waitFor, 'circuit_open');
      assert.equal(h.store.events.listPendingBySlug('blog-ops').some((e) => e.id === queuedEv.id && e.status === 'dispatched'), true, 'Queued event flushed once circuit cleared');
    } finally { h.close(); }
  });
});

test('Autonomy full upgrade, non-step user task completion, and startup reconciliation clear stale wait_for=user and superseded needs_human_check', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      const wakeAt = new Date(Date.now() + 3600_000).toISOString();
      h.workstreams.createWorkstream({ slug: 'douyin-ops', title: 'Douyin', autonomy: 'draft', platforms: ['抖音'], wakeAt });
      h.workstreams.updateWorkstream('douyin-ops', { waitFor: 'user', waitReason: 'draft 确认' });
      assert.equal(h.workstreams.getWorkstream('douyin-ops').waitFor, 'user');

      // 1. Upgrading autonomy draft -> full transitions waitFor='user' to 'time' (since wakeup exists), while preserving login:/circuit_open.
      const upgraded = h.workstreams.updateWorkstream('douyin-ops', { autonomy: 'full' });
      assert.equal(upgraded.autonomy, 'full');
      assert.equal(upgraded.waitFor, 'time');

      h.workstreams.createWorkstream({ slug: 'login-ws', title: 'Login', autonomy: 'draft', platforms: ['X'] });
      h.workstreams.updateWorkstream('login-ws', { waitFor: 'login:x', waitReason: '需要登录' });
      assert.equal(h.workstreams.updateWorkstream('login-ws', { autonomy: 'full' }).waitFor, 'login:x');

      // 2. Completing an unrelated research task never cancels prior needs_human_check without explicit supersedesTaskId;
      //    waitFor='user' stays locked while any needs_human_check remains, and unlocks once explicit supersession clears it.
      h.workstreams.updateWorkstream('douyin-ops', { waitFor: 'user', waitReason: '待确认旧方案' });
      const oldStale = h.tasks.dispatchTask({
        kind: 'research', title: '旧归因任务', project: 'douyin-ops', sideEffect: false, payload: { project: 'douyin-ops' },
      }, undefined, { origin: 'user_chat' }).task;
      const osClaim = h.lifecycle.claim(oldStale);
      h.lifecycle.pauseForReview(oldStale.id, 'crash_interrupted', { attemptId: osClaim.attempt.id, recovery: true });
      await delay(10);
      const unrelatedTask = h.tasks.dispatchTask({
        kind: 'research', title: '无关页面查询', project: 'douyin-ops', sideEffect: false, payload: { project: 'douyin-ops' },
      }, undefined, { origin: 'user_chat' }).task;
      const uClaim = h.lifecycle.claim(unrelatedTask);
      const unrelatedReceipt = { taskId: unrelatedTask.id, scopeId: 'ws:douyin-ops', status: 'done', summary: '查询完成', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(unrelatedTask.id, uClaim.attempt.id, unrelatedReceipt);
      h.bus.emit('task.completed', { receipt: unrelatedReceipt, rawOutput: 'done' });
      await delay(20);
      assert.equal(h.store.tasks.getById(oldStale.id).status, 'needs_human_check');
      assert.equal(h.workstreams.getWorkstream('douyin-ops').waitFor, 'user');

      const userTask = h.tasks.dispatchTask({
        kind: 'research', title: '显式接替归因分析', project: 'douyin-ops', sideEffect: false,
        payload: { project: 'douyin-ops', supersedesTaskId: oldStale.id },
      }, undefined, { origin: 'user_chat' }).task;
      const utClaim = h.lifecycle.claim(userTask);
      const userReceipt = { taskId: userTask.id, scopeId: 'ws:douyin-ops', status: 'done', summary: '归因完成', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(userTask.id, utClaim.attempt.id, userReceipt);
      h.bus.emit('task.completed', { receipt: userReceipt, rawOutput: 'done' });
      await delay(20);
      assert.equal(h.store.tasks.getById(oldStale.id).status, 'cancelled');
      assert.equal(h.workstreams.getWorkstream('douyin-ops').waitFor, 'time');

      const { task: askStep } = h.runtime.triggerStep('douyin-ops', { source: 'user', actor: 'user', summary: 'step ask' });
      const askClaim = h.lifecycle.claim(askStep);
      const askRaw = '请确认\n```kith-result\n{"status":"blocked","blocker":"user","summary":"请拍板发布时间"}\n```';
      const askReceipt = { taskId: askStep.id, scopeId: 'ws:douyin-ops', status: 'done', summary: 'waiting', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(askStep.id, askClaim.attempt.id, askReceipt, askRaw);
      h.bus.emit('task.completed', { receipt: askReceipt, rawOutput: askRaw });
      await delay(20);
      assert.equal(h.workstreams.getWorkstream('douyin-ops').waitFor, 'user');

      // 3. Startup recovery preserves approval_interrupted, unrelated crash_interrupted, AND waitFor='user' when unrelated research finishes.
      const legacyWsSlug = 'startup-heal';
      h.workstreams.createWorkstream({ slug: legacyWsSlug, title: 'Heal', autonomy: 'full', platforms: ['抖音'] });
      h.workstreams.updateWorkstream(legacyWsSlug, { waitFor: 'user', waitReason: '历史 draft 请示' });
      const legacyApproval = h.tasks.dispatchTask({
        kind: 'social-interact', title: '旧中断评论', project: legacyWsSlug, sideEffect: true, payload: { project: legacyWsSlug },
      }, undefined, { origin: 'user_chat' }).task;
      const laClaim = h.lifecycle.claim(legacyApproval);
      h.lifecycle.pauseForReview(legacyApproval.id, 'approval_interrupted', { attemptId: laClaim.attempt.id, recovery: true });
      const legacyUnrelated = h.tasks.dispatchTask({
        kind: 'research', title: '旧中断研究', project: legacyWsSlug, sideEffect: false, payload: { project: legacyWsSlug },
      }, undefined, { origin: 'user_chat' }).task;
      const luClaim = h.lifecycle.claim(legacyUnrelated);
      h.lifecycle.pauseForReview(legacyUnrelated.id, 'crash_interrupted', { attemptId: luClaim.attempt.id, recovery: true });
      await delay(10);
      const newerDone = h.tasks.dispatchTask({
        kind: 'research', title: '后续研究已完成', project: legacyWsSlug, sideEffect: false, payload: { project: legacyWsSlug },
      }, undefined, { origin: 'user_chat' }).task;
      const ndClaim = h.lifecycle.claim(newerDone);
      h.lifecycle.complete(newerDone.id, ndClaim.attempt.id, { taskId: newerDone.id, scopeId: `ws:${legacyWsSlug}`, status: 'done', summary: 'ok', finishedAt: new Date().toISOString() });

      h.runtime.recoverInterruptedOnStartup();
      assert.equal(h.store.tasks.getById(legacyApproval.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(legacyApproval.id).humanCheckReason, 'approval_interrupted');
      assert.equal(h.store.tasks.getById(legacyUnrelated.id).status, 'needs_human_check');
      assert.equal(h.workstreams.getWorkstream(legacyWsSlug).waitFor, 'user');
    } finally { h.close(); }
  });
});

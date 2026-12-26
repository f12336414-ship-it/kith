import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_APPROVALS } from '../dist/contracts/permissions.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ModelService } from '../dist/runtime/model-service.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { until } from './wait-for.mjs';
import { bootP0Harness, invokeRoute, withTempWs } from './helpers/p0-harness.mjs';

test('T01: Persistent emergency stop across restart blocks dispatch/monitors/approvals until explicit resume', async () => {
  await withTempWs(async (ws) => {
    const rel = 'tools/mon/ping.mjs';
    fs.mkdirSync(path.join(ws, 'tools', 'mon'), { recursive: true });
    const body = 'console.log(JSON.stringify({ ok: true, changed: false }));\n';
    fs.writeFileSync(path.join(ws, rel), body);
    const { createHash } = await import('node:crypto');
    const policy = structuredClone(DEFAULT_APPROVALS);
    policy.registeredMonitors = [{
      path: 'mon/ping.mjs',
      sha256: createHash('sha256').update(body).digest('hex'),
      allowNetwork: false,
      runner: 'node',
      scopeId: 'ws:blog-ops',
    }];
    const h = bootP0Harness(ws, { approvals: policy });
    try {
      let env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      env.store.monitors.upsertPlan({
        id: 'p1', slug: 'blog-ops', name: 'Ping', platform: 'csdn', kind: 'l2_script',
        target: 'mon/ping.mjs', eventType: 'comment.new', intervalSec: 60, nextRunAt: new Date(0).toISOString(),
      });
      // Seed pending work action before stop to confirm stop does not wipe it AND does not drain it.
      env.store.schedule.enqueueAction({
        slug: 'blog-ops', key: 'evt:pending-1', dueAt: Date.now() - 1000, priority: 1,
        payloadJson: JSON.stringify({ source: 'monitor', summary: 'queued event' }),
      }, 'monitor');

      const stopRes = await invokeRoute(env.chatTaskRoutes, 'POST', '/api/emergency-stop', {});
      assert.equal(stopRes.statusCode, 200);
      assert.equal(stopRes.payload.state, 'stopped');
      assert.ok(stopRes.payload.stopGeneration >= 1);
      const genAfterStop = stopRes.payload.stopGeneration;

      // Rejects new API dispatch, runtime trigger, and monitor ticks while stopped.
      const blockedHttp = await invokeRoute(env.chatTaskRoutes, 'POST', '/api/tasks', {
        kind: 'research', title: 'Should block', queueProfile: 'fast',
      }).catch((e) => e);
      assert.equal(blockedHttp.statusCode, 409);
      assert.equal(env.runtime.triggerStep('blog-ops', { source: 'user', summary: 'blocked' }).reason, 'scheduler_stopped');
      assert.equal(await env.runtime.tickMonitors(Date.now() + 120_000), 0);
      assert.equal(env.sandboxCalls.length, 0);

      // Pending approval cannot be approved while stopped.
      env.store.approvals.create({
        id: 'appr_stopped', taskId: 't_missing', toolName: 'kith_action_reserve',
        title: 'hold', status: 'pending', createdAt: new Date().toISOString(),
      });
      await assert.rejects(env.taskLane.resolveApproval('appr_stopped', 'approved'), /急停/);

      // Survives full restart still stopped (0 auto-requeue / 0 monitor runs).
      env = await h.reopen();
      assert.equal(env.store.schedulerControl.getControlState().state, 'stopped');
      assert.equal(env.store.schedulerControl.getControlState().stopGeneration, genAfterStop);
      assert.equal(env.tasks.listTasks(20).length, 0);
      assert.equal(env.store.schedule.pendingActions().length, 1);

      // Explicit resume clears stop and resumes scheduling.
      const resHttp = await invokeRoute(env.chatTaskRoutes, 'POST', '/api/emergency-resume', {});
      assert.equal(resHttp.statusCode, 200);
      assert.equal(resHttp.payload.control.state, 'running');
      assert.equal(await env.runtime.tickMonitors(Date.now() + 120_000), 0);
      assert.equal(env.sandboxCalls.length, 1);
      await until(() => env.tasks.listTasks(20).some((t) => t.kind === 'workstream-step'));
    } finally {
      await h.close();
    }
  });
});

test('T02: Parent capability ceiling narrows subtasks, previewOnly permits local artifacts only, ws:discovery read-only', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'douyin-ops', title: 'Douyin', status: 'active', autonomy: 'draft' });
      const parent = env.tasks.dispatchTask({
        kind: 'discovery-creation', title: 'Preview render', project: 'douyin-ops', queueProfile: 'workspace', sideEffect: true,
      }, undefined, { origin: 'discovery', previewOnly: true, denyPlatformWrites: true }).task;
      assert.equal(parent.capabilityCeiling.previewOnly, true);
      assert.equal(parent.capabilityCeiling.autonomy, 'draft');

      // Subtask cannot cross workstream boundary or bypass previewOnly.
      assert.throws(() => env.tasks.dispatchTask({
        kind: 'research', title: 'Cross ws', project: 'blog-ops', queueProfile: 'fast',
      }, undefined, { origin: 'subtask', parentTaskId: parent.id }), /越权|作用域/);

      const child = env.tasks.dispatchTask({
        kind: 'research', title: 'Render helper', project: 'douyin-ops', queueProfile: 'fast',
      }, undefined, { origin: 'subtask', parentTaskId: parent.id }).task;
      assert.equal(child.capabilityCeiling.previewOnly, true);
      assert.equal(child.capabilityCeiling.denyPlatformWrites, true);
      assert.equal(child.capabilityCeiling.autonomy, 'draft');

      // Policy: previewOnly allows local artifact writes but denies platform writes!
      const localWrite = decideTaskPermission({
        sessionId: 's1', toolName: 'Write', kind: 'edit', title: 'Write mp4 preview',
        rawInput: { filePath: path.join(ws, 'artifacts', 'douyin-ops', 'day1.mp4') }, options: [],
      }, { scopeId: 'ws:douyin-ops', workspaceDir: ws, allowedWriteRoots: [ws], policy: DEFAULT_APPROVALS, denyPlatformWrites: true });
      assert.equal(localWrite.decision, 'allow');

      const pubDeny = decideTaskPermission({
        sessionId: 's2', toolName: 'kith_action_reserve', kind: 'other', title: 'Publish video',
        rawInput: { platform: 'douyin', account: 'me', actionType: 'publish', content: 'hi' }, options: [],
      }, { scopeId: 'ws:douyin-ops', workspaceDir: ws, policy: DEFAULT_APPROVALS, fullWorkstream: true, denyPlatformWrites: true });
      assert.equal(pubDeny.decision, 'deny');

      // Non-discovery schedule caller cannot dispatch ws:discovery; user caller is clamped to readOnly.
      assert.throws(() => env.tasks.dispatchTask({
        kind: 'research', title: 'Spoof discovery', project: 'discovery', queueProfile: 'fast',
      }, undefined, { origin: 'workstream_schedule' }), /探索工位/);
      const userDisc = env.tasks.dispatchTask({
        kind: 'research', title: 'User check discovery', project: 'discovery', queueProfile: 'fast', sideEffect: true,
      }, undefined, { origin: 'user_web' }).task;
      assert.equal(userDisc.capabilityCeiling.readOnly, true);
      assert.equal(userDisc.capabilityCeiling.denyPlatformWrites, true);
      assert.equal(userDisc.sideEffect, false);
    } finally {
      await h.close();
    }
  });
});

test('T03: Live workstream status (paused/manual) and policy deny override stale queued approvals', async () => {
  await withTempWs(async (ws) => {
    const policy = structuredClone(DEFAULT_APPROVALS);
    policy.targets = [{ scopeId: 'ws:blog-ops', platform: 'csdn', rules: { publish: 'deny' } }];
    let turnCheck;
    const h = bootP0Harness(ws, {
      approvals: policy,
      onPrompt: async ({ taskId, gate }) => {
        await turnCheck(taskId, gate);
        return { text: 'OK', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
      },
    });
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      const done = Promise.withResolvers();
      turnCheck = async (taskId, gate) => {
        try {
          // 1. Policy target deny ALWAYS denies even in full autonomy.
          await assert.rejects(
            gate.runTaskTool(taskId, 'kith_action_reserve', { platform: 'csdn', account: 'me', actionType: 'publish', content: 'hello' }, async () => ({ ok: true })),
            /denied|拒绝/i,
          );
          // 2. Active + full autonomy auto-allows reply on allowed platform before pause.
          const prePause = await gate.runTaskTool(
            taskId, 'kith_action_reserve', { platform: 'juejin', account: 'me', actionType: 'reply', content: 'reply before pause' }, async () => ({ ok: true }),
          );
          assert.equal(prePause.ok, true);
          // 3. Pause workstream mid-flight -> live gate immediately blocks further platform writes!
          env.workstreams.updateWorkstream('blog-ops', { status: 'paused' });
          await assert.rejects(
            gate.runTaskTool(taskId, 'kith_action_reserve', { platform: 'juejin', account: 'me', actionType: 'draft_save', content: 'draft after pause' }, async () => ({ ok: true })),
            /denied|拒绝/i,
          );
          await assert.rejects(
            gate.runTaskTool(taskId, 'kith_action_reserve', { platform: 'juejin', account: 'me', actionType: 'reply', content: 'reply after pause' }, async () => ({ ok: true })),
            /denied|拒绝/i,
          );
          done.resolve();
        } catch (err) {
          done.reject(err);
        }
      };

      const res = env.runtime.triggerStep('blog-ops', { source: 'user', summary: 'draft & publish' });
      assert.equal(res.accepted, true);
      await done.promise;
    } finally {
      await h.close();
    }
  });
});

test('T04: Explicit chatFallbacks/taskFallbacks allowlist (default empty never switches to paid connection)', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    try {
      const profiles = ['acc1', 'acc2'].map((id) => ({ id, loggedIn: true, account: `${id}@test.local` }));
      const oauth = { listProfiles: () => profiles, resolveProfileHome: (p, id) => path.join(ws, p, id) };
      const mcps = { listConfigs: () => [], getServersForLane: () => [] };
      const factory = (item) => ({
        name: `${item.kind}:${item.name}`,
        testConnection: async () => ({ ok: true, engine: item.kind, detail: 'ok', latencyMs: 1, httpMcp: true, models: ['m1'] }),
        async createSession() { return { sessionId: 's1', async close() {} }; },
        async dispose() {},
      });
      const svc = new ModelService({ settings, keys: secrets.modelKeys, factory, oauth, mcps, tasks: store.tasks, workstreams: store.workstreams, onChange() {} });
      const rev = () => settings.get().models.revision;
      const p1 = await svc.probe({ revision: rev(), kind: 'acp', preset: 'agy', profileId: 'acc1', name: 'Primary', model: '', maxTasks: 1 });
      const c1 = svc.save({ token: p1.token }).id;
      const p2 = await svc.probe({ revision: rev(), kind: 'acp', preset: 'agy', profileId: 'acc2', name: 'Backup', model: '', maxTasks: 1 });
      const c2 = svc.save({ token: p2.token }).id;
      const pPaid = await svc.probe({ revision: rev(), kind: 'api', provider: 'openai', name: 'PaidAPI', key: 'sk-test', model: 'gpt-4o', maxTasks: 1 });
      const cPaid = svc.save({ token: pPaid.token }).id;

      // 1. Default taskFallbacks omitted/empty -> 429 cooldown returns null (never silently switches to c2 or cPaid!).
      svc.assign({ revision: rev(), defaults: { chat: { connectionId: c1, model: 'm1' }, task: { connectionId: c1, model: 'm1' } }, workstreams: {} });
      assert.equal(settings.get().models.defaults.taskFallbacks, undefined);
      const deniedFailover = svc.reportConnectionLimit(c1, '429 Rate Limit', 'ws:alpha', false);
      assert.equal(deniedFailover, null);

      // 2. Explicit taskFallbacks: [c2] switches ONLY to c2, never cPaid.
      svc.clearCooldown(c1);
      svc.assign({
        revision: rev(),
        defaults: { chat: { connectionId: c1, model: 'm1' }, task: { connectionId: c1, model: 'm1' }, taskFallbacks: [{ connectionId: c2, model: 'm1' }] },
        workstreams: {},
      });
      const explicitBackup = svc.reportConnectionLimit(c1, '429 Rate Limit', 'ws:alpha', false);
      assert.deepEqual(explicitBackup, { connectionId: c2, model: 'm1' });
      assert.notEqual(explicitBackup.connectionId, cPaid);
    } finally {
      store.close();
    }
  });
});

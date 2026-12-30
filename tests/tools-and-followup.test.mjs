import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalToolsInspector } from '../dist/adapters/capabilities/local-tools-inspector.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-tools-fu-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 }); } catch {}
    });
}

test('LocalToolsInspector scans ~/.local/bin, workspace tools, skills, caches, invalidates, and serves GET /api/tools', async () => {
  await withTempDir(async (root) => {
    const ws = path.join(root, 'workspace');
    const home = path.join(root, 'home');
    const userBin = path.join(home, '.local', 'bin');
    fs.mkdirSync(path.join(ws, 'tools', 'custom-helper'), { recursive: true });
    fs.mkdirSync(userBin, { recursive: true });
    const binName = process.platform === 'win32' ? 'mycli.cmd' : 'mycli';
    const binPath = path.join(userBin, binName);
    fs.writeFileSync(binPath, process.platform === 'win32' ? '@echo off\r\necho mycli 1.0\r\n' : '#!/bin/sh\necho "mycli 1.0"\n');
    if (process.platform !== 'win32') fs.chmodSync(binPath, 0o755);

    const skillLoader = {
      listSkills: () => [{ id: 'ops-skill', name: 'Ops Skill', scope: 'ops', description: 'Run ops', content: '', path: '' }],
      readSkill: () => null,
    };
    const inspector = new LocalToolsInspector(ws, skillLoader, { homeDir: home, cacheTtlMs: 60_000 });
    const snap1 = await inspector.inspect();
    const localCli = snap1.cliTools.find((t) => t.name === 'mycli' && t.source === 'user-bin');
    assert.ok(localCli);
    assert.equal(localCli.version, undefined);
    assert.ok(snap1.workspaceTools.some((w) => w.name === 'custom-helper' && w.kind === 'dir'));
    assert.equal(snap1.skills[0]?.id, 'ops-skill');
    assert.match(inspector.formatSummary(), /mycli/);

    const bin2Name = process.platform === 'win32' ? 'secondcli.cmd' : 'secondcli';
    const bin2Path = path.join(userBin, bin2Name);
    fs.writeFileSync(bin2Path, process.platform === 'win32' ? '@echo off\r\necho 2.0\r\n' : '#!/bin/sh\necho "second 2.0"\n');
    if (process.platform !== 'win32') fs.chmodSync(bin2Path, 0o755);
    assert.equal((await inspector.inspect()).cliTools.some((t) => t.name === 'secondcli'), false, 'Cached snapshot returns before invalidate');
    inspector.invalidate();
    assert.equal((await inspector.inspect()).cliTools.some((t) => t.name === 'secondcli'), true, 'Invalidate clears cache');

    const settings = new SettingsStore(ws);
    const bus = new EventBus();
    const web = new WebChannel(
      path.resolve('web'),
      [
        createAuthSettingsRoutes({
          settings,
          updateSettings: async (p) => settings.update(p),
          auth: {
            getAuthStatus: () => ({ authorized: true, mode: 'acp', method: 'oauth', summary: 'ok', localCliAuth: {} }),
            listAuthProfiles: () => [],
            startOAuthFlow: async () => { throw new Error('unused'); },
            getOAuthFlow: () => null,
            submitOAuthCode: async () => { throw new Error('unused'); },
            cancelOAuthFlow: () => ({ cancelled: false }),
            deleteAuthProfile: () => ({ deleted: false, profiles: [] }),
            probeNetwork: async () => ({ ok: true, latencyMs: 1, detail: 'ok' }),
            listMaskedSecrets: () => [],
            setSecret: async () => {},
            removeSecret: async () => {},
          },
          externalMcps: { getServersForLane: () => [], listConfigs: () => [], saveConfigs: () => {} },
          localTools: inspector,
        }),
      ],
      bus,
      { port: 0, authToken: 'tools-test-tok' }
    );
    await web.start();
    try {
      const res = await fetch(`http://127.0.0.1:${web.getPort()}/api/tools`, {
        headers: { Authorization: 'Bearer tools-test-tok' },
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.cliTools.some((t) => t.name === 'mycli'));
      assert.ok(data.cliTools.some((t) => t.name === 'secondcli'));
      assert.equal(data.workspaceTools[0]?.path, 'tools/custom-helper');
    } finally {
      await web.stop();
    }
  });
});

test('TaskCompletionCoordinator triggers system ChatLane followup for ad-hoc tasks without creating fake user bubbles', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const memory = new MemoryService(ws, storage.memory, bus, false);
    memory.init();
    const tasks = new TaskStoreService(storage.tasks, bus);
    const billing = new BillingService(storage.usage);

    const seenPrompts = [];
    let invalidated = 0;
    const engine = {
      name: 'stub:followup',
      async createSession() {
        return {
          sessionId: 'sess_fu',
          async prompt(text) {
            seenPrompts.push(text);
            return { text: '已经拿到清单与授权步骤！', stopReason: 'end_turn', toolCalls: 0, durationMs: 5 };
          },
          async cancel() {},
          async close() {},
        };
      },
      async dispose() {},
    };
    const chat = new ChatLane({
      chatRoDir: ws,
      workspaceDir: ws,
      engine,
      capabilityServer: { async start() {}, async stop() {}, getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0', headers: [] }; } },
      memory,
      tasks,
      billing,
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      eventBus: bus,
    });

    const coordinator = new TaskCompletionCoordinator({
      eventBus: bus,
      outbox: storage.tasks,
      deliverWorkerReceipt: task => assert.equal(task.kind, 'workstream-step'),
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: storage.messages, eventBus: bus }, receipt, raw),
      onTaskFinished: () => { invalidated += 1; },
      sendSystemFollowup: (prompt, historyContent) => chat.sendMessage(prompt, { systemTrigger: true, historyContent }),
      maxConsecutiveAutoTurns: 2,
    });
    coordinator.start();

    const wsStepId = tasks.dispatchTask({ kind: 'workstream-step', title: 'WS step', project: 'alpha', payload: { project: 'alpha' } }).task.id;
    const integrationTask = tasks.dispatchTask({
      kind: 'integration-setup',
      title: 'Project-tagged chat task',
      project: 'x-csdn-ops',
      payload: { project: 'x-csdn-ops' },
    }).task;

    const makeReceipt = (taskId, status = 'done') => ({
      taskId, status, summary: 'File list ready', finishedAt: new Date().toISOString(),
    });

    // 1. Workstream-step task & cancelled task are skipped, while invalidate still runs
    bus.emit('task.completed', { receipt: makeReceipt(wsStepId, 'done'), rawOutput: 'ws out' });
    bus.emit('task.completed', { receipt: makeReceipt('task_cancelled', 'cancelled'), rawOutput: '' });
    assert.equal(invalidated, 2);
    assert.equal(seenPrompts.length, 0);

    // 2. Project-tagged non-workstream-step task STILL triggers followup + deduplicates same taskId
    bus.emit('task.completed', { receipt: makeReceipt(integrationTask.id, 'done'), rawOutput: 'Qwen4-Q4_K_M: 22.1 GB' });
    bus.emit('task.completed', { receipt: makeReceipt(integrationTask.id, 'done'), rawOutput: 'duplicate' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(seenPrompts.length, 1);
    assert.match(seenPrompts[0], /Qwen4-Q4_K_M: 22\.1 GB/);

    const msgs = storage.messages.listRecent(10, 'main');
    assert.equal(msgs.some((m) => m.role === 'user'), false, 'System followup must never append a user message');
    assert.ok(msgs.some((m) => m.role === 'system' && m.content.includes(integrationTask.id)));
    assert.ok(msgs.some((m) => m.role === 'assistant' && m.content.includes('已经拿到清单与授权步骤')));

    // 3. Consecutive cap blocks >2 auto turns until user sends a message
    bus.emit('task.completed', { receipt: makeReceipt('task_adhoc_2', 'done'), rawOutput: 'r2' });
    bus.emit('task.completed', { receipt: makeReceipt('task_adhoc_3', 'done'), rawOutput: 'r3' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(seenPrompts.length, 2, 'Third consecutive auto turn must be capped');
    assert.ok(storage.messages.getById('task-result-task_adhoc_3'));

    await chat.sendMessage('谢谢，换个问题');
    bus.emit('task.completed', { receipt: makeReceipt('task_adhoc_4', 'done'), rawOutput: 'r4' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(seenPrompts.length, 4, 'User turn resets consecutive auto-turn counter');

    coordinator.dispose();
    await chat.dispose();
    storage.close();
  });
});

test('TaskLaneManager counts unique toolCallIds against maxToolSteps instead of repeated status updates', async () => {
  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const locks = new ResourceLockManager(store.locks);
    const tasks = new TaskStoreService(store.tasks, bus);
    const activity = new WorkstreamActivityTracker({ eventBus: bus, artifacts: store.artifacts });

    let cancelCalls = 0;
    let uniqueToolsToEmit = 8;
    const engine = {
      name: 'acp:budget-test',
      async createSession() {
        return {
          sessionId: 'sess_budget',
          async prompt(_text, cb) {
            for (let i = 1; i <= uniqueToolsToEmit; i += 1) {
              for (const st of ['in_progress', 'pending', 'in_progress', 'completed']) {
                cb?.onToolUpdate?.(`tc_${i}`, `tool_${i}`, st);
              }
            }
            return { text: 'all done', stopReason: cancelCalls ? 'cancelled' : 'end_turn', toolCalls: uniqueToolsToEmit, durationMs: 10 };
          },
          async cancel() { cancelCalls += 1; },
          async close() {},
        };
      },
      async dispose() {},
    };

    const manager = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine,
      sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      capabilityServer: { async start() {}, async stop() {}, getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0', headers: [] }; } },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
    });

    try {
      const done1P = new Promise((r) => { const off = bus.on('task.completed', (e) => { off(); r(e); }); });
      const t1 = tasks.dispatchTask({ kind: 'ops', title: '8 tools x 4 updates', payload: { maxToolSteps: 10 } }).task;
      await done1P;
      assert.equal(cancelCalls, 0, '32 updates across 8 unique toolCallIds must not hit 10-step limit');
      const tr1 = activity.readTaskTrace(tasks.inspectTask(t1.id));
      assert.equal(tr1.traceEvents.some((e) => e.step === 'tool_budget_exceeded'), false);

      uniqueToolsToEmit = 10;
      const done2P = new Promise((r) => { const off = bus.on('task.completed', (e) => { off(); r(e); }); });
      const t2 = tasks.dispatchTask({ kind: 'ops', title: '10 unique tools', forceRerun: true, payload: { maxToolSteps: 10 } }).task;
      await done2P;
      assert.equal(cancelCalls, 0, 'All 10 allowed calls can complete');
      const tr2 = activity.readTaskTrace(tasks.inspectTask(t2.id));
      assert.equal(tr2.traceEvents.some((e) => e.step === 'tool_budget_exceeded'), false);
    } finally {
      await manager.dispose();
      store.close();
    }
  });
});

test('TaskLaneManager recovers empty worker reply after denied tool call instead of returning bare Completed (end_turn)', async () => {
  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const locks = new ResourceLockManager(store.locks);
    const tasks = new TaskStoreService(store.tasks, bus);
    const activity = new WorkstreamActivityTracker({ eventBus: bus, artifacts: store.artifacts });

    let promptCount = 0;
    const engine = {
      name: 'acp:empty-recover',
      async createSession() {
        return {
          sessionId: 'sess_empty',
          async prompt() {
            promptCount += 1;
            if (promptCount === 1) return { text: '', stopReason: 'end_turn', toolCalls: 2, durationMs: 12 };
            return { text: '博客园 MetaWeblog 已连通（blogId: 202679），但移动文件被拦截。', stopReason: 'end_turn', toolCalls: 0, durationMs: 8 };
          },
          async cancel() {},
          async close() {},
        };
      },
      async dispose() {},
    };

    const manager = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine,
      sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      capabilityServer: { async start() {}, async stop() {}, getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0', headers: [] }; } },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
    });

    try {
      const doneP = new Promise((r) => { const off = bus.on('task.completed', (e) => { off(); r(e); }); });
      const task = tasks.dispatchTask({ kind: 'integration-setup', title: 'Empty reply recovery', payload: {} }).task;
      const doneEv = await doneP;
      assert.equal(promptCount, 2);
      assert.match(doneEv.receipt.summary, /202679/);
      const tr = activity.readTaskTrace(tasks.inspectTask(task.id));
      assert.equal(tr.traceEvents.some((e) => e.step === 'empty_reply_recovered'), true);
    } finally {
      await manager.dispose();
      store.close();
    }
  });
});

test('TaskCompletionCoordinator delivers guaranteed fallback assistant message on followup error or cap limit', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const emittedDone = [];
    bus.on('chat.done', (e) => emittedDone.push(e));

    const coord = new TaskCompletionCoordinator({
      eventBus: bus,
      outbox: storage.tasks,
      sendSystemFollowup: async () => { throw new Error('ACP offline'); },
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: storage.messages, eventBus: bus }, receipt, raw),
      maxConsecutiveAutoTurns: 1,
    });
    coord.start();

    bus.emit('task.completed', {
      receipt: { taskId: 't_err', status: 'done', summary: 'cnblogs ok: https://www.cnblogs.com/smilexmr/', finishedAt: new Date().toISOString() },
      rawOutput: 'Published ep01 cleanly: https://www.cnblogs.com/smilexmr/p/1.html',
    });
    await new Promise((r) => setTimeout(r, 40));
    bus.emit('task.completed', {
      receipt: { taskId: 't_cap', status: 'done', summary: 'capped fallback summary', finishedAt: new Date().toISOString() },
      rawOutput: 'Second fallback result',
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(emittedDone.length, 2);
    assert.match(emittedDone[0].content, /Published ep01 cleanly/);
    assert.match(emittedDone[1].content, /Second fallback result/);
    const mainMsgs = storage.messages.listRecent(10, 'main');
    assert.equal(mainMsgs.filter((m) => m.role === 'assistant').length, 2);

    coord.dispose();
    storage.close();
  });
});

test('TaskCompletionCoordinator delivers needs_human_check and cancelled notices to originating chat once without spamming internal tasks', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const emittedDone = [];
    bus.on('chat.done', (e) => emittedDone.push(e));
    const tasks = new TaskStoreService(storage.tasks, bus);

    const coord = new TaskCompletionCoordinator({
      eventBus: bus,
      outbox: storage.tasks,
      sendSystemFollowup: async () => ({ reply: 'ok' }),
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: storage.messages, eventBus: bus }, receipt, raw),
    });
    coord.start();

    const lifecycle = new TaskLifecycleService(storage.tasks);
    const pauseTask = (task, reason) => {
      const c = lifecycle.claim(task);
      lifecycle.pauseForReview(task.id, reason, { attemptId: c.attempt.id, recovery: true });
    };

    // 1. User-facing task dispatched from main into ws:douyin-ops entering needs_human_check delivers ONCE to main.
    const tUser = tasks.dispatchTask({
      kind: 'research', title: '抖音归因分析', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
      originScopeId: 'main', sideEffect: true, payload: { project: 'douyin-ops' },
    }).task;
    pauseTask(tUser, 'crash_interrupted');
    bus.emit('task.updated', { taskId: tUser.id, scopeId: tUser.scopeId, status: 'needs_human_check', summary: 'awaiting human check' });
    assert.equal(emittedDone.filter((e) => e.taskId === tUser.id).length, 1);
    assert.equal(emittedDone.find((e) => e.taskId === tUser.id)?.scopeId, 'main');
    const interruptedMsg = storage.messages.getById(`task-interrupted-${tUser.id}`);
    assert.ok(interruptedMsg);
    assert.equal(interruptedMsg.scopeId, 'main');
    assert.match(interruptedMsg.content, /任务「抖音归因分析」已暂停/);

    // 2. Restart replay (new coordinator start()) stays idempotent for already-notified task,
    // skips workstream-step / system-sandbox / discovery-*, and notifies unnotified stranded task once.
    coord.dispose();
    const tStranded = tasks.dispatchTask({
      kind: 'research', title: '重启遗留诊断', scopeId: 'main', sideEffect: true, payload: {},
    }).task;
    pauseTask(tStranded, 'approval_interrupted');
    const tStep = tasks.dispatchTask({
      kind: 'workstream-step', title: '内部巡检步', project: 'douyin-ops', scopeId: 'ws:douyin-ops', payload: { project: 'douyin-ops' },
    }).task;
    pauseTask(tStep, 'crash_interrupted');
    const tDisc = tasks.dispatchTask({
      kind: 'discovery-collect', title: '内部发现采集', scopeId: 'ws:discovery', payload: {},
    }, undefined, { origin: 'discovery' }).task;
    pauseTask(tDisc, 'crash_interrupted');

    const coord2 = new TaskCompletionCoordinator({
      eventBus: bus,
      outbox: storage.tasks,
      sendSystemFollowup: async () => ({ reply: 'ok' }),
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: storage.messages, eventBus: bus }, receipt, raw),
    });
    coord2.start();
    coord2.dispose();
    const coord3 = new TaskCompletionCoordinator({
      eventBus: bus,
      outbox: storage.tasks,
      sendSystemFollowup: async () => ({ reply: 'ok' }),
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: storage.messages, eventBus: bus }, receipt, raw),
    });
    coord3.start();

    assert.equal(emittedDone.filter((e) => e.taskId === tUser.id).length, 1);
    assert.equal(emittedDone.filter((e) => e.taskId === tStranded.id).length, 1);
    assert.ok(storage.messages.getById(`task-interrupted-${tStranded.id}`));
    assert.equal(storage.messages.getById(`task-interrupted-${tStep.id}`), null);
    assert.equal(storage.messages.getById(`task-interrupted-${tDisc.id}`), null);

    // 3. Live task.cancelled delivers to _originScopeId ('main'), while superseded auto-cleanup stays silent.
    const tCancel = tasks.dispatchTask({
      kind: 'research', title: '主动取消的分析', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
      originScopeId: 'main', sideEffect: false, payload: { project: 'douyin-ops' },
    }).task;
    lifecycle.cancel(tCancel.id);
    bus.emit('task.cancelled', { taskId: tCancel.id });
    assert.ok(storage.messages.getById(`task-cancelled-${tCancel.id}`));
    assert.equal(storage.messages.getById(`task-cancelled-${tCancel.id}`).scopeId, 'main');

    const tCleanup = tasks.dispatchTask({
      kind: 'research', title: '被新任务覆盖的旧任务', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
      originScopeId: 'main', sideEffect: false, payload: { project: 'douyin-ops' }, forceRerun: true,
    }).task;
    lifecycle.cancel(tCleanup.id, {
      receipt: {
        taskId: tCleanup.id, status: 'cancelled', summary: '启动核对发现后续任务已完成，自动清理过期中断任务。', finishedAt: new Date().toISOString(),
      },
    });
    bus.emit('task.cancelled', { taskId: tCleanup.id });
    assert.equal(storage.messages.getById(`task-cancelled-${tCleanup.id}`), null);

    coord3.dispose();
    storage.close();
  });
});

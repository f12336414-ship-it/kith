import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { DEFAULT_TASK_AUTO_APPROVE_TOOLS, classifyDangerousPermission } from '../dist/runtime/permission-policy.js';
import { ResourceLockManager } from '../dist/runtime/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/task-approval-gate.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstream-activity.js';
import { WorkstreamMonitorRunner } from '../dist/runtime/workstream-monitor.js';
import { WorkstreamService } from '../dist/runtime/workstream-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-ws-act-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
}

test('SettingsStore accepts worker persona preset', async () => {
  await withTempDir(async (ws) => {
    const store = new SettingsStore(ws);
    const updated = store.update({
      persona: {
        assistantName: '小K打工人',
        userName: '老板',
        tonePreset: 'worker',
        stylePrompt: '工位同步进度',
      },
    });
    assert.equal(updated.persona?.tonePreset, 'worker');
    assert.equal(new SettingsStore(ws).get().persona?.tonePreset, 'worker');
  });
});

test('WorkstreamActivityTracker tracks live events, monitor ticks, and reads trace.json', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const memory = new MemoryService(ws, storage.memory, bus, false);
    memory.init();
    const tasks = new TaskStoreService(storage.tasks, bus, undefined, storage.workstreams);
    const activity = new WorkstreamActivityTracker({
      eventBus: bus,
      artifacts: storage.artifacts,
      findWorkstreamByTaskId: (tid) => storage.workstreams.findSlugByTaskId(tid),
    });
    activity.start();

    const emitted = [];
    bus.on('workstream.activity', (e) => emitted.push(e));

    const { task } = tasks.dispatchTask({
      kind: 'workstream-step',
      title: 'Worker step test',
      project: 'desk-alpha',
      payload: { project: 'desk-alpha' },
    });

    activity.recordTrigger('desk-alpha', 'user', '老板催促跑一轮', task.id);
    bus.emit('task.progress', { taskId: task.id, stage: 'tool', detail: 'read_file (in_progress)' });
    storage.tasks.updateCheckpoint(task.id, JSON.stringify({ stage: 'tool', detail: 'read_file (completed)', updatedAt: '2026-12-10T05:00:00.000Z' }));
    bus.emit('task.updated', { taskId: task.id, status: 'done', summary: 'Completed nicely' });
    bus.emit('task.completed', {
      receipt: { taskId: task.id, status: 'done', summary: '第1轮产出交付完毕', finishedAt: new Date().toISOString() },
    });
    bus.emit('chat.done', {
      sessionId: 's1', scopeId: 'ws:desk-alpha', messageId: 'm1', content: '工位收到，正在核对数据', stopReason: 'end_turn',
    });
    activity.recordMonitorTick('desk-alpha', {
      script: 'check.mjs', ok: true, triggered: false, summary: '静默巡检完成，暂无新动态', durationMs: 42, at: new Date().toISOString(),
    });

    const items = activity.listForSlug('desk-alpha');
    assert.equal(items.length, 6);
    assert.equal(activity.getLastMonitor('desk-alpha')?.kind, 'monitor');
    assert.equal(emitted.length, 6);

    storage.maintenance.offloadArtifact(task.id, 'trace.json', JSON.stringify({
      taskId: task.id,
      durationMs: 320,
      traceEvents: [
        { step: 'effort', tier: 'medium', model: 'm1' },
        { step: 'tool', title: 'fetch_inbox', status: 'completed' },
      ],
    }));
    const updatedTask = tasks.inspectTask(task.id);
    const trace = activity.readTaskTrace(updatedTask);
    assert.equal(trace.durationMs, 320);
    assert.equal(trace.checkpoint?.detail, 'read_file (completed)');
    assert.equal(trace.traceEvents.length, 2);

    activity.dispose();
    storage.close();
  });
});

test('WorkstreamMonitorRunner invokes onMonitorTick for quiet and trigger runs', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const ticks = [];
    let callCount = 0;
    const runner = new WorkstreamMonitorRunner({
      workspaceDir: ws,
      proactiveRepo: storage.proactive,
      sandbox: {
        async exec() {
          callCount += 1;
          if (callCount === 1) return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 10 };
          return { exitCode: 0, stdout: JSON.stringify({ changed: true, eventKey: 'c2', summary: '发现新消息' }), stderr: '', timedOut: false, durationMs: 12 };
        },
      },
      listMonitorTargets: () => [{
        slug: 'mon-a', title: 'Monitor A', status: 'active', autonomy: 'full',
        monitor: 'tools/check.mjs', monitorIntervalSec: 60, monitorNetwork: false, maxTurnsPerBurst: 3, isRunning: false, updatedAt: new Date().toISOString(),
      }],
      onTrigger: () => true,
      onMonitorTick: (slug, info) => ticks.push({ slug, ...info }),
    });

    await runner.tick(100_000);
    await runner.tick(200_000);
    assert.equal(ticks.length, 2);
    assert.equal(ticks[0].ok, true);
    assert.equal(ticks[0].triggered, false);
    assert.equal(ticks[1].triggered, true);
    assert.ok(ticks[1].summary.includes('发现新消息'));
    storage.close();
  });
});

test('WebChannel exposes GET /api/workstreams/:slug/detail and GET /api/tasks/:id/trace', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const memory = new MemoryService(ws, storage.memory, bus, false);
    memory.init();
    const tasks = new TaskStoreService(storage.tasks, bus, undefined, storage.workstreams);
    const activity = new WorkstreamActivityTracker({
      eventBus: bus,
      artifacts: storage.artifacts,
      findWorkstreamByTaskId: (tid) => storage.workstreams.findSlugByTaskId(tid),
    });
    activity.start();

    const proactive = { listState: () => ({ items: [], topics: [] }), scheduleWakeup: () => undefined };
    const skills = { listSkills: () => [], readSkill: () => null };
    const workstreams = new WorkstreamService({
      memory, artifacts: storage.artifacts, tasks, proactive, skills,
      workstreamRepo: storage.workstreams, activity, messageRepo: storage.messages, eventBus: bus,
    });
    workstreams.createWorkstream({ slug: 'desk-ops', title: '工位运营测试', focus: '验证详单接口', nextStep: '跑一轮' });
    storage.messages.append({
      id: 'ws_msg_1', sessionId: 's1', scopeId: 'ws:desk-ops', role: 'user',
      content: '今天工位先盯紧评论区', createdAt: new Date().toISOString(),
    });
    const { task } = tasks.dispatchTask({
      kind: 'workstream-step', title: 'Desk step 1', project: 'desk-ops', payload: { project: 'desk-ops' },
    });
    storage.maintenance.offloadArtifact(task.id, 'trace.json', JSON.stringify({
      taskId: task.id, durationMs: 150, traceEvents: [{ step: 'tool', title: 'kith_sites_list', status: 'completed' }],
    }));

    const webDir = path.join(ws, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<html></html>');
    const web = new WebChannel(webDir, [
      createChatTaskRoutes({
        chat: { getHistory: () => [], sendMessage: async () => ({ messageId: 'm1' }), stopActive: async () => ({ stopped: false }) },
        tasks: {
          listTasks: (l) => tasks.listTasks(l),
          dispatchTask: (i) => tasks.dispatchTask(i),
          cancelTask: async () => ({ cancelled: false, task: null }),
          getTaskTrace: (id) => { const t = tasks.inspectTask(id); return t ? activity.readTaskTrace(t) : null; },
        },
        approvals: { listPending: () => [], resolve: async () => null },
        emergencyStopAll: async () => ({ stoppedChat: false, cancelledTasks: 0 }),
      }),
      createKnowledgeRoutes({
        memory, skills, artifacts: storage.artifacts,
        workstreams: {
          listWorkstreams: () => workstreams.listWorkstreams(),
          getWorkstreamDetail: (slug) => workstreams.getWorkstreamDetail(slug),
          createWorkstream: (i) => workstreams.createWorkstream(i),
          updateWorkstream: (s, p) => workstreams.updateWorkstream(s, p),
        },
      }),
    ], bus, { port: 0, authToken: 'ws-act-tok' });
    await web.start();
    try {
      const base = `http://127.0.0.1:${web.getPort()}`;
      const headers = { Authorization: 'Bearer ws-act-tok' };

      const detRes = await fetch(`${base}/api/workstreams/desk-ops/detail`, { headers });
      assert.equal(detRes.status, 200);
      const { detail } = await detRes.json();
      assert.equal(detail.scopeId, 'ws:desk-ops');
      assert.equal(detail.chatMessages.length, 1);
      assert.equal(detail.chatMessages[0].content, '今天工位先盯紧评论区');
      assert.equal(detail.workstream.chatMessageCount, 1);

      const traceRes = await fetch(`${base}/api/tasks/${encodeURIComponent(task.id)}/trace`, { headers });
      assert.equal(traceRes.status, 200);
      const { trace } = await traceRes.json();
      assert.equal(trace.durationMs, 150);
      assert.equal(trace.traceEvents[0].title, 'kith_sites_list');

      const missRes = await fetch(`${base}/api/tasks/missing_id/trace`, { headers });
      assert.equal(missRes.status, 404);
    } finally {
      await web.stop();
      activity.dispose();
      workstreams.dispose();
      storage.close();
    }
  });
});

test('Permission classification eliminates false-positive approvals and auto-denies kith.db shell probes', async () => {
  await withTempDir(async (ws) => {
    const allowedRoots = [ws];
    const capitalWrite = {
      sessionId: 's',
      toolName: 'write_file',
      title: 'write_file',
      kind: 'edit',
      rawInput: { Path: path.join(ws, 'tools', 'email_monitor.py'), Content: 'print(1)' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.equal(classifyDangerousPermission(capitalWrite, DEFAULT_TASK_AUTO_APPROVE_TOOLS, allowedRoots, ws), null);

    const badOutsideWrite = {
      sessionId: 's',
      toolName: 'write_file',
      title: 'write_file',
      kind: 'edit',
      rawInput: { Path: '/etc/evil.txt', Content: 'x' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.ok(classifyDangerousPermission(badOutsideWrite, DEFAULT_TASK_AUTO_APPROVE_TOOLS, allowedRoots, ws));

    const badSecretsWrite = {
      sessionId: 's',
      toolName: 'write_file',
      title: 'write_file',
      kind: 'edit',
      rawInput: { Path: path.join(ws, 'config', 'secrets.env'), Content: 'x' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.ok(classifyDangerousPermission(badSecretsWrite, DEFAULT_TASK_AUTO_APPROVE_TOOLS, allowedRoots, ws));

    const dockerRmFlag = {
      sessionId: 's',
      toolName: 'run_command',
      title: 'docker',
      kind: 'execute',
      rawInput: { CommandLine: 'docker run -i --rm --read-only -v /home/fdl/kith/workspace/tools:/work/tools:ro python:3.12-slim' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.equal(classifyDangerousPermission(dockerRmFlag, DEFAULT_TASK_AUTO_APPROVE_TOOLS, allowedRoots, ws), null);

    const realRm = {
      sessionId: 's',
      toolName: 'run_command',
      title: 'rm',
      kind: 'execute',
      rawInput: { CommandLine: 'rm /home/fdl/kith/test' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.ok(classifyDangerousPermission(realRm, DEFAULT_TASK_AUTO_APPROVE_TOOLS, allowedRoots, ws));

    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const locks = new ResourceLockManager(storeMocks(storage));
    const tasks = new TaskStoreService(storage.tasks, bus);
    const gate = new TaskApprovalGate(storage.tasks, storage.approvals, locks, { async notify() {} }, bus, ws);
    const approvalEvents = [];
    bus.on('task.approval_needed', (e) => approvalEvents.push(e));

    const t = tasks.dispatchTask({ kind: 'ops', title: 'Gate test', payload: {} }).task;
    const dbProbeTrace = [];
    const dbDecision = await gate.requestPermission(
      t,
      [],
      {
        sessionId: 's',
        toolName: 'run_command',
        title: 'sqlite3',
        kind: 'execute',
        rawInput: { CommandLine: `sqlite3 ${path.join(ws, 'kith.db')} ".tables"` },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
        ],
      },
      dbProbeTrace,
      () => {},
      allowedRoots
    );
    assert.deepEqual(dbDecision, { outcome: 'selected', optionId: 'reject' });
    assert.equal(approvalEvents.length, 0);
    assert.equal(storage.approvals.listPending().length, 0);
    assert.equal(dbProbeTrace[0]?.step, 'permission_auto_denied');

    const dangerP = gate.requestPermission(
      t,
      [],
      {
        sessionId: 's',
        toolName: 'run_command',
        title: 'rm -rf',
        kind: 'execute',
        rawInput: { CommandLine: 'rm -rf /tmp/evil' },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
        ],
      },
      [],
      () => {},
      allowedRoots
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(approvalEvents.length, 1);
    await gate.resolve(approvalEvents[0].approvalId, 'denied');
    await dangerP;
    gate.dispose();
    storage.close();
  });
});

function storeMocks(storage) { return storage.locks; }

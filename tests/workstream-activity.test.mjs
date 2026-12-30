import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { buildToastEncodedCommand, resolveToastPowershellBin } from '../dist/adapters/channels/toast-notifier.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { MonitorCoordinator } from '../dist/runtime/workstreams/monitor-coordinator.js';
import { EventRouter } from '../dist/runtime/workstreams/event-router.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { buildWorkstreamWorkerPrompt } from '../dist/runtime/workstreams/workstream-protocol.js';
import { detectUpstreamBlockReply } from '../dist/runtime/model-turn.js';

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
    const tasks = new TaskStoreService(storage.tasks, bus);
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

test('MonitorCoordinator invokes onMonitorTick for quiet and trigger runs', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const ticks = [];
    let callCount = 0;
    const router = new EventRouter({ events: storage.events, subscriptions: storage.subscriptions, enqueueWork: () => undefined });
    storage.monitors.upsertPlan({
      id: 'p_mon_a', slug: 'mon-a', name: 'tools/check.mjs', platform: 'web', kind: 'l2_script',
      target: 'tools/check.mjs', eventType: 'monitor.change', intervalSec: 60, allowNetwork: false,
      nextRunAt: new Date(90_000).toISOString(),
    });
    const coordinator = new MonitorCoordinator({
      workspaceDir: ws,
      monitors: storage.monitors, subscriptions: storage.subscriptions, events: storage.events, router,
      proactiveRepo: storage.proactive,
      sandbox: {
        async exec() {
          callCount += 1;
          if (callCount === 1) return { exitCode: 0, stdout: JSON.stringify({ ok: true, changed: false, events: [] }), stderr: '', timedOut: false, durationMs: 10 };
          return { exitCode: 0, stdout: JSON.stringify({ changed: true, eventKey: 'c2', summary: '发现新消息' }), stderr: '', timedOut: false, durationMs: 12 };
        },
      },
      listWorkstreams: () => [{
        slug: 'mon-a', title: 'Monitor A', status: 'active', autonomy: 'full',
        monitorIntervalSec: 60, monitorNetwork: false, maxTurnsPerBurst: 3, updatedAt: new Date().toISOString(),
      }],
      onTriggerScheduled: () => true,
      onWakeMailWorker: () => true,
      onDirectNotify: () => undefined,
      onMonitorTick: (slug, info) => ticks.push({ slug, ...info }),
    });

    await coordinator.tick(100_000);
    await coordinator.tick(200_000);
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
    const tasks = new TaskStoreService(storage.tasks, bus);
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
    const sessions=new WebSessions(ws,path.join(ws,'trace-sessions'));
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
    ], bus, { port: 0, authToken: 'ws-act-tok',sessions });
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

      const bearerTrace=await fetch(`${base}/api/tasks/${encodeURIComponent(task.id)}/trace`,{headers});assert.equal(bearerTrace.status,403);
      const pair=await fetch(`${base}/api/session/pair`,{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({code:sessions.issue()})});assert.equal(pair.status,200);
      const owner={Cookie:pair.headers.get('set-cookie').split(';')[0]};
      const traceRes = await fetch(`${base}/api/tasks/${encodeURIComponent(task.id)}/trace`, { headers:owner });
      assert.equal(traceRes.status, 200);
      const { trace } = await traceRes.json();
      assert.equal(trace.durationMs, 150);
      assert.equal(trace.traceEvents[0].title, 'kith_sites_list');

      const missRes = await fetch(`${base}/api/tasks/missing_id/trace`, { headers:owner });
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
    assert.equal(decideTaskPermission(capitalWrite, { allowedWriteRoots: allowedRoots, workspaceDir: ws }).reason, null);

    const badOutsideWrite = {
      sessionId: 's',
      toolName: 'write_file',
      title: 'write_file',
      kind: 'edit',
      rawInput: { Path: '/etc/evil.txt', Content: 'x' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.ok(decideTaskPermission(badOutsideWrite, { allowedWriteRoots: allowedRoots, workspaceDir: ws }).reason);

    const badSecretsWrite = {
      sessionId: 's',
      toolName: 'write_file',
      title: 'write_file',
      kind: 'edit',
      rawInput: { Path: path.join(ws, 'config', 'secrets.env'), Content: 'x' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.ok(decideTaskPermission(badSecretsWrite, { allowedWriteRoots: allowedRoots, workspaceDir: ws }).reason);

    const dockerRmFlag = {
      sessionId: 's',
      toolName: 'run_command',
      title: 'docker',
      kind: 'execute',
      rawInput: { CommandLine: 'docker run -i --rm --read-only -v /home/fdl/kith/workspace/tools:/work/tools:ro python:3.12-slim' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.ok(decideTaskPermission(dockerRmFlag, { allowedWriteRoots: allowedRoots, workspaceDir: ws }).reason);

    const realRm = {
      sessionId: 's',
      toolName: 'run_command',
      title: 'rm',
      kind: 'execute',
      rawInput: { CommandLine: 'rm -rf /etc/evil' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    };
    assert.ok(decideTaskPermission(realRm, { allowedWriteRoots: allowedRoots, workspaceDir: ws }).reason);

    const mkShell = (cmd) => ({
      sessionId: 's',
      toolName: 'run_command',
      title: 'shell',
      kind: 'execute',
      rawInput: { CommandLine: cmd },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    });
    for (const safeCmd of [
      'uname -m; which unzip; echo "PATH=$PATH"; sudo -n true 2>&1 && echo "passwordless_sudo=yes" || echo "passwordless_sudo=no"',
      'id; which apt-get sudo 2>&1 || true',
      'command -v sudo && type sudo && sudo -V && sudo -n -v',
      'grep "sudo rm -rf" README.md 2>&1',
    ]) {
      assert.equal(decideTaskPermission(mkShell(safeCmd), { allowedWriteRoots: allowedRoots, workspaceDir: ws }).reason, null, `Expected safe probe: ${safeCmd}`);
    }
    for (const riskyCmd of [
      'set -e\nmkdir -p ~/.local/bin\nTMPDIR=$(mktemp -d)\ntrap \'rm -rf "$TMPDIR"\' EXIT\ncurl -fsSL https://example.com/a.zip -o "$TMPDIR/a.zip"',
      'rm -rf /tmp/rclone_extract && rm -f ./temp.zip && rm -f *.tmp',
      'rm -f ~/.local/bin/old-rclone && rm -f /home/fdl/kith/workspace/sandbox/tmp.txt',
      'python3 -c "import os, shutil; os.remove(\'/tmp/a\'); shutil.rmtree(\'/tmp/b\')"',
      "find /tmp/cache -name '*.log' -delete",
      'docker stop test_box && docker rm test_box',
      'sudo apt-get install -y rclone',
      'sudo -n true && sudo rm -rf /tmp/x',
      'sudo -n true > /etc/hosts',
      'sudo -n $(whoami)',
      'command -p sudo ls',
      'which /etc/shadow',
      'rm -rf /',
      'rm -rf ~',
      'rm -rf "$HOME"',
      'rm -rf /etc/passwd',
      'rm -rf /tmp/ok /etc/hosts',
      'rm -rf /home/fdl',
      'rm -rf /home/fdl/kith/workspace',
      'rm -rf /mnt/c/Users',
      'rm -rf .',
      'rm -rf *',
      'find /etc -delete',
      'docker volume prune -f',
    ]) {
      assert.ok(decideTaskPermission(mkShell(riskyCmd), { allowedWriteRoots: allowedRoots, workspaceDir: ws }).reason, `Expected gated command: ${riskyCmd}`);
    }

    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const locks = new ResourceLockManager(storeMocks(storage));
    const tasks = new TaskStoreService(storage.tasks, bus);
    const gate = new TaskApprovalGate(storage.tasks, storage.approvals, locks, { async notify() {} }, bus, ws,undefined,{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:storage.localConstraints}).checkAction(i)});
    const approvalEvents = [];
    bus.on('task.approval_needed', (e) => approvalEvents.push(e));

    const t = tasks.dispatchTask({ kind: 'ops', title: 'Gate test', payload: {} }).task;
    new TaskLifecycleService(storage.tasks).claim(t);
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
        rawInput: { CommandLine: 'rm -rf /etc/evil' },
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

    storage.approvals.create({
      id: 'appr_orphan_1',
      taskId: t.id,
      toolName: 'run_command',
      title: '[stale] old approval',
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
    assert.equal(storage.approvals.listPending().length, 1);
    const startupTasks = new TaskStoreService(storage.tasks, bus, undefined, storage.approvals);
    startupTasks.reconcileOnStartup();
    assert.equal(storage.approvals.listPending().length, 0);
    const clearedAppr = storage.approvals.getById('appr_orphan_1');
    assert.equal(clearedAppr?.status, 'denied');
    assert.equal(clearedAppr?.decisionReason, 'Cleared orphaned approval after service restart');

    gate.dispose();
    storage.close();
  });
});

test('MonitorCoordinator supports builtin:email baseline, notify, dedup, error and script JSON errors', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const ticks = [];
    const notices = [];
    const triggers = [];
    const health = [];
    let phase = 1;

    const fakeEmail = {
      listAccounts: () => [
        { id: 'acc_163', label: '163邮箱', email: 'u@163.com', provider: '163', isDefault: true, hasPassword: true },
        { id: 'acc_nopass', label: '空邮箱', email: 'empty@qq.com', provider: 'qq', isDefault: false, hasPassword: false },
      ],
      pollInbox: async (_accountId, cursor) => {
        if (phase === 4) throw new Error('IMAP auth failed');
        const base = [
          { uid: 101, folder: 'INBOX', subject: '旧邮件1', from: 'old1@test.com', to: ['u@163.com'], seen: true, hasAttachments: false },
          { uid: 102, folder: 'INBOX', subject: '旧邮件2', from: 'old2@test.com', to: ['u@163.com'], seen: false, hasAttachments: false },
        ];
        if (phase >= 2) {
          base.unshift({ uid: 103, folder: 'INBOX', subject: '重要合作询盘', from: 'boss@example.com', to: ['u@163.com'], seen: false, hasAttachments: false });
        }
        return {
          cursor: { mailboxId: 'acc_163', uidValidity: '1', throughUid: phase >= 2 ? 103 : 102 },
          baseline: !cursor, messages: cursor ? base.filter((m) => m.uid > cursor.throughUid) : [],
        };
      },
      readMessage: async () => { throw new Error('unused'); },
      sendEmail: async () => { throw new Error('unused'); },
      testAccount: async () => { throw new Error('unused'); },
    };

    const router = new EventRouter({ events: storage.events, subscriptions: storage.subscriptions, enqueueWork: () => undefined });
    storage.monitors.upsertPlan({
      id: 'p_email', slug: 'email-ops', name: 'builtin:email', platform: 'email', kind: 'builtin_email',
      target: 'builtin:email', eventType: 'email.inbound', intervalSec: 10, allowNetwork: true, nextRunAt: new Date(90_000).toISOString(),
    });
    storage.monitors.upsertPlan({
      id: 'p_script', slug: 'script-err', name: 'tools/broken.py', platform: 'web', kind: 'l2_script',
      target: 'tools/broken.py', eventType: 'monitor.change', intervalSec: 10, allowNetwork: false, nextRunAt: new Date(90_000).toISOString(),
    });
    const coordinator = new MonitorCoordinator({
      workspaceDir: ws,
      monitors: storage.monitors, subscriptions: storage.subscriptions, events: storage.events, router,
      proactiveRepo: storage.proactive, email: fakeEmail,
      sandbox: {
        async exec() {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ changed: false, errors: [{ email: 'u@163.com', error: 'missing IMAP host or credential' }] }),
            stderr: '', timedOut: false, durationMs: 15,
          };
        },
      },
      listWorkstreams: () => [
        { slug: 'email-ops', title: '双邮箱运营', status: 'active', autonomy: 'draft', monitorIntervalSec: 10, monitorNetwork: true, maxTurnsPerBurst: 2, updatedAt: new Date().toISOString() },
        { slug: 'script-err', title: '脚本异常', status: 'active', autonomy: 'full', monitorIntervalSec: 10, monitorNetwork: false, maxTurnsPerBurst: 2, updatedAt: new Date().toISOString() },
      ],
      onTriggerScheduled: () => true,
      onWakeMailWorker: (slug, summary) => { triggers.push({ slug, summary }); return true; },
      onDirectNotify: (slug, title, body) => {
        if (title.includes('巡检')) health.push({ slug, title, body });
        else notices.push({ slug, title, body });
      },
      onMonitorTick: (slug, info) => ticks.push({ slug, ...info }),
    });

    await coordinator.tick(100_000);
    assert.equal(notices.length, 0);
    assert.equal(triggers.length, 0);
    const emailTick1 = ticks.find((t) => t.slug === 'email-ops');
    assert.equal(emailTick1.ok, true);
    assert.equal(emailTick1.triggered, false);
    assert.ok(emailTick1.summary.includes('基线'));
    const scriptTick = ticks.find((t) => t.slug === 'script-err');
    assert.equal(scriptTick.ok, false);
    assert.ok(scriptTick.summary.includes('missing IMAP host or credential'));

    phase = 2;
    ticks.length = 0;
    await coordinator.tick(135_000);
    assert.equal(notices.length, 1);
    assert.ok(notices[0].title.includes('1 封新邮件'));
    assert.ok(notices[0].body.includes('重要合作询盘'));
    assert.equal(triggers.length, 1);
    assert.equal(ticks.find((t) => t.slug === 'email-ops').triggered, true);

    phase = 3;
    ticks.length = 0;
    await coordinator.tick(170_000);
    assert.equal(notices.length, 1);
    assert.equal(triggers.length, 1);
    assert.equal(ticks.find((t) => t.slug === 'email-ops').ok, true);
    assert.equal(ticks.find((t) => t.slug === 'email-ops').triggered, false);

    phase = 4;
    ticks.length = 0;
    await coordinator.tick(210_000);
    const errTick = ticks.find((t) => t.slug === 'email-ops');
    assert.equal(errTick.ok, false);
    assert.ok(errTick.summary.includes('IMAP auth failed'));
    assert.deepEqual(health.map(n => n.slug), ['script-err', 'email-ops']);
    assert.match(health[0].body, /missing IMAP host or credential/);
    assert.match(health[1].body, /IMAP auth failed/);

    storage.close();
  });
});

test('detectUpstreamBlockReply flags zero-tool auth/verification blocks without false positives', () => {
  assert.ok(detectUpstreamBlockReply('⚠ Verification Required', 0));
  assert.ok(detectUpstreamBlockReply('Verification Required\nPlease complete verification', 0));
  assert.equal(detectUpstreamBlockReply('⚠ Verification Required', 2), null);
  assert.equal(detectUpstreamBlockReply('已完成本轮文章发布，详情见产出物列表，未遇到任何阻塞。', 0), null);
});

test('decideTaskPermission requires approval even inside workstreamSandboxDir', async () => {
  await withTempDir(async (ws) => {
    const sbxRoot = path.join(ws, 'sandbox', 'workstreams', 'alpha');
    const roots = [ws];

    assert.ok(
      decideTaskPermission({
          sessionId: 's',
          toolName: 'kith_sandbox_exec',
          title: 'sandbox',
          kind: 'execute',
          rawInput: { workDir: 'sandbox/workstreams/alpha', command: 'python3 run.py', allowNetwork: true },
          options: [],
        }, { allowedWriteRoots: roots, workspaceDir: ws, cwd: sbxRoot }).reason
    );

    assert.ok(
      decideTaskPermission({
          sessionId: 's',
          toolName: 'delete_file',
          title: 'delete tmp',
          kind: 'delete',
          rawInput: { path: path.join(sbxRoot, 'tmp', 'cache.json') },
          options: [],
        }, { allowedWriteRoots: roots, workspaceDir: ws, cwd: sbxRoot }).reason
    );

    // Cross-workstream sandbox, outside delete, sensitive path, and generic task without workstreamSandboxDir STILL flag
    assert.ok(
      decideTaskPermission({
          sessionId: 's',
          toolName: 'kith_sandbox_exec',
          title: 'other sandbox',
          kind: 'execute',
          rawInput: { workDir: 'sandbox/workstreams/beta', command: 'ls', allowNetwork: false },
          options: [],
        }, { allowedWriteRoots: roots, workspaceDir: ws, cwd: sbxRoot }).reason
    );
    assert.ok(
      decideTaskPermission({
          sessionId: 's',
          toolName: 'kith_sandbox_exec',
          title: 'secret sandbox',
          kind: 'execute',
          rawInput: { workDir: 'sandbox/workstreams/alpha', command: 'cat ../../config/secrets.env', allowNetwork: false },
          options: [],
        }, { allowedWriteRoots: roots, workspaceDir: ws, cwd: sbxRoot }).reason
    );
    assert.ok(
      decideTaskPermission({
          sessionId: 's',
          toolName: 'delete_file',
          title: 'delete outside',
          kind: 'delete',
          rawInput: { path: path.join(ws, 'artifacts', 'keep.md') },
          options: [],
        }, { allowedWriteRoots: roots, workspaceDir: ws, cwd: sbxRoot }).reason
    );
    assert.ok(
      decideTaskPermission({
          sessionId: 's',
          toolName: 'kith_sandbox_exec',
          title: 'generic task sandbox',
          kind: 'execute',
          rawInput: { workDir: 'sandbox/workstreams/alpha', command: 'echo 1', allowNetwork: false },
          options: [],
        }, { allowedWriteRoots: roots, workspaceDir: ws }).reason
    );
  });
});

test('TaskLaneManager requires sandbox approval and fails the step when the request is refused', async () => {
  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const locks = new ResourceLockManager(store.locks);
    const tasks = new TaskStoreService(store.tasks, bus);
    const gate = new TaskApprovalGate(store.tasks, store.approvals, locks, { async notify() {} }, bus, ws,undefined,{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)});
    const sbxCalls = [];
    const stubSandbox = {
      name: 'stub-sbx',
      async exec(req) {
        sbxCalls.push(req);
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
    };
    const specs = createInternalToolSpecs(
      createInternalToolHandlers({
        workspaceDir: ws,
        memory: mem,
        tasks,
        sandbox: stubSandbox,
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { applyL1Skill: () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
        proactive: { listState: () => ({ items: [], topics: [] }), scheduleWakeup: () => undefined },
        loginPrompts: { request: async () => { throw new Error('unused'); } },
        authorizeToolCall: (taskId, name, input) => gate.authorizeToolCall(taskId, name, input),
      })
    );
    const mcp = new KithMcpServer(specs);
    await mcp.start();

    let nextTargetDir = 'sandbox/workstreams/alpha';
    const engine = {
      name: 'acp:worker',
      async createSession(opts) {
        const mcpCfg = opts.mcpServers[0];
        return {
          sessionId: 'sess_ws_sbx',
          async prompt() {
            const client = new Client({ name: 'ws-worker', version: '1.0.0' });
            await client.connect(new StreamableHTTPClientTransport(new URL(mcpCfg.url), {
              requestInit: { headers: { Authorization: mcpCfg.headers[0].value } },
            }));
            const out = await client.callTool({
              name: 'kith_sandbox_exec',
              arguments: { workDir: nextTargetDir, command: 'echo hi', allowNetwork: true },
            });
            await client.close();
            return { text: JSON.stringify(out), stopReason: 'end_turn', toolCalls: 1, durationMs: 10 };
          },
          async cancel() {},
          async close() {},
        };
      },
      async dispose() {},
    };

    const manager = new TaskLaneManager({
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine,
      sandbox: stubSandbox,
      workstreams: stepContext,
      capabilityServer: mcp,
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
      approvalGate: gate,
    });

    const approvals = [];
    bus.on('task.approval_needed', (ev) => approvals.push(ev));

    try {
      // 1. The owner's sandbox also waits for affirmative consent.
      const approval1 = new Promise((resolve) => {
        const off = bus.on('task.approval_needed', (ev) => { off(); resolve(ev); });
      });
      const done1P = new Promise((resolve) => {
        const off = bus.on('task.completed', (ev) => { off(); resolve(ev); });
      });
      tasks.dispatchTask({
        kind: 'workstream-step',
        title: 'Own sandbox step',
        project: 'alpha',
        payload: { project: 'alpha', autonomy: 'full', sandboxDir: 'sandbox/workstreams/alpha' },
      });
      const first = await approval1;
      assert.equal(sbxCalls.length, 0);
      await manager.resolveApproval(first.approvalId, 'approved');
      const r1 = await done1P;
      assert.equal(r1.receipt.status, 'done');
      assert.equal(approvals.length, 1);
      assert.equal(sbxCalls.length, 1);

      // 2. Accessing sibling beta sandboxDir -> MUST pause for approval
      nextTargetDir = 'sandbox/workstreams/beta';
      const appr2P = new Promise((resolve) => {
        const off = bus.on('task.approval_needed', (ev) => { off(); resolve(ev); });
      });
      const done2P = new Promise((resolve) => {
        const off = bus.on('task.completed', (ev) => { off(); resolve(ev); });
      });
      tasks.dispatchTask({
        kind: 'workstream-step',
        title: 'Cross sandbox step',
        project: 'alpha',
        forceRerun: true,
        payload: { project: 'alpha', autonomy: 'full', sandboxDir: 'sandbox/workstreams/alpha' },
      });
      const apprEv = await appr2P;
      assert.match(apprEv.title, /sandbox\/workstreams\/beta/);
      await manager.resolveApproval(apprEv.approvalId, 'denied');
      const r2 = await done2P;
      assert.equal(r2.receipt.status, 'failed');
      assert.match(r2.receipt.summary, /拒绝/);
      assert.equal(sbxCalls.length, 1);
    } finally {
      await manager.dispose();
      await mcp.stop();
      store.close();
    }
  });
});

test('buildWorkstreamWorkerPrompt promotes efficiency-first execution and sandbox paths instead of default scripting', () => {
  const prompt = buildWorkstreamWorkerPrompt('csdn-ops', { autonomy: 'full', sandboxDir: 'sandbox/workstreams/csdn-ops' });
  assert.match(prompt, /Use dedicated tools\/APIs first/);
  assert.match(prompt, /do not write the global workstream Markdown\/progress\/next step/);
  assert.match(prompt, /sandbox\/workstreams\/csdn-ops/);
  assert.match(prompt, /kith-result/);
  assert.doesNotMatch(prompt, /nextGoal|monitor_plan_save/);
  assert.equal(/write 0-token monitor scripts/i.test(prompt), false);
});

test('Clearing workstream monitor removes metadata and lastMonitor, and time-waiting skips script monitors', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const memory = new MemoryService(ws, storage.memory, bus, false);
    memory.init();
    const tasks = new TaskStoreService(storage.tasks, bus);
    const activity = new WorkstreamActivityTracker({
      eventBus: bus,
      artifacts: storage.artifacts,
      findWorkstreamByTaskId: (tid) => storage.workstreams.findSlugByTaskId(tid),
    });
    const workstreams = new WorkstreamService({
      memory,
      artifacts: storage.artifacts,
      tasks,
      proactive: { listState: () => ({ items: [], topics: [] }), scheduleWakeup: () => undefined },
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: storage.workstreams,
      monitorRepo: storage.monitors,
      subscriptionRepo: storage.subscriptions,
      eventRepo: storage.events,
      activity,
      messageRepo: storage.messages,
      eventBus: bus,
    });

    workstreams.createWorkstream({
      slug: 'ops-clean',
      title: '清理监听测试',
    });
    storage.monitors.upsertPlan({
      id: 'p_clean', slug: 'ops-clean', name: 'old-check.mjs', platform: 'web', kind: 'l2_script',
      target: 'old-check.mjs', eventType: 'monitor.change', intervalSec: 60, allowNetwork: true,
    });
    activity.recordMonitorTick('ops-clean', {
      script: 'old-check.mjs',
      ok: false,
      triggered: false,
      summary: '巡检脚本报错：fetch failed',
      durationMs: 25,
      at: new Date().toISOString(),
    });
    assert.ok(workstreams.getWorkstreamDetail('ops-clean')?.lastMonitor);

    storage.monitors.deletePlan('p_clean');
    assert.equal(workstreams.getWorkstreamDetail('ops-clean')?.lastMonitor, null);

    let execCount = 0;
    const router = new EventRouter({ events: storage.events, subscriptions: storage.subscriptions, enqueueWork: () => undefined });
    storage.monitors.upsertPlan({
      id: 'p_waiter', slug: 'time-waiter', name: 'old.mjs', platform: 'web', kind: 'l2_script',
      target: 'old.mjs', eventType: 'monitor.change', intervalSec: 60, nextRunAt: new Date(100_000).toISOString(),
    });
    const coordinator = new MonitorCoordinator({
      workspaceDir: ws,
      monitors: storage.monitors, subscriptions: storage.subscriptions, events: storage.events, router,
      proactiveRepo: storage.proactive,
      sandbox: {
        async exec() {
          execCount += 1;
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 5 };
        },
      },
      listWorkstreams: () => [{
        slug: 'time-waiter',
        title: 'Wait time',
        status: 'paused',
        autonomy: 'full',
        waitFor: 'time',
        monitorIntervalSec: 60,
        monitorNetwork: false,
        maxTurnsPerBurst: 2,
        updatedAt: new Date().toISOString(),
      }],
      onTriggerScheduled: () => true,
      onWakeMailWorker: () => true,
      onDirectNotify: () => undefined,
    });
    await coordinator.tick(200_000);
    assert.equal(execCount, 0);

    activity.dispose();
    workstreams.dispose();
    storage.close();
  });
});

test('ToastNotifier WSL helper & ProactiveEngine direct urgent notice lifecycle work safely', async () => {
  assert.equal(
    resolveToastPowershellBin('linux', {}, (p) => p.endsWith('powershell.exe')),
    '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
  );
  assert.equal(resolveToastPowershellBin('linux', { NODE_TEST_CONTEXT: 'child' }, () => true), null);
  assert.equal(resolveToastPowershellBin('linux', { KITH_DISABLE_TOAST: '1' }, () => true), null);

  const encoded = buildToastEncodedCommand('📧 收到新邮件', "内容含 '单引号' 与 $(shell)", 'urgent');
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
  assert.match(decoded, /ToastNotificationManager/);
  assert.match(decoded, /SecurityElement\]::Escape/);
  assert.match(decoded, /duration="long"/);
  assert.equal(decoded.includes('$(shell)'), false);

  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const memory = new MemoryService(ws, storage.memory, bus, false);
    memory.init();
    const proactive = new ProactiveEngine(storage.proactive, memory, { async notify() {} }, bus);
    const item = proactive.recordDirectNotice('ws:email-ops', '📧 收到 1 封新邮件', 'QQ 新邮件测试', 'urgent');
    assert.equal(item.status, 'queued');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(item.status, 'delivered');
    assert.equal(proactive.listState().items.length, 1);

    proactive.recordFeedback('ws:email-ops', 'acked', item.id);
    assert.equal(proactive.listState().items[0].status, 'acked');
    proactive.dispose();
    storage.close();
  });
});

test('formatScopedLessonsSection, outcome prompt, and TaskLaneManager inject active ws:<slug> lessons into worker prompts', async () => {
  const { formatScopedLessonsSection } = await import('../dist/runtime/workstreams/workstream-protocol.js');
  const sampleLessons = [
    { id: 'l1', scope: 'ws:x-csdn-ops', summary: 'Use visual hooks', detail: 'Include a diagram or screenshot on tweet 1.', updatedAt: '2026-12-10T10:00:00Z' },
    { id: 'l2', scope: 'ws:x-csdn-ops:ab', summary: 'Post at 09:00 UTC', detail: 'Higher impressions for dev audience.', updatedAt: '2026-12-10T11:00:00Z' },
    { id: 'l3', scope: 'ws:x-csdn-ops', summary: 'Old superseded rule', detail: 'Ignore this.', updatedAt: '2026-12-10T12:00:00Z', supersededBy: 'l1' },
    { id: 'l4', scope: 'ws:email-ops', summary: 'Other workstream', detail: 'Do not leak across scopes.', updatedAt: '2026-12-10T12:00:00Z' },
  ];
  const formatted = formatScopedLessonsSection('x-csdn-ops', sampleLessons, 6);
  assert.ok(formatted);
  assert.match(formatted, /Accumulated Workstream Lessons/);
  assert.match(formatted, /Post at 09:00 UTC/);
  assert.match(formatted, /Use visual hooks/);
  assert.equal(formatted.includes('Old superseded rule'), false);
  assert.equal(formatted.includes('Other workstream'), false);

  const workerPrompt = buildWorkstreamWorkerPrompt('x-csdn-ops', { autonomy: 'full' });
  assert.match(workerPrompt, /Scoped lessons may record concrete evidence/);
  assert.match(workerPrompt, /workstream "x-csdn-ops"/);

  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, storage.memory, bus, false);
    mem.init();
    mem.upsertLesson({ scope: 'ws:x-ops', summary: 'Ep01 low views', detail: 'Add diagram and 2 peer replies before posting.' });
    mem.upsertLesson({ scope: 'ws:other', summary: 'Unrelated lesson', detail: 'Should not appear.' });
    const tasks = new TaskStoreService(storage.tasks, bus);
    const locks = new ResourceLockManager(storage.locks);
    const gate = new TaskApprovalGate(storage.tasks, storage.approvals, locks, { async notify() {} }, bus, ws,undefined,{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:storage.localConstraints}).checkAction(i)});
    const capturedPrompts = [];
    const manager = new TaskLaneManager({
      workspaceDir: ws,
      taskRepo: storage.tasks,
      approvalRepo: storage.approvals,
      locks,
      engine: {
        name: 'stub',
        async createSession() {
          return {
            sessionId: 's_lessons',
            async setEffort() { return 'low'; },
            async prompt(text) {
              capturedPrompts.push(text);
              return { text: 'done', stopReason: 'end_turn', toolCalls: 0, durationMs: 5 };
            },
            async cancel() {},
            async close() {},
          };
        },
        async dispose() {},
      },
      sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', type: 'http', url: 'http://127.0.0.1:1/mcp' }) },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing: new BillingService(storage.usage),
      maintenance: storage.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
      approvalGate: gate,
      workstreams: stepContext,
    });

    const doneP = new Promise((resolve) => {
      const off = bus.on('task.completed', (ev) => { off(); resolve(ev); });
    });
    tasks.dispatchTask({
      kind: 'workstream-step',
      title: 'Advance X growth',
      project: 'x-ops',
      payload: { project: 'x-ops', autonomy: 'full', objective: 'Review performance and iterate' },
    });
    await doneP;
    assert.equal(capturedPrompts.length, 1);
    assert.match(capturedPrompts[0], /Ep01 low views/);
    assert.match(capturedPrompts[0], /Scoped lessons may record concrete evidence/);
    assert.equal(capturedPrompts[0].includes('Unrelated lesson'), false);

    await manager.dispose();
    storage.close();
  });
});

function storeMocks(storage) { return storage.locks; }

const stepContext = {
  getWorkContext: slug => ({ slug, title: slug, autonomy: 'full', status: 'active', platforms: [], progress: [], recentRuns: [] }),
};

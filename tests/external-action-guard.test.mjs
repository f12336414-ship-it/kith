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
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION } from '../dist/adapters/storage/sqlite-migrations.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ExternalActionGuard, computeExternalActionHash } from '../dist/runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import {
  DEFAULT_CHAT_INTERNAL_TOOLS,
  decideTaskPermission,
  isL0ChatPermissionAllowed,
} from '../dist/runtime/permissions/permission-policy.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-action-guard-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 }); } catch {}
    });
}

test('ExternalActionGuard prevents intra-task and cross-task duplicate publishes, blocks uncertain retries, and auto-reconciles', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    assert.equal(storage.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.ok(LATEST_SCHEMA_VERSION >= 5);

    const bus = new EventBus();
    const notices = [];
    const guard = new ExternalActionGuard({
      repo: storage.actions,
      eventBus: bus,
      notifier: { async notify(title, body, urgency) { notices.push({ title, body, urgency }); } },
    });
    guard.start();

    try {
      // 1. Whitespace/CRLF normalization yields identical hash
      const h1 = computeExternalActionHash({
        platform: 'X', account: '@MBene99866', actionType: 'publish',
        content: 'Hello world!\r\nSecond line.', mediaKeys: ['img_b.png', 'img_a.png'],
      });
      const h2 = computeExternalActionHash({
        platform: 'x', account: '@mbene99866', actionType: 'PUBLISH',
        content: 'Hello   world!\nSecond line. ', mediaKeys: ['img_a.png', 'img_b.png'],
      });
      assert.equal(h1, h2);

      // 2. Intra-task duplicate publish is blocked while reserved, then blocked forever once confirmed
      const r1 = guard.reserve({
        platform: 'x', account: '@MBene99866', actionType: 'publish',
        title: 'Ep03 Post', content: 'Why Kith isolates lanes', mediaKeys: ['ep03.png'],
        taskId: 't_x1', scopeId: 'ws:social-ops',
      });
      assert.equal(r1.allowed, true);
      assert.equal(r1.status, 'reserved');
      assert.ok(r1.actionId);

      const owner = { taskId: 't_x1', scopeId: 'ws:social-ops' };
      const release = { actionId: r1.actionId, status: 'failed_safe' };
      assert.equal(guard.finish(release, { ...owner, taskId: 't_x2' }).updated, false);
      assert.equal(guard.finish(release, { ...owner, scopeId: 'main' }).updated, false);
      const dupWhileReserved = guard.reserve({
        platform: 'x', account: '@MBene99866', actionType: 'publish',
        title: 'Ep03 Post', content: 'Why  Kith  isolates  lanes', mediaKeys: ['ep03.png'],
        taskId: 't_x1', scopeId: 'ws:social-ops',
      });
      assert.equal(dupWhileReserved.allowed, false);
      assert.equal(dupWhileReserved.status, 'reserved');

      const fin1 = guard.finish({
        actionId: r1.actionId,
        status: 'confirmed',
        externalId: '200123456',
        externalUrl: 'https://x.com/MBene99866/status/200123456',
      }, {taskId:'t_x1',scopeId:'ws:social-ops'}, 'reserved', 'adapter');
      assert.equal(fin1.updated, true);
      assert.equal(fin1.action?.status, 'confirmed');
      assert.equal(guard.finish(release, owner, 'reserved', 'adapter').updated, false);
      assert.equal(guard.finish({ actionId: r1.actionId, status: 'confirmed', externalId: '200123456' }, owner, 'reserved', 'adapter').updated, true);
      assert.equal(guard.finish({ actionId: r1.actionId, status: 'confirmed', externalId: 'other' }, owner, 'reserved', 'adapter').updated, false);

      const dupAfterConfirmed = guard.reserve({
        platform: 'x', account: '@MBene99866', actionType: 'publish',
        title: 'Ep03 Post', content: 'Why Kith isolates lanes', mediaKeys: ['ep03.png'],
        taskId: 't_x2', scopeId: 'ws:social-ops',
      });
      assert.equal(dupAfterConfirmed.allowed, false);
      assert.equal(dupAfterConfirmed.status, 'confirmed');
      assert.equal(dupAfterConfirmed.existing?.externalUrl, 'https://x.com/MBene99866/status/200123456');

      // 3. Uncertain outcome blocks blind retry and notifies user; verified failed_safe allows retry
      const rUnc = guard.reserve({
        platform: 'csdn', account: 'm0_59392335', actionType: 'publish',
        title: 'Ep03', content: 'CSDN draft body', taskId: 't_csdn1',
      });
      assert.equal(rUnc.allowed, true);
      guard.finish({ actionId: rUnc.actionId, status: 'uncertain', note: '5s check timed out' }, {taskId:'t_csdn1',scopeId:'main'});
      assert.equal(notices.length, 1);
      assert.equal(notices[0].urgency, 'urgent');

      const retryUncertain = guard.reserve({
        platform: 'csdn', account: 'm0_59392335', actionType: 'publish',
        title: 'Ep03', content: 'CSDN draft body', taskId: 't_csdn1',
      });
      assert.equal(retryUncertain.allowed, false);
      assert.equal(retryUncertain.status, 'uncertain');

      const review = { taskId: 't_review', scopeId: 'main' };
      const clear = { actionId: rUnc.actionId, status: 'failed_safe' };
      assert.equal(guard.reconcileByUser(clear, review).updated, false);
      assert.equal(guard.reconcileByUser({ ...clear, note: 'verified' }, owner).updated, false);
      // Reconciled failed_safe releases the lock for retry
      assert.equal(guard.reconcileByUser({ actionId: rUnc.actionId, status: 'failed_safe', note: 'Verified absent on CSDN' }, {taskId:'t_review',scopeId:'main'}).updated, true);
      const retrySafe = guard.reserve({
        platform: 'csdn', account: 'm0_59392335', actionType: 'publish',
        title: 'Ep03', content: 'CSDN draft body', taskId: 't_csdn2',
      });
      assert.equal(retrySafe.allowed, true);

      // 4. Task completion auto-transitions lingering reserved actions to uncertain + notifies
      bus.emit('task.completed', {
        receipt: { taskId: 't_csdn2', status: 'done', summary: 'Forgot finish call', finishedAt: new Date().toISOString() },
      });
      assert.equal(notices.length, 2);
      assert.equal(guard.list({ platform: 'csdn', status: 'uncertain' }).actions.length, 1);

      // 5. Startup reconciliation catches orphaned reserved rows from crashes
      const orphan = guard.reserve({
        platform: 'cnblogs', account: 'smilexmr', actionType: 'publish',
        content: 'Ep04 cnblogs', taskId: 't_crash',
      });
      assert.equal(orphan.allowed, true);
      const recovered = guard.reconcileOnStartup();
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].status, 'uncertain');
    } finally {
      guard.dispose();
      storage.close();
    }
  });
});

test('kith_send_email hard-enforces ExternalActionGuard, L0 isolates action tools, and Task MCP exposes ledger tools', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, storage.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(storage.tasks, bus, undefined, storage.workstreams);
    const guard = new ExternalActionGuard({ repo: storage.actions, mailMandates: storage.mailMandates, eventBus: bus });
    guard.start();

    let smtpCalls = 0;
    let shouldFailTransport = false;
    const fakeEmail = {
      senderIdentity: () => ({id:'acc1', email:'u@163.com'}),
      listAccounts: () => [{ id: 'acc1', label: '163', email: 'u@163.com', provider: '163', isDefault: true, hasPassword: true }],
      listMessages: async () => { throw new Error('unused'); },
      readMessage: async () => { throw new Error('unused'); },
      sendEmail: async (input) => {
        smtpCalls += 1;
        if (shouldFailTransport) throw new Error('SMTP connection reset');
        return { ok: true, messageId: `msg_${smtpCalls}`, accountId: input.account, from: 'u@163.com', to: input.to, accepted: input.to, rejected: [] };
      },
      testAccount: async () => { throw new Error('unused'); },
    };

    const m = storage.mailMandates.issue({ scopeId: 'main', accountId: 'acc1', sender: 'u@163.com', recipients: ['boss@example.com'],
      weekdays: [1,2,3,4,5,6,7], startMinute: 0, endMinute: 1440, timeZone: 'UTC', dailyLimit: 10, expiresAt: new Date(Date.now()+86400000).toISOString() }, 'owner:integration');
    const task = tasks.dispatchTask({ kind: 'ops', title: 'Email guard test', payload: { mailRequest: { mandateId: m.id, recipients: m.recipients } } }).task;
    const claimed = new TaskLifecycleService(storage.tasks).claim(task);
    const gate = new TaskApprovalGate(storage.tasks, storage.approvals, new ResourceLockManager(storage.locks), {notify: async()=>{}},
      bus, ws, undefined, { senderIdentity: fakeEmail.senderIdentity, mailMandates: storage.mailMandates, checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:storage.localConstraints}).checkAction(i) });
    const active = {task: claimed.task, attemptId: claimed.attempt.id, traceEvents:[],resourceKeys:[],signal:new AbortController().signal,onLocksReleased(){}};
    gate.bindActiveTaskLookup(id=>id===task.id?active:undefined);
    const specs = createInternalToolSpecs(
      createInternalToolHandlers({
        workspaceDir: ws,
        memory: mem,
        tasks,
        cancelTask: async () => ({ cancelled: false, task: null }),
        sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { applyL1Skill: () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
        proactive: { scheduleWakeup: () => undefined },
        loginPrompts: { request: async () => { throw new Error('unused'); } },
        email: fakeEmail,
        actionGuard: guard,
        authorizeToolCall: gate.authorizeToolCall.bind(gate),
      })
    );

    const mcp = new KithMcpServer(specs);
    await mcp.start();

    try {
      const taskCfg = mcp.getMcpServerConfig('task', { taskId: task.id });
      const chatCfg = mcp.getMcpServerConfig('chat');

      // Chat MCP exposes kith_action_list, excludes kith_action_reserve/finish
      const chatClient = new Client({ name: 'chat-c', version: '1.0.0' });
      await chatClient.connect(new StreamableHTTPClientTransport(new URL(chatCfg.url), {
        requestInit: { headers: { Authorization: chatCfg.headers[0].value } },
      }));
      const chatNames = (await chatClient.listTools()).tools.map((t) => t.name);
      assert.equal(chatNames.includes('kith_action_list'), true);
      assert.equal(chatNames.includes('kith_action_reserve'), false);
      assert.equal(chatNames.includes('kith_action_finish'), false);
      await chatClient.close();

      // Permission policy matches MCP isolation
      assert.equal(isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_action_list', title: 'list', kind: 'read', options: [] }, DEFAULT_CHAT_INTERNAL_TOOLS), true);
      assert.equal(isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_action_reserve', title: 'res', kind: 'other', options: [] }, DEFAULT_CHAT_INTERNAL_TOOLS), false);
      assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_action_reserve', title: 'res', kind: 'other', options: [] }).decision, 'ask');
      assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_action_finish', title: 'fin', kind: 'other', options: [] }).reason, null);

      // Task MCP kith_send_email physically executes once & blocks duplicate
      const taskClient = new Client({ name: 'task-c', version: '1.0.0' });
      await taskClient.connect(new StreamableHTTPClientTransport(new URL(taskCfg.url), {
        requestInit: { headers: { Authorization: taskCfg.headers[0].value } },
      }));
      const r1 = await taskClient.callTool({
        name: 'kith_send_email',
        arguments: { to: ['boss@example.com'], subject: 'Weekly Report', text: 'All green.' },
      });
      assert.equal(r1.isError ?? false, false);
      assert.equal(smtpCalls, 1);

      const r2 = await taskClient.callTool({
        name: 'kith_send_email',
        arguments: { to: ['boss@example.com'], subject: 'Weekly Report', text: 'All green.' },
      });
      assert.equal(r2.isError, true);
      assert.equal(smtpCalls, 1, 'Duplicate email must be blocked before calling SMTP');

      // Transport failure marks uncertain and blocks blind retry
      shouldFailTransport = true;
      const rErr = await taskClient.callTool({
        name: 'kith_send_email',
        arguments: { to: ['boss@example.com'], subject: 'Second Email', text: 'Attempt 1' },
      });
      assert.equal(rErr.isError, true);
      shouldFailTransport = false;
      const rRetry = await taskClient.callTool({
        name: 'kith_send_email',
        arguments: { to: ['boss@example.com'], subject: 'Second Email', text: 'Attempt 1' },
      });
      assert.equal(rRetry.isError, true);
      assert.equal(smtpCalls, 2, 'Uncertain SMTP error must block automatic re-send');
      await taskClient.close();
    } finally {
      await mcp.stop();
      gate.dispose();
      guard.dispose();
      storage.close();
    }
  });
});

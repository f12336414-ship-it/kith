import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { QqBotChannel } from '../dist/adapters/channels/qqbot-channel.js';
import { WeixinChannel } from '../dist/adapters/channels/weixin-channel.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { formatApprovalNotification } from '../dist/runtime/permissions/approval-title.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { createChatNoticeRecorder, createImApprovalHandler, parseImApprovalReply } from '../dist/runtime/permissions/im-approval-reply.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { DEFAULT_CHAT_INTERNAL_TOOLS, decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-imappr-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

test('kith_action_reconcile asks for manual confirmation and unlocking in task lane, stays blocked in chat lane, and reconciles uncertain records safely', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const mem = new MemoryService(ws, store.memory, bus, false);
      mem.init();
      const tasks = new TaskStoreService(store.tasks, bus);
      const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
      const guard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });

      // Policy check: task lane asks; chat lane blocks.
      const taskPerm = decideTaskPermission({ sessionId: 's', toolName: 'kith_action_reconcile', title: 'reconcile', kind: 'other', options: [] });
      assert.equal(taskPerm.decision, 'ask');
      assert.ok(taskPerm.reason);
      assert.equal(isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_action_reconcile', title: 'reconcile', kind: 'read', options: [] }, DEFAULT_CHAT_INTERNAL_TOOLS), false);

      let promptCount = 0;
      const handlers = createInternalToolHandlers({
        workspaceDir: ws,
        memory: mem,
        tasks,
        cancelTask: async () => ({ cancelled: false, task: null }),
        sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { applyL1Skill: () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
        proactive,
        loginPrompts: { request: async () => { throw new Error('unused'); } },
        actionGuard: guard,
        authorizeToolCall: async (_taskId, name, rawInput) => {
          const d = decideTaskPermission({ sessionId: 't', toolName: name, title: name, kind: 'other', rawInput, options: [] }).decision;
          if (d === 'ask') promptCount += 1;
          return { approved: d === 'allow' || d === 'ask' };
        },
      });

      const resv1 = guard.reserve({ platform: 'csdn', account: 'm0_1', actionType: 'publish', title: 'Ep04', content: 'body 1', taskId: 't1', scopeId: 'ws:blog-ops' });
      const resv2 = guard.reserve({ platform: 'csdn', account: 'm0_1', actionType: 'publish', title: 'Ep05', content: 'body 2', taskId: 't1', scopeId: 'ws:blog-ops' });
      guard.reconcileTaskEnd('t1');

      const tRec = tasks.dispatchTask({ kind: 'workstream-step', title: 'Reconcile', project: 'blog-ops', payload: { project: 'blog-ops' } }).task;
      const rOk = await handlers.actionReconcile({
        actionId: resv1.actionId, status: 'confirmed', note: 'Verified live CSDN article 172380473',
        externalUrl: 'https://blog.csdn.net/m0_59392335/article/details/172380473',
      }, { lane: 'task', taskId: tRec.id, scopeId: 'ws:blog-ops' });
      assert.equal(rOk.updated, true);
      assert.equal(rOk.action.status, 'confirmed');
      assert.equal(promptCount, 1);

      const rSafe = await handlers.actionReconcile({
        actionId: resv2.actionId, status: 'failed_safe', note: 'Verified article absent from draft & published lists',
      }, { lane: 'task', taskId: tRec.id, scopeId: 'ws:blog-ops' });
      assert.equal(promptCount, 2);
      assert.equal(rSafe.updated, true);
      assert.equal(rSafe.action.status, 'failed_safe');

      // Empty note or wrong scope still rejected
      await assert.rejects(handlers.actionReconcile({ actionId: resv1.actionId, status: 'confirmed', note: '   ' }, { lane: 'task', taskId: tRec.id, scopeId: 'ws:blog-ops' }), /有效依据/);
      const resvOther = guard.reserve({ platform: 'x', account: '@a', actionType: 'publish', content: 'x', taskId: 't2', scopeId: 'ws:social-ops' });
      guard.reconcileTaskEnd('t2');
      const rCross = await handlers.actionReconcile({ actionId: resvOther.actionId, status: 'confirmed', note: 'ok' }, { lane: 'task', taskId: tRec.id, scopeId: 'ws:blog-ops' });
      assert.equal(rCross.updated, false);
    } finally { store.close(); }
  });
});

test('Approval notifications never truncate IDs/instructions, persist into main chat history, and invalidate scope', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const locks = new ResourceLockManager(store.locks);
      const sent = [];
      const invalidated = [];
      const recorder = createChatNoticeRecorder(store.messages, (s) => invalidated.push(s));
      const gate = new TaskApprovalGate(
        store.tasks, store.approvals, locks,
        { async notify(title, body, urgency) { sent.push({ title, body, urgency }); } },
        bus, ws, undefined, { recordChatNotice: recorder, checkMemoryConstraint:()=>null }
      );
      const t = new TaskStoreService(store.tasks, bus).dispatchTask({
        kind: 'workstream-step',
        title: '非常非常长的多平台运维发布核验任务标题，用于验证即便前置标题和URL特别长，也不会把审批编号与回复指令截断掉 https://example.com/' + 'a'.repeat(160),
        payload: { sandboxCommand: 'echo hi && rm -rf /tmp/nonexistent-safe-demo' },
      }).task;
      new TaskLifecycleService(store.tasks).claim(t);

      const longBody = formatApprovalNotification('appr_test9999', t.title, '操作摘要 '.repeat(80));
      assert.match(longBody, /审批编号：appr_test9999/);
      assert.match(longBody, /核对完整|权限中心|网页|Web/i);

      let approvalId = null;
      const off = bus.on('task.approval_needed', (ev) => { approvalId = ev.approvalId; });
      const permPromise = gate.requestPermission(t, ['ws:demo'], {
        sessionId: t.id, toolName: 'kith_sandbox_exec', title: 'kith_sandbox_exec',
        kind: 'execute', rawInput: { workDir: ws, command: 'curl https://example.com/' + 'z'.repeat(300) },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
      }, [], () => {}, [ws]);
      await delay(30);
      off();

      assert.ok(approvalId);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].urgency, 'urgent');
      assert.ok(sent[0].body.includes(`审批编号：${approvalId}`));
      assert.match(sent[0].body, /核对完整|权限中心|网页|Web/i);

      const msgs = store.messages.listRecent(10, 'main');
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].role, 'system');
      assert.ok(msgs[0].content.includes(approvalId));
      assert.deepEqual(invalidated, ['main']);

      gate.resolve(approvalId, 'approved', 'test done');
      const decision = await permPromise;
      assert.equal(decision.outcome, 'selected');
    } finally { store.close(); }
  });
});

test('IM approval handler & QqBotChannel intercept 确认/拒绝 cleanly without leaking into normal chat', async () => {
  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const bus = new EventBus();
      const tasks = new TaskStoreService(store.tasks, bus);
      const t1 = tasks.dispatchTask({ kind: 'ops', title: 'Task 1', payload: {} }).task;
      const resolvedCalls = [];
      const chatMsgs = [];
      const handler = createImApprovalHandler({
        listPending: () => store.approvals.listPending(),
        resolveApproval: async (id, decision, reason) => {
          resolvedCalls.push({ id, decision, reason });
          return store.approvals.resolve(id, decision, reason);
        },
        recordChatNotice: createChatNoticeRecorder(store.messages),
      });

      assert.deepEqual(parseImApprovalReply('确认'), { decision: 'approved' });
      assert.deepEqual(parseImApprovalReply('拒绝 appr_abc123'), { decision: 'denied', approvalId: 'appr_abc123' });
      assert.equal(parseImApprovalReply('确认一下昨天发送的内容'), null);

      // Build QqBotChannel with webhook mode to test real handleDispatch -> sendMessage vs tryHandleApproval routing
      const sentQqReplies = [];
      const qq = new QqBotChannel({
        settings: {
          get: () => ({
            im: { qqBot: { enabled: true, mode: 'webhook', appId: 'app1', appSecretName: 'S', sandbox: false, allowedOpenIds: ['USER_1'], allowGroupAt: true, notifyEnabled: true } },
          }),
          update: () => {},
        },
        secrets: { get: () => 'secret_123456', set: () => {}, remove: () => {} },
        sendMessage: async (text) => { chatMsgs.push(text); return { messageId: 'm1', reply: `chat:${text}` }; },
        stopActive: async () => ({ stopped: false }),
        tryHandleApproval: handler,
        fetchImpl: async (url, init) => {
          if (String(url).includes('getAppAccessToken')) {
            return new Response(JSON.stringify({ access_token: 'tok', expires_in: 7200 }), { status: 200 });
          }
          sentQqReplies.push(JSON.parse(String(init.body)).content);
          return new Response(JSON.stringify({ id: 'out_1' }), { status: 200 });
        },
      });

      const dispatchQq = async (id, content) => qq.handleDispatch?.('C2C_MESSAGE_CREATE', { id, author: { user_openid: 'USER_1' }, content }, `ev_${id}`);
      // Private method test via public handleWebhook or check fallback: invoke private method cleanly via JS property for unit speed
      await qq['handleDispatch']('C2C_MESSAGE_CREATE', { id: 'm_no_pending', author: { user_openid: 'USER_1' }, content: '确认' }, 'e0');
      await delay(30);
      assert.deepEqual(chatMsgs, ['确认'], 'No pending approval -> falls through to chat');

      // A digest intentionally omits body/Bcc: IM confirmation cannot authorize an email.
      store.approvals.create({ id: 'appr_one1', taskId: t1.id, toolName: 'kith_send_email', title: '发送邮件 A', status: 'pending', createdAt: new Date().toISOString() });
      await qq['handleDispatch']('C2C_MESSAGE_CREATE', { id: 'm_one', author: { user_openid: 'USER_1' }, content: '确认' }, 'e1');
      await delay(30);
      assert.equal(chatMsgs.length, 1, 'Pending approval reply must NOT enter sendMessage chat');
      assert.equal(resolvedCalls.length,0);
      assert.match(sentQqReplies.at(-1),/核对完整/);
      assert.equal(store.approvals.listPending()[0].id,'appr_one1');
      await dispatchQq('m_deny_mail','拒绝 appr_one1');
      await delay(30);
      assert.equal(resolvedCalls.length, 1);
      assert.deepEqual(resolvedCalls[0], { id: 'appr_one1', decision: 'denied', reason: 'IM 回复处理' });
      assert.match(sentQqReplies.at(-1), /appr_one1/);
      assert.ok(store.messages.listRecent(5, 'main').some((m) => m.content.includes('[IM 审批已处理]') && m.content.includes('appr_one1')));

      // Now 2 pending approvals -> bare "确认" asks to specify ID; "拒绝 appr_two2" resolves only appr_two2
      store.approvals.create({ id: 'appr_two1', taskId: t1.id, toolName: 'kith_send_email', title: '操作 1', status: 'pending', createdAt: '2026-12-14T01:00:00Z' });
      store.approvals.create({ id: 'appr_two2', taskId: t1.id, toolName: 'kith_sandbox_exec', title: '操作 2', status: 'pending', createdAt: '2026-12-14T01:01:00Z' });
      await qq['handleDispatch']('C2C_MESSAGE_CREATE', { id: 'm_ambig', author: { user_openid: 'USER_1' }, content: '确认' }, 'e2');
      await delay(30);
      assert.equal(resolvedCalls.length, 1, 'Multiple pending approvals must ask user to specify ID');
      assert.match(sentQqReplies.at(-1), /appr_two1/);
      assert.match(sentQqReplies.at(-1), /appr_two2/);

      await dispatchQq('m_nonmail_confirm','确认 appr_two2');
      await delay(30);
      assert.equal(resolvedCalls.length,1,'non-mail summary never approves either');
      assert.match(sentQqReplies.at(-1),/核对完整|权限中心|网页|Web/i);
      await qq['handleDispatch']('C2C_MESSAGE_CREATE', { id: 'm_spec', author: { user_openid: 'USER_1' }, content: '拒绝 appr_two2' }, 'e3');
      await delay(30);
      assert.equal(resolvedCalls.length, 2);
      assert.deepEqual(resolvedCalls[1], { id: 'appr_two2', decision: 'denied', reason: 'IM 回复处理' });
      assert.equal(store.approvals.listPending().map((a) => a.id).join(','), 'appr_two1');

      // Also verify WeixinChannel helper type compiles cleanly
      assert.equal(typeof WeixinChannel, 'function');
    } finally { store.close(); }
  });
});

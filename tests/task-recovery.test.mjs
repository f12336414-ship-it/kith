import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { until } from './wait-for.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { canonicalPath } from '../dist/adapters/storage/canonical-path.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { EmailService } from '../dist/adapters/email/email-service.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { inferWorkstreamMcpTags } from '../dist/runtime/workstreams/workstream-protocol.js';
import { ExternalMcpManager } from '../dist/adapters/capabilities/mcp-manager.js';
import { taskResources } from '../dist/runtime/tasks/task-resources.js';

const reply = (text, stopReason = 'end_turn') => ({ text, stopReason, toolCalls: 0, durationMs: 1 });

function managerFor(t, prompt, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-lane-'));
  const ws = path.join(root, 'workspace');
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const locks = new ResourceLockManager(store.locks, options.ttl ?? 5000);
  const bus = new EventBus();
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
  const calls = [];
  const sandboxCalls = [];
  const manager = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
    workstreams: options.workstreams, listTaskActions: taskId => store.actions.listRecent({ taskId }),
    approvalGate: options.makeGate?.(store, locks, bus, ws), workspaceDir: ws, taskRepo: store.tasks, approvalRepo: store.approvals, locks,
    canonicalizePath: canonicalPath,
    engine: { name: 'model-provider:demo', async createSession(request) {
      calls.push(request.taskId);
      return {
        sessionId: request.taskId, prompt: (text, cb) => prompt(request, text, cb),
        cancel: async () => {}, close: options.close ?? (async () => {}),
      };
    } },
    sandbox: { name: 'fake', exec: async (req) => {
      sandboxCalls.push(req);
      return { stdout: 'OK', stderr: '', timedOut: false, exitCode: 0 };
    } },
    capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core' }) },
    externalMcps: options.mcps ?? { getServersForLane: () => [], listConfigs: () => [] }, skills: { readSkill: () => null },
    memory: { upsertLesson() {}, listLessons: () => [], readCore: () => '' }, billing: { record() {} },
    maintenance: { ...store.maintenance, ...options.maintenance }, notifier: { notify: async () => {} }, eventBus: bus,
  });
  t.after(async () => {
    await manager.dispose();
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  });
  const dispatch = (title, payload = {}, extra = {}) => tasks.dispatchTask({
    kind: 'ops', title, queueProfile: 'heavy', resourceKeys: ['exclusive'], payload, ...extra,
  }).task;
  return { manager, tasks, store, bus, calls, dispatch, sandboxCalls, root, ws };
}

test('Emergency stop cancels the backlog before the active task frees its slot', async (t) => {
  const { manager, store, calls, dispatch } = managerFor(t, async () => new Promise(() => {}));
  const one = dispatch('first');
  const two = dispatch('second');
  await until(() => calls.length === 1);
  assert.equal(await manager.emergencyStopAll(), 2);
  assert.deepEqual(calls, [one.id]);
  assert.equal(store.tasks.getById(two.id).status, 'cancelled');
  assert.deepEqual(store.locks.listActive(), []);
  assert.deepEqual(store.tasks.listPendingDeliveries(), []);
});

test('A worker never reports success after cancellation, truncated output, repeated blank replies', async (t) => {
  let blanks = 0;
  const { store, dispatch } = managerFor(t, async (_opts, txt, cb) => {
    if (txt.includes('truncated')) return reply('partial', 'max_tokens');
    if (txt.includes('cancelled')) return reply('partial', 'cancelled');
    blanks++;
    return reply('');
  });
  for (const title of ['truncated', 'cancelled', 'blank']) {
    const task = dispatch(title, { maxToolSteps: 10 });
    await until(() => store.tasks.getById(task.id).receipt, title);
    const receipt = store.tasks.getById(task.id).receipt;
    assert.equal(receipt.status, 'failed', title);
  }
  assert.equal(blanks, 2);
});

test('Expired startup leases trigger the scheduler, live leases renew, and a failed trace cannot stall the next task', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
  const release = Promise.withResolvers();
  const { store, calls, dispatch, manager } = managerFor(t, async (_opts, txt) => {
    if (txt.includes('holder')) await release.promise;
    return reply('ok');
  }, {
    ttl: 120,
    maintenance: { offloadArtifact() { throw new Error('simulated trace write failure'); } },
  });
  store.locks.acquireBatch('previous-process', ['exclusive'], 120);
  const holder = dispatch('holder');
  manager.kick();
  assert.equal(calls.length, 0);
  t.mock.timers.tick(120);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [holder.id], 'queued task not started after stale lock expired');
  const firstDeadline = Date.parse(store.locks.listActive()[0].leaseExpiresAt);
  for (let i = 0; i < 9; i++) t.mock.timers.tick(40);
  assert.ok(Date.now() > firstDeadline);
  assert.ok(Date.parse(store.locks.listActive()[0].leaseExpiresAt) > Date.now());
  assert.equal(store.locks.acquireBatch('other', ['exclusive'], 1000).acquired, false);
  // A cleanup during a delayed heartbeat must not permanently lose the lease.
  store.locks.releaseTaskLocks(holder.id);
  t.mock.timers.tick(40);
  assert.equal(store.locks.listActive()[0].ownerTaskId, holder.id);
  const follower = dispatch('follower');
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.tasks.getById(follower.id).status, 'done');
  assert.deepEqual(calls, [holder.id, follower.id]);
  assert.equal(store.locks.listActive().length, 0);
});

test('An approved sandbox run is marked before execution. System probes cannot run on denial or become chat replies', async (t) => {
  const { manager, store, ws, sandboxCalls, dispatch } = managerFor(t, async () => reply('wrong worker'));
  const task = dispatch('sandbox request', { sandboxCommand: 'echo hi' });
  assert.equal(task.sideEffect, true);
  const approval = () => store.approvals.listPending()[0];
  await until(approval);
  assert.equal(sandboxCalls.length, 0);
  await manager.resolveApproval(approval().id, 'approved');
  await until(() => store.tasks.getById(task.id).receipt);
  assert.equal(store.tasks.getById(task.id).effectStarted, true);
  assert.equal(sandboxCalls.length, 1);
  const probe = manager.runSystemSandbox({ workDir: ws, command: 'echo doctor' }, 'doctor');
  await until(approval);
  const denied = assert.rejects(probe, /denied/i);
  await manager.resolveApproval(approval().id, 'denied');
  await denied;
  assert.equal(sandboxCalls.length, 1);
  assert.deepEqual(store.tasks.listPendingDeliveries().map(row => row.receipt.taskId), [task.id]);
});

test('Email approval is bound to one task and exact content, and cannot be consumed twice', async (t) => {
  let actualSends = 0;
  const { store, manager, dispatch, ws } = managerFor(t, async (opts) => {
    const gate = manager.getApprovalGate();
    const handlers = createInternalToolHandlers({
      workspaceDir: ws, authorizeToolCall: (id, name, input) => gate.authorizeToolCall(id, name, input),
      tasks: { inspectTask: id => store.tasks.getById(id) },
      actionGuard: new ExternalActionGuard({ repo: store.actions, mailMandates: store.mailMandates, eventBus: new EventBus() }),
      email: { senderIdentity:()=>({id:'test',email:'mail@example.com'}), sendEmail: async input => ({ok:true,accountId:input.account,
        from:'mail@example.com',accepted:input.to,to:input.to,rejected:[],messageId:'receipt-'+ ++actualSends}) },
    });
    const input = { to: ['test@example.invalid'], subject: 'approved', text: 'first draft' };
    const ctx = { lane: 'task', taskId: opts.taskId };
    const decision = await opts.onPermission({ sessionId: 's', toolName: 'kith_send_email', kind: 'other', title: 'send',
      rawInput: input, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] });
    assert.equal(decision.optionId, 'yes');
    await assert.rejects(handlers.emailSend({ ...input, text: 'different draft' }, ctx), /denied/);
    await handlers.emailSend(input, ctx);
    await assert.rejects(handlers.emailSend(input, ctx), /denied/);
    return reply('ok');
  }, { makeGate: (s,locks,bus,dir)=>new TaskApprovalGate(s.tasks,s.approvals,locks,{notify:async()=>{}},bus,dir,undefined,
    {senderIdentity:()=>({id:'test',email:'mail@example.com'}),mailMandates:s.mailMandates,checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:s.localConstraints}).checkAction(i)}) });
  const task = dispatch('send');
  for (const decision of ['approved','denied','denied']) {
    await until(() => store.approvals.listPending().length, 'missing approval ' + decision);
    await manager.resolveApproval(store.approvals.listPending()[0].id, decision);
  }
  await until(() => store.tasks.getById(task.id).receipt);
  assert.equal(store.tasks.getById(task.id).receipt.status, 'done');
  assert.equal(actualSends, 1);
  assert.equal(store.tasks.getById(task.id).effectStarted, true);
});

test('Artifact and task path checks reject real filesystem aliases outside the workspace', (t) => {
  const { root, store, ws } = managerFor(t, async () => reply('unused'));
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'sample.txt'), 'fixture');
  const sample = store.artifacts.offloadArtifact('test', 'name.txt', 'a');
  const link = path.join(path.dirname(path.join(ws, sample)), 'linked.txt');
  fs.linkSync(path.join(outside, 'sample.txt'), link);
  assert.equal(store.artifacts.readArtifact(path.relative(ws, link)), null);
  assert.throws(() => store.artifacts.offloadArtifact('test', 'linked.txt', 'changed'), /Unsafe artifact/);
  assert.equal(fs.readFileSync(path.join(outside, 'sample.txt'), 'utf8'), 'fixture');
  const junction = path.join(ws, 'artifacts', 'alias');
  fs.mkdirSync(path.dirname(junction), { recursive: true });
  fs.symlinkSync(outside, junction, 'junction');
  assert.equal(store.artifacts.readArtifactBinary('artifacts/alias/sample.txt'), null);
  assert.equal(store.maintenance.readArtifact('artifacts/alias/sample.txt'), null);
  const req = { sessionId: 's', rawInput: { path: path.join(junction, 'child', 'new.txt') }, options: [] };
  assert.ok(decideTaskPermission({ ...req, title: 'write', kind: 'edit', toolName: 'edit_file' }, { allowedWriteRoots: [ws], workspaceDir: ws, cwd: ws, canonicalizePath: canonicalPath }).reason);
  assert.equal(isL0ChatPermissionAllowed({ ...req, title: 'read', kind: 'read', toolName: 'read_file' }, undefined, undefined, [ws], ws, canonicalPath), false);
});

test('MCP and HTTP cancellation wait for cleanup and self-cancellation never joins itself', async t => {
  for (const origin of ['mcp', 'http', 'self']) {
    const started = Promise.withResolvers();
    const close = Promise.withResolvers();
    const { manager, tasks, dispatch, store } = managerFor(t, async () => {
      started.resolve();
      return new Promise(() => {});
    }, { close: () => close.promise });
    const handlers = createInternalToolHandlers({ tasks, isVerifiedCoordinatorTurn:()=>true,cancelTask: (id, caller) => manager.cancelTask(id, caller) });
    const item = dispatch('cancel ' + origin);
    await started.promise;
    const response = origin === 'http' ? manager.cancelTask(item.id)
      : handlers.cancelTask(item.id, origin === 'self' ? { lane:'task',taskId:item.id } : {lane:'chat'});
    try {
      const first = await Promise.race([response, delay(50, 'waiting')]);
      if (origin === 'self') assert.equal(first.cleanupPending, true);
      else assert.equal(first, 'waiting');
      assert.equal(store.locks.listActive().length, 1);
    } finally { close.resolve(); }
    assert.equal((await response).cancelled, true);
    if (origin === 'self') await until(() => !store.locks.listActive().length);
    assert.equal(store.locks.listActive().length, 0);
    assert.equal((await handlers.cancelTask(item.id,{lane:'chat'})).cancelled, false);
  }
});

test('Sandbox tasks use the configured timeout by default and need no model, skills or chat service', async () => {
  const { executeSandboxTask } = await import('../dist/runtime/tasks/sandbox-executor.js');
  const requests = [];
  const approvals = [];
  const deps = {
    workspaceDir: process.cwd(), taskRepo: { updateCheckpoint() {} }, billing: { record() {} },
    maintenance: { offloadArtifact: () => assert.fail('unexpected artifact') }, eventBus: new EventBus(),
    gate: { getTaskSignal:()=>new AbortController().signal,authorizeToolCall: async (id, tool, request) => {
      assert.equal(tool, 'kith_sandbox_exec');
      approvals.push(request);
      return { approved: true };
    } },
    sandbox: { name: 'local', exec: async request => {
      requests.push(request);
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    } },
  };
  for (const timeoutMs of [undefined, 14500]) {
    const attempt = { task: { id: 'fake', title: 'Sandbox', kind: 'test' }, controller: new AbortController(), traceEvents: [] };
    const outcome = await executeSandboxTask(deps, attempt, { sandboxCommand: 'echo ok', timeoutMs });
    assert.equal(outcome.ok, true);
    assert.equal(approvals.at(-1).timeoutMs, timeoutMs);
    assert.equal(requests.at(-1).timeoutMs, timeoutMs);
  }
  assert.equal(requests.length, 2);
  deps.gate.getTaskSignal=()=>undefined;
  await assert.rejects(executeSandboxTask(deps,{task:{id:'stale',title:'Stale plan',kind:'test'},controller:new AbortController(),traceEvents:[]},{sandboxCommand:'echo forbidden'}),/no longer active/);
  assert.equal(requests.length,2,'revoked plan after approval may not start sandbox');
});

test('Task budget pauses at the next call, releases locks and extends the same session only once', async t => {
  let executed = 0;
  const h = managerFor(t, async (req, text, cb) => {
    assert.match(text, /90 distinct/);
    for (let i = 1; i <= 90; i++) {
      cb.onToolUpdate(String(i), 'read', 'pending');
      cb.onToolUpdate(String(i), 'read', 'completed');
    }
    const extra = async i => {
      const d = await req.onPermission({sessionId: req.taskId, toolName:'read_file', title:'read', kind:'read',
        toolCallId: String(i), options:[{optionId:'ok', kind:'allow_once', name:'OK'}]});
      if (d.optionId === 'ok') executed++;
    };
    await Promise.all([extra(91), extra(92)]);
    return reply('finished');
  });
  const task = h.dispatch('budget');
  await until(() => h.store.approvals.listPending().length);
  const [pending] = h.store.approvals.listPending();
  assert.equal(pending.toolName, 'task_budget');
  assert.match(pending.title, /90/);
  assert.equal(executed, 0);
  assert.equal(h.store.locks.listActive().length, 0);
  assert.equal(h.tasks.inspectTask(task.id).status, 'waiting_approval');
  await h.manager.resolveApproval(pending.id, 'approved');
  await until(() => h.tasks.inspectTask(task.id).status === 'done');
  assert.equal(executed, 2);
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.approvals.listPending().length, 0);
});

test('Notification-only tool overflow pauses a turn, rejection cancels without a failed receipt', async t => {
  const h = managerFor(t, async (_req, _text, cb) => {
    for (let i = 0; i < 125; i++) cb.onToolUpdate('same', 'read', 'running');
    for (let i = 0; i < 10; i++) cb.onToolUpdate('different-' + i, 'read', 'running');
    return reply('late success');
  });
  const task = h.dispatch('decline', { maxToolSteps: 10 });
  await until(() => h.store.approvals.listPending().length);
  await h.manager.resolveApproval(h.store.approvals.listPending()[0].id, 'denied');
  await until(() => h.tasks.inspectTask(task.id).status === 'cancelled');
  assert.equal(h.store.tasks.listPendingDeliveries().length, 0);
  assert.equal(h.calls.length, 1);
});

test('An approved ACP overflow uses the original session and never grants another protected action', async t => {
  let prompts = 0;
  const h = managerFor(t, async (req, text, cb) => {
    if (++prompts === 1) {
      for (let i = 0; i <= 10; i++) cb.onToolUpdate(String(i), 'read', 'running');
      return reply('', 'cancelled');
    }
    assert.match(text, /kith_action_list/);
    const decision = await req.onPermission({ toolCallId:'next', sessionId:req.taskId, toolName:'kith_send_email',
      title:'send', rawInput:{to:['one@example.test'],subject:'test',text:'test'}, options:[{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}] });
    assert.equal(decision.optionId,'no');
    return reply('continued');
  }, { makeGate:(s,locks,bus,dir)=>new TaskApprovalGate(s.tasks,s.approvals,locks,{notify:async()=>{}},bus,dir,undefined,
    {senderIdentity:()=>({id:'fixture',email:'mail@example.test'}),mailMandates:s.mailMandates,checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:s.localConstraints}).checkAction(i)}) });
  const task = h.dispatch('approved', {maxToolSteps:10});
  const pending = () => h.store.approvals.listPending()[0];
  await until(() => pending()?.toolName === 'task_budget');
  await h.manager.resolveApproval(pending().id, 'approved');
  await until(() => pending()?.toolName === 'kith_send_email');
  await h.manager.resolveApproval(pending().id, 'denied');
  await until(() => h.tasks.inspectTask(task.id).receipt);
  assert.equal(h.calls.length, 1);
  assert.equal(prompts, 2);
  assert.equal(h.tasks.inspectTask(task.id).status, 'failed');
  assert.match(h.tasks.inspectTask(task.id).receipt.summary, /拒绝/);
});

test('A full workstream can inspect environment names but not values. ACP Target is old text only for edit_file', t => {
  const { ws } = managerFor(t, async () => reply('ok'));
  const classify = (req, full = true) => decideTaskPermission(req, { allowedWriteRoots: [ws], workspaceDir: ws, cwd: ws, canonicalizePath: canonicalPath, fullWorkstream: full }).reason;
  const probe = "ls -la sandbox/workstreams/x-csdn-ops/ && env | grep -i -E 'cnblog|metaweblog' | cut -d= -f1";
  const shell = CommandLine => ({kind:'execute', toolName:'run_command', title:'inspect', rawInput:{CommandLine}});
  assert.equal(classify(shell(probe)), null);
  assert.ok(classify(shell(probe),false));
  for (const cmd of ['env','env | grep TOKEN',probe+'; env',probe.replace('-f1','-f2'),probe.replace('x-csdn-ops','../..'),probe+' > /tmp/test']) {
    assert.ok(classify(shell(cmd)),cmd);
  }
  const rawInput = {Path:path.join(ws,'lessons','ws-email.md'),Target:'/example/in/the/replaced/text',Replacement:'new'};
  const edit = {toolName:'edit_file', kind:'edit', title:'edit', rawInput};
  assert.equal(classify(edit), null);
  assert.ok(classify({...edit, kind:'move'}));
  assert.ok(classify({...edit, rawInput:{...rawInput, Path:path.join(ws,'../other')}}));
  assert.ok(classify({...edit, rawInput:{...rawInput, Path:path.join(ws,'config','settings.json')}}));
});

test('Multi-platform budget and failure show the affected platform and preserve a confirmed result', async t => {
  const ws = { slug:'blog', title:'blog', status:'active', autonomy:'full', platforms:['CSDN','博客园','稀土掘金'],
    progress:[], recentRuns:[], nextStep:'', focus:'' };
  const events = [];
  const h = managerFor(t, async (req, text, cb) => {
    assert.match(text, /kith_platform_step/);
    h.store.actions.reserve({ id:'post', taskId:req.taskId, scopeId:'ws:blog', platform:'cnblogs',
      account:'demo', actionType:'publish', contentHash:'digest' });
    h.store.actions.finish({ actionId:'post', status:'confirmed', externalId:'123' }, {taskId:req.taskId,scopeId:'ws:blog'}, 'reserved', 'adapter');
    h.manager.reportPlatform(req.taskId,{platform:'juejin',status:'blocked',detail:'昵称核对需登录'});
    assert.throws(() => h.manager.reportPlatform(req.taskId,{platform:'unknown',status:'running',detail:'other'}));
    for (let i=0;i<11;i++) cb.onToolUpdate(String(i),'browser','pending');
    return reply('','cancelled');
  }, {workstreams:{getWorkContext:()=>ws}});
  h.bus.on('task.progress', e=>events.push(e));
  const task = h.dispatch('test',{maxToolSteps:10,project:'blog', autonomy:'full'}, {kind:'workstream-step',project:'blog'});
  await until(() => h.store.approvals.listPending().length || h.tasks.inspectTask(task.id).receipt);
  assert.equal(h.tasks.inspectTask(task.id).status, 'waiting_approval', h.tasks.inspectTask(task.id).receipt?.summary);
  const pending=h.store.approvals.listPending()[0];
  assert.match(pending.title,/稀土掘金受阻.*博客园外部操作已确认/);
  assert.match(events.at(-1).detail,/稀土掘金/);
  await h.manager.cancelTask(task.id);
  assert.equal(h.store.approvals.listPending().length,0);
  assert.equal(h.tasks.inspectTask(task.id).status,'cancelled');
});

test('Overriding the tool batch is capped at 160 and each extra batch needs fresh consent', async t => {
  const h = managerFor(t, async (req, text) => {
    assert.match(text, /160 distinct/);
    for (let i = 1; i <= 321; i++) {
      const answer = await req.onPermission({ sessionId:req.taskId, toolName:'read_file', title:'read', kind:'read',
        toolCallId:String(i), options:[{optionId:'ok', kind:'allow_once', name:'OK'}] });
      if (answer.optionId !== 'ok') return reply('should not complete');
    }
    return reply('complete');
  });
  const task = h.dispatch('multiple grants',{maxToolSteps:900});
  for (const used of [160,320]) {
    const pending = () => h.store.approvals.listPending()[0];
    await until(() => pending()?.toolName === 'task_budget');
    assert.equal(JSON.parse(pending().rawInputJson).used,used);
    await h.manager.resolveApproval(pending().id,used === 160 ? 'approved':'denied');
  }
  await until(() => h.tasks.inspectTask(task.id).status === 'cancelled');
  assert.equal(h.store.tasks.listPendingDeliveries().length,0);
});

test('Browser tools identify the failing platform by site without exposing request text in receipts', async t => {
  const ws = { slug:'blog', title:'blog', status:'active', autonomy:'full', platforms:['CSDN','博客园','稀土掘金'],
    progress:[], recentRuns:[], nextStep:'', focus:'' };
  const h = managerFor(t, async req => {
    await req.onPermission({sessionId:req.taskId, toolCallId:'browser', toolName:'mcp__browser-use__browser_exec',
      title:'Browser', kind:'other', rawInput:{code:"goto_url('https://i.cnblogs.com/posts?session=private')"},
      options:[{optionId:'ok', kind:'allow_once', name:'OK'}]});
    throw Error('disconnected');
  },{workstreams:{getWorkContext:()=>ws}});
  const task = h.dispatch('blog',{project:'blog',autonomy:'full'},{kind:'workstream-step',project:'blog'});
  await until(()=>h.store.approvals.listPending()[0]);
  await h.manager.resolveApproval(h.store.approvals.listPending()[0].id,'approved');
  await until(() => h.tasks.inspectTask(task.id).receipt);
  assert.equal(h.tasks.inspectTask(task.id).receipt.summary,'【博客园】disconnected');
});

test('Workstream public profile verification rejects Python once, then permits only the native read without a prompt', async t => {
  const ws = { slug:'blog', title:'blog', status:'active', autonomy:'full', platforms:['博客园','稀土掘金'],
    progress:[], recentRuns:[], nextStep:'', focus:'' };
  const url = 'https://juejin.cn/user/123456';
  const CommandLine = `python3 -c '
import urllib.request, re
urls = ["${url}", "https://juejin.cn/post/789012"]
for url in urls:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    print(urllib.request.urlopen(req, timeout=15).read())
'`;
  const options = ['reject_always','reject_once','allow_once'].map(kind=>({kind,name:kind,optionId:kind}));
  const answers = [];
  const h = managerFor(t, async (req, text, cb) => {
    assert.match(text, /kith_read_public_page/);
    for (const cmd of [CommandLine, CommandLine+'; echo injected', 'curl '+url]) {
      const decision = await req.onPermission({sessionId:req.taskId, kind:'execute',toolName:'run_command',title:'read',
        rawInput:{CommandLine:cmd},options});
      answers.push(decision.optionId);
    }
    const decision = await req.onPermission({sessionId:req.taskId,kind:'other',toolName:'mcp__kith-core__kith_read_public_page',
      title:'check profile',rawInput:{url},options});
    answers.push(decision.optionId);
    cb.onToolUpdate('native','public profile','completed');
    return reply('read only');
  }, {workstreams:{getWorkContext:()=>ws}});
  const task = h.dispatch('verify',{project:'blog', autonomy:'manual', trigger:{source:'user'}}, {kind:'workstream-step',project:'blog'});
  await until(() => h.store.approvals.listPending().length || h.tasks.inspectTask(task.id).receipt);
  assert.deepEqual(h.store.approvals.listPending(), []);
  assert.deepEqual(answers,['reject_once','reject_once','reject_once','allow_once']);
  const finished = h.store.tasks.getById(task.id);
  assert.equal(finished.status,'done',finished.receipt?.summary);
  assert.ok(!finished.effectStarted);
  assert.match(finished.checkpointJson,/稀土掘金/);
});

const nativeCommand = (CommandLine, id = 'cmd') => ({
  sessionId: 'fake', toolName: 'run_command', title: 'inspect', kind: 'execute', toolCallId: id, rawInput: { CommandLine },
  options: ['allow_once', 'reject_once'].map(kind => ({ kind, optionId: kind, name: kind })),
});

test('Main task recovers a refused shell with a structured tool on the same session, without a prompt', async t => {
  const prompts = [], decisions = [], approvals = [];
  const h = managerFor(t, async (req, text, cb) => {
    prompts.push(text);
    if (prompts.length === 1) {
      const cmd = `python3 -c "import urllib.request; print(urllib.request.urlopen('https://huggingface.co/api/models/demo/example'))"`;
      decisions.push(await req.onPermission(nativeCommand(cmd)));
      return reply('命令被拒绝，需要用户批准');
    }
    decisions.push(await req.onPermission({ ...nativeCommand('', 'files'), kind:'other',
      toolName:'mcp__kith-core__kith_hf_files', rawInput:{repo:'demo/example'} }));
    cb.onToolUpdate('files','kith_hf_files','completed');
    return reply('已核实文件数量');
  });
  h.bus.on('task.approval_needed', event => approvals.push(event));
  const task = h.dispatch('public file research', {}, {kind:'research'});
  await until(() => h.tasks.inspectTask(task.id).receipt || approvals.length);
  assert.deepEqual(approvals, []);
  assert.deepEqual(h.calls, [task.id]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /kith_task_environment/);
  assert.match(prompts[1], /kith_hf_files/);
  assert.doesNotMatch(prompts[1], /urllib|https:/);
  assert.deepEqual(decisions.map(d => d.optionId), ['reject_once', 'allow_once']);
  const result = h.store.tasks.getById(task.id);
  assert.equal(result.status, 'done');
  assert.equal(result.receipt.summary, '已核实文件数量');
  assert.ok(!result.effectStarted);
});

test('Shell recovery is bounded and unresolved refusals are not successful receipts', async t => {
  let turns = 0;
  const h = managerFor(t, async req => {
    const decision = await req.onPermission(nativeCommand('nohup setsid python3 /tmp/rclone_gdrive_auth_helper.py &', 'cmd'+(++turns)));
    assert.equal(decision.optionId, 'reject_once');
    return reply(turns === 1 ? '' : '无法执行此脚本');
  });
  const task = h.dispatch('connect');
  await until(() => h.tasks.inspectTask(task.id).receipt || h.store.approvals.listPending().length);
  assert.deepEqual(h.store.approvals.listPending(), []);
  assert.equal(turns, 2);
  const result = h.store.tasks.getById(task.id);
  assert.equal(result.status, 'failed');
  assert.match(result.receipt.summary, /无法执行/);
  assert.ok(!result.effectStarted);
});

test('A real approval refusal never starts a shell recovery', async t => {
  let turns = 0;
  const h = managerFor(t, async req => {
    turns++;
    await req.onPermission(nativeCommand('python3 -c "print(42)"'));
    await req.onPermission(nativeCommand('git push origin master','push'));
    return reply('用户拒绝审批');
  });
  const task = h.dispatch('human decision');
  await until(() => h.store.approvals.listPending().length);
  const pending = h.store.approvals.listPending()[0];
  assert.match(pending.title, /Git/);
  await h.manager.resolveApproval(pending.id, 'denied');
  await until(() => h.tasks.inspectTask(task.id).receipt);
  assert.equal(turns, 1);
});

test('A cancelled provider reply after an automatic refusal is not retried', async t => {
  let turns = 0;
  const h = managerFor(t, async req => {
    turns++;
    await req.onPermission(nativeCommand('node -e "console.log(1)"'));
    return reply('', 'cancelled');
  });
  const task = h.dispatch('cancelled');
  await until(() => h.tasks.inspectTask(task.id).receipt);
  assert.equal(turns, 1);
  assert.equal(h.store.tasks.getById(task.id).status,'failed');
});

test('A policy denial cannot leave a successful idempotency key when the user retries', async t => {
  let banned=true;
  let result;
  const h = managerFor(t, async req => {
    result = await req.onPermission(nativeCommand('python3 -c "print(42)"'));
    return { ...reply('权限被拒绝，无法执行，任务未完成'), toolCalls: 1 };
  }, { makeGate: (s, l, b, w) => new TaskApprovalGate(s.tasks, s.approvals, l, { notify: async () => { } }, b, w, canonicalPath, { checkMemoryConstraint:i=>banned&&i.rule==='unverifiedShell'?{decision:'deny',reason:'owner ban'}:null }) });
  const task = h.dispatch('test block');
  await until(() => h.store.tasks.getById(task.id).receipt);
  banned=false;
  const next = h.dispatch('test block');
  assert.equal(result.optionId, 'reject_once');
  assert.equal(h.store.tasks.getById(task.id).status, 'failed');
  assert.notEqual(next.id, task.id);
});

test('A human rejection leaves an incomplete operation failed', async t => {
  const h = managerFor(t, async req => { await req.onPermission(nativeCommand('git push origin master')); return reply('用户拒绝审批，任务未完成'); });
  const task = h.dispatch('human declines');
  await until(() => h.store.approvals.listPending().length);
  await h.manager.resolveApproval(h.store.approvals.listPending()[0].id, 'denied');
  await until(() => h.store.tasks.getById(task.id).receipt);
  assert.equal(h.store.tasks.getById(task.id).status, 'failed');
});

test('Retrying a transient commit failure only writes the receipt', async t => {
  const h = managerFor(t, async () => reply('ok'));
  let attempts = 0;
  const origRun = h.store.tasks.runTransitionTx.bind(h.store.tasks);
  h.store.tasks.runTransitionTx = (taskId, decide) => origRun(taskId, (cur, activeAttempt, now) => {
    const plan = decide(cur, activeAttempt, now);
    if (plan && (plan.nextStatus === 'done' || plan.nextStatus === 'failed') && plan.receipt && ++attempts === 1) {
      throw new Error('simulated single failure');
    }
    return plan;
  });
  const task = h.dispatch('test finish');
  await until(() => attempts && !h.manager.running.size);
  h.manager.kick();
  assert.equal(h.store.tasks.getById(task.id).status, 'done');
  assert.equal(attempts, 2);
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.tasks.listPendingDeliveries().length, 1);
});

test('An unrelated worker cannot release an active or confirmed reservation', async t => {
  const h = managerFor(t, async req => {
    const run = (name, args) => specs.find(s => s.name === name).execute(args, { lane: 'task', taskId: req.taskId });
    if (!actionId) {
      actionId = (await run('kith_action_reserve', post)).actionId;
      await run('kith_action_finish', { actionId, status: 'confirmed', externalId: 'receipt1' });
    } else {
      changed = await run('kith_action_finish', { actionId, status: 'failed_safe' });
      duplicate = await run('kith_action_reserve', post);
    }
    return reply('ok');
  });
  let actionId, changed, duplicate;
  const post = { platform: 'x', account: 'test', actionType: 'publish', content: 'test post' };
  const guard = new ExternalActionGuard({ repo: h.store.actions, eventBus: h.bus });
  const gate = h.manager.getApprovalGate();
  const handlers = createInternalToolHandlers({ tasks: h.tasks, actionGuard: guard });
  const specs = createInternalToolSpecs(handlers, { workspaceDir: h.ws, run: (...args) => gate.runTaskTool(...args) });
  const off = h.bus.on('task.approval_needed', ev => gate.resolve(ev.approvalId, 'approved'));
  t.after(off);
  const first = h.dispatch('first');
  await until(() => h.store.tasks.getById(first.id).receipt);
  const second = h.dispatch('next');
  await until(() => h.store.tasks.getById(second.id).receipt);
  assert.equal(changed.updated, false);
  assert.equal(duplicate.allowed, false);
  assert.equal(duplicate.status, 'confirmed');
});

test('Sender aliases deduplicate and recipient roles change the mail identity', async t => {
  const account = { id: 'a1', isDefault: true, label: 'inbox', email: 'one@example.com' };
  const keepAlive=Promise.withResolvers();
  const h = managerFor(t, async () => { await keepAlive.promise; return reply('ok'); }, {
    makeGate:(s,locks,bus,dir)=>new TaskApprovalGate(s.tasks,s.approvals,locks,{notify:async()=>{}},bus,dir,undefined,
      {senderIdentity:()=>({id:account.id,email:account.email}),mailMandates:s.mailMandates,checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:s.localConstraints}).checkAction(i)}) });
  const recipients=['recipient@example.com','copy@example.com','hidden@example.com'];
  const mandate=h.store.mailMandates.issue({scopeId:'main',accountId:account.id,sender:account.email,recipients,timeZone:'UTC',
    dailyLimit:10,weekdays:[1,2,3,4,5,6,7],startMinute:0,endMinute:1440,expiresAt:new Date(Date.now()+86400000).toISOString()},'owner:mail-recovery');
  const task = h.dispatch('mail',{mailRequest:{mandateId:mandate.id,recipients}});
  const ctx = { taskId: task.id, lane: 'task' };
  await until(()=>h.store.tasks.getById(task.id).status==='running');
  let calls = 0;
  const email = new EmailService({ get: () => ({ emails: [account] }) }, { get: () => 'stub' }, {
    createSmtpTransport: () => ({ sendMail: async msg => ({ messageId: 'id' + (++calls), accepted: [...msg.to,...(msg.cc??[]),...(msg.bcc??[])], rejected: [] }), close() { } }),
  });
  const guard = new ExternalActionGuard({ repo: h.store.actions, mailMandates: h.store.mailMandates, eventBus: h.bus });
  const gate=h.manager.getApprovalGate();
  const handlers = createInternalToolHandlers({ tasks: h.tasks, email, actionGuard: guard, authorizeToolCall:gate.authorizeToolCall.bind(gate) });
  const input = { to: ['recipient@example.com'], subject: 'Hello', text: 'test' };
  await handlers.emailSend(input, ctx);
  for (const selector of [account.id, account.label, account.email]) {
    await assert.rejects(handlers.emailSend({ ...input, account: selector }, ctx), /Duplicate/);
  }
  await handlers.emailSend({ ...input, cc: ['copy@example.com'] }, ctx);
  await handlers.emailSend({ ...input, bcc: ['hidden@example.com'] }, ctx);
  assert.equal(calls, 3);
  assert.doesNotMatch(JSON.stringify(guard.list()), /hidden@example.com/);
  keepAlive.resolve();
});

test('A running platform without an outcome cannot silently close the work', async t => {
  const ws = { slug: 'blog', title: 'blog', status: 'active', autonomy: 'full', platforms: ['CSDN', '稀土掘金'], progress: [], recentRuns: [] };
  const h = managerFor(t, async req => {
    h.manager.reportPlatform(req.taskId, { platform: 'CSDN', status: 'done', detail: 'ok' });
    h.manager.reportPlatform(req.taskId, { platform: '稀土掘金', status: 'running', detail: 'checking' });
    return reply('ok\n```kith-result\n{"status":"completed","summary":"all done"}\n```');
  }, { workstreams: { getWorkContext: () => ws } });
  const task = h.dispatch('two sites', { project: 'blog', autonomy: 'full' }, { kind: 'workstream-step', project: 'blog' });
  await until(() => h.store.tasks.getById(task.id).receipt);
  const { receipt } = h.store.tasks.getById(task.id);
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.platformIssues[0].platform, '稀土掘金');
  assert.equal(receipt.platformIssues[0].status, 'blocked');
});

test('Browser jobs serialize by mounted profile even when a caller requests different lock keys', async t => {
  const started = [];
  const profiles = ['one', 'two'].map(name => ({ name, enabled: true, tags: ['browser', 'browser:' + name], allowedLanes: ['task'] }));
  const mcps = {
    getServersForLane: (_, tags) => profiles.filter(c => c.tags.some(tag => tags.includes(tag))).map(c => ({ name: c.name })),
    listConfigs: () => profiles,
  };
  let release;
  const block = new Promise(r => release = r);
  const h = managerFor(t, async req => {
    started.push(req.taskId);
    if (started.length === 1) await block;
    return reply('ok');
  }, { mcps });
  const run = (name, profile) => h.dispatch(name, { mcpTags: ['browser:' + profile] }, { queueProfile: 'workspace', resourceKeys: [name] });
  const a = run('first', 'one'), b = run('second', 'one'), c = run('third', 'two');
  try {
    await until(() => started.length >= 2);
    assert.deepEqual(started, [a.id, c.id]);
  } finally { release(); }
  await until(() => h.tasks.inspectTask(b.id).receipt);
  assert.equal(started.length, 3);
});

test('Chinese names and domains share browser capability routing with platform status', () => {
  for (const name of ['抖音', '稀土掘金', '掘金', '博客园', 'cnblogs', 'cnblogs.com', '知乎', '微博', '小红书', 'X']) {
    assert.deepEqual(inferWorkstreamMcpTags({ platforms: [name] }), ['browser', 'web'], name);
  }
  assert.deepEqual(inferWorkstreamMcpTags({ platforms: ['QQ', '163'] }), []);
});

test('A persistent finalization failure releases locks and flags the single execution for review', async t => {
  const h = managerFor(t, async () => reply('published once'));
  let writes = 0;
  const origRun = h.store.tasks.runTransitionTx.bind(h.store.tasks);
  h.store.tasks.runTransitionTx = (taskId, decide) => origRun(taskId, (cur, activeAttempt, now) => {
    const plan = decide(cur, activeAttempt, now);
    if (plan && (plan.nextStatus === 'done' || plan.nextStatus === 'failed') && plan.receipt) {
      writes++;
      throw Error('local constraint failed');
    }
    return plan;
  });
  const task = h.dispatch('persistent failure');
  await until(() => h.tasks.inspectTask(task.id).status === 'needs_human_check' && !h.manager.running.size);
  assert.equal(writes, 3);
  assert.deepEqual(h.calls, [task.id]);
  assert.deepEqual(h.store.locks.listActive(), []);
  assert.deepEqual(h.store.tasks.listPendingDeliveries(), []);
});

test('An error after commit does not duplicate the receipt or repeat execution', async t => {
  const h = managerFor(t, async () => reply('ok'));
  const origRun = h.store.tasks.runTransitionTx.bind(h.store.tasks);
  let writes = 0;
  h.store.tasks.runTransitionTx = (taskId, decide) => {
    let isComplete = false;
    const result = origRun(taskId, (cur, activeAttempt, now) => {
      const plan = decide(cur, activeAttempt, now);
      if (plan && (plan.nextStatus === 'done' || plan.nextStatus === 'failed') && plan.receipt) isComplete = true;
      return plan;
    });
    if (isComplete) {
      writes++;
      throw Error('acknowledgement lost');
    }
    return result;
  };
  const task = h.dispatch('lost ack');
  await until(() => writes && !h.manager.running.size);
  assert.equal(writes, 1);
  assert.deepEqual(h.calls, [task.id]);
  assert.equal(h.tasks.inspectTask(task.id).status, 'done');
  assert.equal(h.store.tasks.listPendingDeliveries().length, 1);
});

test('Managed workstream documents require scoped memory tools rather than direct file inspection or writes', () => {
  const workspaceDir = path.resolve('workspace');
  const ctx = { workspaceDir, scopeId: 'ws:alpha' };
  const file = 'memory/projects/alpha.md';
  const decide = (kind, toolName, rawInput) => decideTaskPermission({ kind, toolName, title: toolName, rawInput }, ctx).decision;
  assert.equal(decide('read', 'read_file', { path: file }), 'deny');
  assert.equal(decide('read', 'read_file', { path: 'src/runtime/memory/implementation.ts' }), 'allow');
  assert.equal(decide('edit', 'edit_file', { path: file }), 'deny');
  assert.equal(decide('delete', 'delete_file', { path: 'memory/projects' }), 'deny');
  assert.equal(decide('move', 'move_file', { source: 'draft.md', destination: file }), 'deny');
  assert.equal(decide('execute', 'run_command', { command: 'cp draft.md ' + file }), 'deny');
  assert.equal(decide('other', 'kith_memory_save', { target: 'project', projectName: 'beta' }), 'deny');
});

test('Explicit browser profiles select the actual MCP and pure API jobs skip it', t => {
  const { ws } = managerFor(t, () => reply('ok'));
  const mcps = new ExternalMcpManager(ws, { get: () => undefined });
  mcps.saveConfigs(['one', 'two'].map(name => ({
    name, enabled: true, allowedLanes: ['task'], tags: ['browser:' + name], transport: 'stdio', command: 'fake',
  })));
  const select = (browserProfile, pin) => {
    const mcpTags = inferWorkstreamMcpTags({ platforms: ['掘金'], browserProfile });
    return taskResources({ kind: 'workstream-step', payloadJson: JSON.stringify({ mcpTags, _model: pin }) }, mcps);
  };
  assert.deepEqual(select('two').servers.map(s => s.name), ['two']);
  const delegated = browserProfile => taskResources({
    kind: 'ops',
    payloadJson: JSON.stringify({ _model: { browserProfile } })
  }, mcps);
  assert.deepEqual(delegated('one').keys, ['browser:one']);
  assert.deepEqual(delegated('none').servers, []);
  assert.deepEqual(select('one').keys, ['browser:one']);
  assert.deepEqual(select(undefined).keys, []);
  assert.deepEqual(select('none'), { keys: [], servers: [] });
  assert.deepEqual(taskResources({ kind: 'ops', payloadJson: '{"_model":{"builtInOnly":true}}' }, mcps), { keys: [], servers: [] });
});

test('A sender change while awaiting approval cannot redirect mail or create an action', async t => {
  const h = managerFor(t, async () => reply('ok'));
  const task = h.dispatch('sender change');
  let sender = { id: 'original', email: 'one@example.org' };
  const guard = new ExternalActionGuard({ repo: h.store.actions, eventBus: h.bus });
  const handlers = createInternalToolHandlers({
    tasks: h.tasks, actionGuard: guard,
    email: { senderIdentity: () => sender, sendEmail: async () => assert.fail('unexpected SMTP send') },
    authorizeToolCall: async () => {
      sender = { id: 'replacement', email: 'two@example.org' };
      return { approved: true };
    },
  });
  await assert.rejects(handlers.emailSend({
    to: ['recipient@example.org'], subject: 'Subject', text: 'Body',
  }, { lane: 'task', taskId: task.id }), /账号已变化/);
  assert.deepEqual(guard.list().actions, []);
});

test('A model cannot report success while an external action still lacks a receipt', async t => {
  const h = managerFor(t, async req => {
    guard.reserve({
      taskId: req.taskId, scopeId: 'main', platform: 'x', account: 'test',
      actionType: 'publish', content: 'test post'
    });
    return reply('all done');
  });
  const guard = new ExternalActionGuard({ repo: h.store.actions, eventBus: h.bus });
  guard.start();
  t.after(() => guard.dispose());
  const task = h.dispatch('open reservation');
  await until(() => h.tasks.inspectTask(task.id).receipt);
  assert.equal(h.tasks.inspectTask(task.id).status, 'failed');
  assert.equal(guard.list().actions[0].status, 'uncertain');
});

test('a conflicting MCP configuration pauses affected tasks without retry loops, leaving built-in-only work usable', async t => {
  const cfg = { name: 'kith-browser', enabled: true, allowedLanes: ['task'], tags: ['browser'] };
  let reads = 0;
  const mcps = { listConfigs: () => { reads++; return [cfg, {...cfg, name: 'KITH-BROWSER'}]; },
    getServersForLane: () => assert.fail('conflicting MCPs must not mount') };
  const h = managerFor(t, async () => reply('safe local work'), { mcps });
  const bad = h.dispatch('conflicting MCP');
  const good = h.dispatch('local only', { mcpTags: [] });
  await until(() => h.store.tasks.getById(good.id).status === 'done');
  assert.equal(h.store.tasks.getById(bad.id).status, 'needs_human_check');
  assert.equal(h.store.tasks.getById(bad.id).humanCheckReason, 'model_review');
  h.manager.kick();
  assert.equal(reads, 1);
  assert.deepEqual(h.calls, [good.id]);
});

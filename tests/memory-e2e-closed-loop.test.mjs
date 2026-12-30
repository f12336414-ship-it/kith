import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInternalToolSpecs, toCapabilityDescriptors } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createMemoryServiceRoutes } from '../dist/adapters/channels/web-routes-memory-service.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { projectSlug } from '../dist/kernel/project-slug.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { createMemoryServiceWiring } from '../dist/wiring/memory-wiring.js';
import { resolveMemoryServiceDist, resolveMemoryServicePath } from './helpers/memory-service-root.mjs';

const { exportArchive, importArchive, verifyArchive } = await import(resolveMemoryServiceDist('archive.js'));
const { startMemoryDaemon } = await import(resolveMemoryServiceDist('daemon.js'));

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function mcpRpc(url, token, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  if (!res.ok) return { httpStatus: res.status, raw: text };
  const dataLine = text.split('\n').find((l) => l.startsWith('data: '));
  return dataLine ? JSON.parse(dataLine.slice(6)) : JSON.parse(text);
}

function makeFakeSecrets(entries) {
  const map = new Map(Object.entries(entries));
  return { get: (k) => map.get(k) };
}

function makeFakeEngine(promptsSeen, onPrompt) {
  let seq = 0;
  return {
    name: 'fake-e2e',
    async createSession(opts) {
      const sessionId = `sess_${++seq}_${opts.scopeId ?? 'main'}`;
      return {
        sessionId,
        engine: 'acp:fake',
        async prompt(text) {
          promptsSeen.push({ sessionId, scopeId: opts.scopeId, lane: opts.lane, text });
          const reply = onPrompt ? await onPrompt(text, opts) : `ack:${text.slice(0, 40)}`;
          return { text: reply, stopReason: 'end_turn', toolCalls: 0, durationMs: 5 };
        },
        async cancel() {},
        async close() {},
      };
    },
    async dispose() {},
  };
}

test('full-stack closed-loop E2E: daemon + Kith v20 + MCP + TaskApprovalGate + ChatLane + Web v2 + reversal + archive/restore', async () => {
  const wsDir = tmpDir('kith-e2e-ws-');
  const memDir = tmpDir('kith-e2e-mem-');
  const arcDir = tmpDir('kith-e2e-arc-');
  const restoreDir = tmpDir('kith-e2e-restore-');
  const tombstoneBackupPath = path.join(memDir, 'tombstones.external.jsonl');
  const ownerId = 'owner_e2e';
  const sourceId = 'kith_local';
  const cliPath = resolveMemoryServicePath('dist/cli.js');

  const daemon = await startMemoryDaemon({
    dataDir: memDir,
    port: 0,
    tombstoneBackupPath,
    pollIntervalMs: 50,
  });

  // Exclusive lease prevents a second daemon from opening the same dataDir.
  await assert.rejects(
    () => startMemoryDaemon({ dataDir: memDir, port: 0 }),
    /Exclusive lease unavailable/i,
  );

  let storage;
  let mcpServer;
  let webChannel;
  let memoryWiring;
  let chatLane;

  try {
    const bus = new EventBus();
    storage = createSqliteStorage(path.join(wsDir, 'kith.db'), wsDir, { projectSlug });
    const memory = new MemoryService(wsDir, storage.memory, bus, false);
    memory.init();
    const chatRoDir = path.join(wsDir, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });

    // Create two workstreams with persistent workIds.
    const now = '2026-12-25T00:00:00.000Z';
    storage.workstreams.upsert({ slug: 'x-ops', workId: 'work_x_ops', title: 'X Ops', status: 'active', autonomy: 'draft', controlRevision: 1, monitorIntervalSec: 300, monitorNetwork: false, maxTurnsPerBurst: 4, platforms: ['x'], cadence: 'daily', skillIds: [], keywords: [], updatedAt: now });
    storage.workstreams.upsert({ slug: 'csdn-ops', workId: 'work_csdn_ops', title: 'CSDN Ops', status: 'active', autonomy: 'draft', controlRevision: 1, monitorIntervalSec: 300, monitorNetwork: false, maxTurnsPerBurst: 4, platforms: ['csdn'], cadence: 'daily', skillIds: [], keywords: [], updatedAt: now });
    const resolveWorkId = (slug) => storage.workstreams.getBySlug(slug)?.workId;

    // Issue persistent hashed bearer tokens for every role.
    const syncTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId }, 'kith-sync');
    const supTok = daemon.authStore.issueToken({ ownerId, role: 'supervisor-reader' }, 'kith-sup');
    const mutTok = daemon.authStore.issueToken({ ownerId, role: 'mutator' }, 'kith-mut');
    const xTok = daemon.authStore.issueToken({ ownerId, role: 'work-scoped-reader', workId: 'work_x_ops' }, 'ws-x');
    const csdnTok = daemon.authStore.issueToken({ ownerId, role: 'work-scoped-reader', workId: 'work_csdn_ops' }, 'ws-csdn');
    const secondHarnessTok = daemon.authStore.issueToken({ ownerId, role: 'supervisor-reader' }, 'second-harness');

    // Confirm raw tokens are never stored in tokens.json (only hashes).
    const rawTokensJson = fs.readFileSync(daemon.authStore.filePath, 'utf8');
    assert.equal(rawTokensJson.includes(supTok.token), false);
    assert.equal(rawTokensJson.includes(mutTok.token), false);

    const secrets = makeFakeSecrets({
      MEMORY_SYNC_TOKEN: syncTok.token,
      MEMORY_SUPERVISOR_TOKEN: supTok.token,
      MEMORY_MUTATOR_TOKEN: mutTok.token,
      MEMORY_WORK_X_OPS_TOKEN: xTok.token,
      MEMORY_WORK_CSDN_OPS_TOKEN: csdnTok.token,
    });

    const memSettings = {
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      baseUrl: daemon.url,
      ownerId,
      sourceId,
      autoRecall: true,
      maxItemsPerTurn: 5,
      primaryTimeoutMs: 500,
      semanticTimeoutMs: 1000,
    };

    const remoteChangesSeen = [];
    memoryWiring = createMemoryServiceWiring({
      getSettings: () => memSettings,
      secrets,
      outbox: storage.outbox,
      artifacts: storage.artifacts,
      startWorker: false,
      now: () => new Date('2026-12-25T05:00:00.000Z'),
      onRemoteChange: (changes) => {
        remoteChangesSeen.push(...changes);
        bus.emit('memory.updated', { target: 'restore', detail: 'remote change' });
      },
    });
    assert.equal(memoryWiring.enabled, true);

    const locks = new ResourceLockManager(storage.locks);
    const taskStore = new TaskStoreService(storage.tasks, bus, undefined, storage.approvals, undefined, {
      workstreams: storage.workstreams,
      schedulerControl: storage.schedulerControl,
    });
    const notifier = { notify: async () => {} };
    const approvalGate = new TaskApprovalGate(storage.tasks, storage.approvals, locks, notifier, bus, wsDir,undefined,{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:storage.localConstraints}).checkAction(i)});

    const noopEvolution = { applyL1Skill: async () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } };
    const noopProactive = { scheduleWakeup: () => {} };
    const noopLogin = { request: async () => { throw new Error('unused'); } };
    const noopSandbox = { name: 'noop', exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) };

    const toolHandlers = createInternalToolHandlers({
      workspaceDir: wsDir,
      workstreams: { createWorkstream: () => { throw new Error('unused'); }, updateWorkstream: () => null },
      memory,
      tasks: taskStore,
      cancelTask: async () => ({ cancelled: false, status: 'not_found' }),
      sandbox: noopSandbox,
      skillLoader: { listSkills: () => [], readSkill: () => null },
      evolution: noopEvolution,
      proactive: noopProactive,
      loginPrompts: noopLogin,
      memoryServiceClient: memoryWiring.client,
      memoryDelegation: memoryWiring.delegationManager,
      resolveWorkId,
      getActiveTurnMessageId: () => chatLane.getActiveTurnMessageId(),
      isMemoryServiceEnabled: () => memoryWiring.enabled,
      authorizeToolCall: (taskId, name, input) => approvalGate.authorizeToolCall(taskId, name, input),
      getTaskSignal: id => approvalGate.getTaskSignal(id),
    });

    const specs = createInternalToolSpecs(toolHandlers, {
      workspaceDir: wsDir,
      localTools: { formatSummary: () => 'none' },
      browser: { cdpUrl: 'http://127.0.0.1:9222', ensureRunning: async () => false },
      notifier,
      proxyUrl: () => '',
      run: (id, tool, input, fn) => approvalGate.runTaskTool(id, tool, input, fn),
    });

    mcpServer = new KithMcpServer(specs);
    await mcpServer.start();

    const promptsSeen = [];
    let liveChatLineage;
    chatLane = new ChatLane({
      chatRoDir,
      workspaceDir: wsDir,
      engine: makeFakeEngine(promptsSeen, text=>{liveChatLineage=chatLane.getActiveTurnMemoryLineage();return `ack:${text.slice(0,40)}`;}),
      capabilityServer: mcpServer,
      memory,
      tasks: taskStore,
      billing: { record: () => {} },
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      eventBus: bus,
      baseCapabilities: toCapabilityDescriptors(specs),
      memoryRecall: memoryWiring.recallBridge,
      memoryDelegation: memoryWiring.delegationManager,
      resolveWorkId,
    });

    // Disabled Web v2 route returns 503 { enabled: false }.
    let webEnabledFlag = false;
    webChannel = new WebChannel(path.resolve('web'), [
      createMemoryServiceRoutes({
        isEnabled: () => webEnabledFlag,
        getClient: () => (webEnabledFlag ? memoryWiring.client : undefined),
        syncNow: () => memoryWiring.syncNow(),
        getOutboxStats: () => memoryWiring.getOutboxStats(),
      }),
    ], bus, { port: 0, authToken: 'e2e-tok' });
    await webChannel.start();
    const webBase = `http://127.0.0.1:${webChannel.getPort()}`;
    const webHeaders = { Authorization: 'Bearer e2e-tok', 'Content-Type': 'application/json' };
    const disRes = await fetch(`${webBase}/api/memory/v2/health`, { headers: webHeaders });
    assert.equal(disRes.status, 503);
    assert.equal((await disRes.json()).enabled, false);
    webEnabledFlag = true;

    // 1. §1 X/CSDN scenario: X report + user message (turnId) -> outbox -> REST sync -> supervisor recall.
    const xReportMsg = { id: 'msg_x_report', sessionId: 's_x', scopeId: 'ws:x-ops', role: 'assistant', turnId: 'turn_x_1', content: '上周 X 调研报告图表：来源 https://x.example/post/42 采集日期 2026-12-18', createdAt: '2026-12-18T10:00:00.000Z' };
    storage.messages.append(xReportMsg);
    const chatRes = await chatLane.sendMessage('把上周 X 调研里那张图用到 CSDN 草稿里，标出原始出处，先别发', { scopeId: 'main' });
    const storedUserMsg = storage.messages.getById(chatRes.messageId);
    assert.ok(storedUserMsg?.turnId, 'chat turn should persist turnId on user message');
    assert.ok(liveChatLineage, 'real Main chat lease must anchor dispatched task lineage');
    const mainMsgs = storage.messages.listRecent(10, 'main');
    const assistantMsg = mainMsgs.find((m) => m.role === 'assistant' && m.turnId === storedUserMsg.turnId);
    assert.ok(assistantMsg, 'assistant reply should share turnId with user message');

    // Sync outbox -> daemon.
    const sync1 = await memoryWiring.syncNow();
    assert.ok(sync1.drain.acked >= 3);

    // Supervisor recalls X report evidence.
    const recalled = await toolHandlers.memoryRecall({ query: 'X 调研 报告', limit: 5 }, { lane: 'chat' });
    assert.ok(recalled.items.some((i) => i.text.includes('https://x.example/post/42')));

    // Next chat turn injects recalled memory separately without mutating messages table.
    const recallTurn = await chatLane.sendMessage('上周 X 调研报告图表', { scopeId: 'main' });
    const recallPrompt = promptsSeen[promptsSeen.length - 1].text;
    assert.ok(recallPrompt.includes('长期记忆参考资料'));
    assert.ok(recallPrompt.includes('https://x.example/post/42'));
    assert.equal(storage.messages.getById(recallTurn.messageId).content.includes('长期记忆参考资料'), false);

    // Dispatch CSDN task with forged _originMessageId in payload -> must be stripped & replaced with trusted originMessageId.
    const dispatched = taskStore.dispatchTask(
      {
        kind: 'draft-article',
        title: 'CSDN 草稿',
        scopeId: 'ws:csdn-ops',
        payload: { project: 'csdn-ops', objective: 'draft', _originMessageId: 'forged_msg_999' },
      },
      undefined,
      { origin: 'user_chat', originMessageId: chatRes.messageId },
    );
    assert.equal(dispatched.task.originMessageId, chatRes.messageId);
    assert.equal(JSON.parse(dispatched.task.payloadJson)._originMessageId, undefined);

    // Finish task -> receipt outbox -> sync.
    const lifecycle = new TaskLifecycleService(storage.tasks);
    const dispClaim = lifecycle.claim(dispatched.task);
    assert.equal(dispClaim.claimed, true);
    lifecycle.complete(dispatched.task.id, dispClaim.attempt.id, {
      taskId: dispatched.task.id,
      status: 'done',
      summary: 'CSDN 草稿已完成，标出出处，未发布',
      finishedAt: '2026-12-25T09:05:00.000Z',
    });
    await memoryWiring.syncNow();

    // Completed task has no active delegation and must not use a static fallback.
    await assert.rejects(() => toolHandlers.memoryRecall({ query: 'X 调研' }, { lane:'task',taskId:dispatched.task.id }), /Forbidden: task has no active delegated memory grant/);

    // Real, independently running CSDN task with the daemon-issued, work-scoped memory grant.
    const csdnTask = taskStore.dispatchTask({ kind:'research',title:'CSDN evidence check',scopeId:'ws:csdn-ops',payload:{project:'csdn-ops'},sideEffect:false },
      undefined,{origin:'user_chat',originMessageId:chatRes.messageId,memoryLineage:liveChatLineage}).task;
    const csdnClaim = lifecycle.claim(csdnTask);
    assert.equal(csdnClaim.claimed, true);
    const acquireMemoryLease=async(task,workId)=>{
      const lineage=task.capabilityCeiling?.memoryLineage ?? task.memoryLineage;
      assert.ok(lineage,'task must have trusted persisted memory lineage');
      const lease=await memoryWiring.delegationManager.forkForWorkerTask({taskId:task.id,scopeId:task.scopeId,workId,
        originKind:task.originKind,parentContextId:lineage.contextId,parentInvocationId:lineage.invocationId,capabilityCeiling:task.capabilityCeiling});
      assert.equal(lease.active,true,lease.reason);return lease;
    };
    const csdnLease=await acquireMemoryLease(csdnTask,'work_csdn_ops');
    const csdnCtx={lane:'task',taskId:csdnTask.id};
    const csdnRecall = await toolHandlers.memoryRecall({ query: 'X 调研 报告', workHint: 'work_x_ops' }, csdnCtx);
    assert.equal(csdnRecall.items.some((i) => i.text.includes('https://x.example/post/42')), false);
    const csdnMainLeak = await toolHandlers.memoryRecall({ query: '把上周 X 调研里那张图' }, csdnCtx);
    assert.equal(csdnMainLeak.items.length, 0);
    await assert.rejects(() => toolHandlers.memoryCorrect({ memoryId: 'm_x', expectedRevision: 1, value: 'bad' }, csdnCtx), /Forbidden/i);
    await assert.rejects(() => toolHandlers.memoryForget({ targetKind: 'memory', targetId: 'm_x', operationId: 'op_bad' }, csdnCtx), /Forbidden/i);
    await assert.rejects(() => toolHandlers.memoryReflect({ query: 'X 调研' }, csdnCtx), /Forbidden/i);

    const discTask = taskStore.dispatchTask({ kind: 'research', title: 'Discovery', scopeId: 'ws:discovery', payload: {} }, undefined, { origin: 'discovery', readOnly: true, denyPlatformWrites: true, allowDiscoveryReadOnly: true });
    await assert.rejects(() => toolHandlers.memoryRecall({ query: 'X 调研' }, { lane: 'task', taskId: discTask.task.id }), /Forbidden/i);

    const ephTask = taskStore.dispatchTask({ kind: 'worker', title: 'Temp', scopeId: 'tmp:m1_n1', payload: {} }, undefined, { origin: 'mission', ephemeralWorker: true, allowedWriteRoots: [wsDir] });
    await assert.rejects(() => toolHandlers.memoryRecall({ query: 'X 调研' }, { lane: 'task', taskId: ephTask.task.id }), /Forbidden/i);
    assert.equal(await memoryWiring.recallBridge.recallForWorkerTask({ scopeId: 'tmp:m1_n1', query: 'X 调研', ephemeralWorker: true }), null);

    // kith_memory_search routes to independent memory service recall when enabled.
    const unifiedSearch = await toolHandlers.memorySearch('X 调研 报告', 5, { lane: 'chat' });
    assert.ok(unifiedSearch.memories.some((m) => m.snippet.includes('https://x.example/post/42')));

    // Long-term core writes refuse via kith_memory_save while short-term inbox/project/lesson stay allowed.
    await assert.rejects(() => toolHandlers.memorySave({ target: 'core', content: 'legacy' }, csdnCtx), /kith_memory_correct/);
    const inboxRes = await toolHandlers.memorySave({ target: 'inbox', content: 'short-term draft note' }, csdnCtx);
    assert.equal(inboxRes.ok, true);
    await csdnLease.release();
    lifecycle.complete(csdnTask.id, csdnClaim.attempt.id, {taskId:csdnTask.id,status:'done',summary:'Scoped evidence check finished',finishedAt:new Date().toISOString()});

    // 2. kith_memory_correct & kith_memory_forget via KithMcpServer + TaskApprovalGate (on an active task).
    const mutTask = taskStore.dispatchTask(
      { kind: 'memory-maintenance', title: '修订/遗忘记忆', scopeId: 'main', payload: {} },
      undefined,
      { origin: 'user_chat', originMessageId: chatRes.messageId,memoryLineage:liveChatLineage },
    );
    const mutClaim = lifecycle.claim(mutTask.task);
    assert.equal(mutClaim.claimed, true);
    const mutLease=await acquireMemoryLease(mutTask.task);
    const activeMap = new Map([[mutTask.task.id, {
      task: mutClaim.task,
      attemptId: mutClaim.attempt.id,
      resourceKeys: [],
      traceEvents: [],
      onLocksReleased: () => {},
      acceptingTools: true, signal:new AbortController().signal,
    }]]);
    approvalGate.bindActiveTaskLookup((id) => activeMap.get(id));
    const chatMcp = mcpServer.getMcpServerConfig('chat');
    const taskMcp = mcpServer.getMcpServerConfig('task', { taskId: mutTask.task.id });
    const chatTok = chatMcp.headers[0].value.slice(7);
    const taskTok = taskMcp.headers[0].value.slice(7);

    // Chat Lane physically excludes mutating memory tools.
    const chatToolsList = await mcpRpc(chatMcp.url, chatTok, 'tools/list', {});
    const chatToolNames = chatToolsList.result.tools.map((t) => t.name);
    assert.equal(chatToolNames.includes('kith_memory_correct'), false);
    assert.equal(chatToolNames.includes('kith_memory_forget'), false);

    // Seed a permissive active memory + stale sidecar-style revision check (anchored on a real user event for user_explicit provenance).
    const srcEv = daemon.store.db.prepare("SELECT event_id FROM events WHERE owner_id = ? AND actor = 'user' LIMIT 1").get(ownerId);
    const seededMem = daemon.store.createMemory(ownerId, {
      kind: 'preference',
      subjectKey: 'publish_policy',
      subject: '自动发布策略',
      value: '允许自动发布 CSDN 文章',
      appliesTo: 'global',
      basis: 'model_inferred',
      generatorVersion: 'v1',
      validFrom: '2026-12-01T00:00:00.000Z',
      sourceEventIds: [srcEv.event_id],
    });

    // Trigger kith_memory_correct via Task MCP -> pauses for human approval.
    let approvalSeen = null;
    const unsubAppr = bus.on('task.approval_needed', (ev) => {
      approvalSeen = ev;
      setImmediate(() => approvalGate.resolve(ev.approvalId, 'approved', 'human verified correction'));
    });
    const correctRpc = await mcpRpc(taskMcp.url, taskTok, 'tools/call', {
      name: 'kith_memory_correct',
      arguments: {
        memoryId: seededMem.memoryId,
        expectedRevision: seededMem.revision,
        value: '禁止自动发布，必须先给人工确认',
        basis: 'user_explicit',
        sourceEventIds: [srcEv.event_id],
      },
    });
    unsubAppr();
    assert.ok(approvalSeen, 'kith_memory_correct must pause and ask TaskApprovalGate');
    assert.equal(approvalSeen.toolName, 'kith_memory_correct');
    const correctedMem = JSON.parse(correctRpc.result?.content?.[0]?.text ?? '{}');
    assert.ok(correctedMem.value?.includes('禁止自动发布'));
    assert.ok(correctedMem.revision > seededMem.revision, 'append-only bitemporal correction must advance revision');

    // Stale revision (rev 1) must no longer be active/returned.
    const afterCorrect = await toolHandlers.memoryRecall({ query: '自动发布策略', limit: 5 }, { lane: 'chat' });
    assert.equal(afterCorrect.items.some((i) => i.id === seededMem.memoryId && i.revision === 1), false);
    assert.ok(afterCorrect.items.some((i) => i.id === seededMem.memoryId && i.revision === correctedMem.revision && i.text.includes('禁止自动发布')));

    // Trigger kith_memory_forget via Task MCP -> approval -> cascade + external tombstone backup file updated!
    let forgetAppr = null;
    const unsubForget = bus.on('task.approval_needed', (ev) => {
      forgetAppr = ev;
      setImmediate(() => approvalGate.resolve(ev.approvalId, 'approved', 'human requested forget'));
    });
    const forgetRpc = await mcpRpc(taskMcp.url, taskTok, 'tools/call', {
      name: 'kith_memory_forget',
      arguments: {
        targetKind: 'memory',
        targetId: seededMem.memoryId,
        operationId: 'op_e2e_forget_1',
        reason: 'e2e test cleanup',
      },
    });
    unsubForget();
    assert.ok(forgetAppr && forgetAppr.toolName === 'kith_memory_forget');
    assert.ok(forgetRpc.result?.content?.[0]?.text);
    await mutLease.release();
    assert.ok(fs.existsSync(tombstoneBackupPath) && fs.readFileSync(tombstoneBackupPath, 'utf8').trim().length > 0);
    await memoryWiring.syncNow();
    assert.ok(remoteChangesSeen.some((c) => c.operation === 'memory_deleted'));

    // 3. Natural-language reversal + 12 chitchat messages -> stale permissive memory suppressed!
    const permMem = daemon.store.createMemory(ownerId, {
      kind: 'preference',
      subjectKey: 'auto_publish_rule',
      subject: '自动发布规则',
      value: '以后可以自动发布帖子',
      appliesTo: 'global',
      basis: 'user_explicit',
      generatorVersion: 'v1',
      validFrom: '2026-12-01T00:00:00.000Z',
      sourceEventIds: [srcEv.event_id],
    });
    const revBaseMs = Math.max(Date.parse('2026-12-25T10:00:00.000Z'), (Date.parse(String(srcEv.occurred_at ?? '')) || Date.now()) + 60_000);
    storage.messages.append({ id: 'msg_rev', sessionId: 's_main', scopeId: 'main', role: 'user', turnId: 't_rev', content: '以后不要自动发布', createdAt: new Date(revBaseMs).toISOString() });
    for (let i = 1; i <= 12; i++) {
      storage.messages.append({ id: `msg_chat_${i}`, sessionId: 's_main', scopeId: 'main', role: 'user', turnId: `t_c_${i}`, content: `闲聊消息第 ${i} 条`, createdAt: new Date(revBaseMs + i * 1000).toISOString() });
    }
    await memoryWiring.syncNow();
    const revRecall = await toolHandlers.memoryRecall({ query: '自动发布', limit: 5 }, { lane: 'chat' });
    assert.ok(revRecall.suppressedStaleMemoryIds.includes(permMem.memoryId), 'stale permissive memory must be suppressed by newer reversal directive');

    // 4. Authenticated Web /api/memory/v2/* endpoints.
    const hRes = await fetch(`${webBase}/api/memory/v2/health`, { headers: webHeaders });
    assert.equal(hRes.status, 200);
    assert.equal((await hRes.json()).ok, true);
    const rRes = await fetch(`${webBase}/api/memory/v2/recall`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ query: 'X 调研' }) });
    assert.equal(rRes.status, 200);
    assert.ok((await rRes.json()).items.some((i) => i.text.includes('https://x.example/post/42')));
    const tRes = await fetch(`${webBase}/api/memory/v2/timeline?limit=5`, { headers: webHeaders });
    assert.equal(tRes.status, 200);
    assert.ok((await tRes.json()).events.length >= 1);
    const sRes = await fetch(`${webBase}/api/memory/v2/sync-now`, { method: 'POST', headers: webHeaders, body: '{}' });
    assert.equal(sRes.status, 200);
    assert.equal((await sRes.json()).ok, true);

    // 5. Second independent MCP client + archive without snapshot.db + fail-closed restore + CLI query/trace.
    const secondClientRes = await mcpRpc(daemon.url + '/mcp', secondHarnessTok.token, 'tools/call', {
      name: 'memory_recall',
      arguments: { query: 'X 调研', limit: 5 },
    });
    const secondPayload = JSON.parse(secondClientRes.result.content[0].text);
    assert.ok(secondPayload.items.some((i) => i.text.includes('https://x.example/post/42')));

    // Drain any background extraction from earlier imports before asserting ordinary event sync behavior.
    const settleDeadline = Date.now() + 2000;
    while (Date.now() < settleDeadline && daemon.store.getEngineState(ownerId).extractedThrough < daemon.store.currentSeq(ownerId)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await memoryWiring.syncNow();

    // Ordinary workstream event sync must NOT emit invalidating remote changes.
    remoteChangesSeen.length = 0;
    storage.messages.append({ id: 'msg_x_ordinary', sessionId: 's_x', scopeId: 'ws:x-ops', role: 'assistant', turnId: 'turn_x_2', content: '普通工位日常进度更新，不影响主会话', createdAt: '2026-12-25T10:30:00.000Z' });
    await memoryWiring.syncNow();
    assert.equal(remoteChangesSeen.length, 0, 'ordinary workstream event_added must not invalidate Main session');

    // Export archive, delete snapshot.db, verify fail-closed restore without tombstones, then restore with external tombstones.
    await exportArchive(daemon.store, arcDir);
    fs.rmSync(path.join(arcDir, 'snapshot.db'));
    assert.equal(verifyArchive(arcDir).ok, true, 'canonical JSONL archive verifies even without optional snapshot.db');
    assert.throws(() => importArchive(arcDir, restoreDir, { requireTombstoneLog: true }), /TOMBSTONE/i);
    importArchive(arcDir, restoreDir, { requireTombstoneLog: true, tombstoneLogPath: tombstoneBackupPath });

    // Offline CLI query + trace on restored DB (zero daemon needed).
    const cliQuery = JSON.parse(execFileSync(process.execPath, [cliPath, 'query', restoreDir, ownerId, 'X 调研'], { encoding: 'utf8' }));
    assert.ok(cliQuery.items.some((i) => i.text.includes('https://x.example/post/42')));
    const traceTarget = cliQuery.items[0];
    const cliTrace = JSON.parse(execFileSync(process.execPath, [cliPath, 'trace', restoreDir, ownerId, traceTarget.targetKind, traceTarget.id], { encoding: 'utf8' }));
    assert.ok(cliTrace);
  } finally {
    memoryWiring?.dispose();
    await Promise.allSettled([
      webChannel?.stop(),
      chatLane?.dispose(),
      mcpServer?.stop(),
      daemon.stop(),
    ]);
    storage?.close();
    for (const d of [wsDir, memDir, arcDir, restoreDir]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

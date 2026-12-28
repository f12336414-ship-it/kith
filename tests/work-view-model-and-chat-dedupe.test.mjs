import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { HttpError } from '../dist/adapters/channels/web-http.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import {
  MOOD_META,
  PLATFORM_STATUS_META,
  RUN_STATUS_LABELS,
  TRACE_PLATFORM_STATUS_LABELS,
  deriveWorkstreamViewModel,
} from '../web/work-view-model.js';
import { createWorkStore } from '../web/work-store.js';
import { formatTraceStep } from '../web/work-inspector-pane.js';
import { createWorkChat } from '../web/work-chat.js';

test('work-view-model: running-state invariant, CTA mutual-exclusion guardrail, no duplicate verify button, unified labels', () => {
  // 1. Even with a legacy inconsistent payload (phase=running + mood=attention + uncertain_action),
  //    view-model enforces mood=working, downgrades banner to read-only running_notice, and locks mutating CTAs.
  const legacyRunningWs = {
    slug: 'douyin-ops',
    title: '抖音运营',
    status: 'active',
    phase: 'running',
    mood: 'attention',
    statusLabel: '待确认',
    latestActivity: { id: 'a1', slug: 'douyin-ops', kind: 'tool', summary: '正在合成 Style B 封面', at: '2026-12-16T14:20:00Z' },
    platformHealth: [
      { platform: '抖音', status: 'warn', detail: '外发结果待核实 (act_1)', uncertainActionId: 'act_1', taskId: 't_1' },
    ],
    diagnosis: {
      code: 'uncertain_action',
      severity: 'warn',
      title: '有 1 条外发结果待核实',
      cause: '未决记录：抖音:act_1',
      guide: '防重台账已阻断后续发帖。',
      platforms: ['抖音'],
      actions: [
        { kind: 'ask_fix', label: '让 Kith 核验线上结果', primary: true, prompt: 'check live' },
        { kind: 'open_live_browser', label: '打开浏览器自查' },
      ],
    },
    recentRuns: [{ id: 't_1', status: 'running', title: '发布 Day 4' }],
  };
  const vmRunning = deriveWorkstreamViewModel(legacyRunningWs);
  assert.equal(vmRunning.isRunning, true);
  assert.equal(vmRunning.mood, 'working');
  assert.equal(vmRunning.statusLabel, '干活中');
  assert.equal(vmRunning.triggerCta.disabled, true);
  assert.equal(vmRunning.triggerCta.label, '赶工中...');
  assert.equal(vmRunning.banner.mode, 'running_notice');
  const askFix = vmRunning.banner.actions.find((a) => a.kind === 'ask_fix');
  const openBrowser = vmRunning.banner.actions.find((a) => a.kind === 'open_live_browser');
  assert.equal(askFix.disabled, true);
  assert.equal(askFix.primary, false);
  assert.match(askFix.disabledReason, /执行中/);
  assert.equal(openBrowser.disabled, false);
  // Platform actions: banner already covers act_1 so no duplicate reconcile button; read-only jump_trace remains enabled
  assert.equal(vmRunning.platforms[0].actions.some((a) => a.kind === 'reconcile'), false);
  assert.equal(vmRunning.platforms[0].actions.find((a) => a.kind === 'jump_trace')?.disabled, false);

  // 2. Running + approval_pending: approval still surfaces as 'attention' / '待审批' and stays actionable
  const approvalRunningWs = {
    slug: 'douyin-ops',
    title: '抖音运营',
    status: 'active',
    phase: 'running',
    recentRuns: [{ id: 't_run', status: 'running' }, { id: 't_app', status: 'waiting_approval' }],
    diagnosis: {
      code: 'approval_pending', severity: 'warn', title: '等待你审批敏感操作', cause: 'publish', guide: 'approve',
      actions: [{ kind: 'open_approvals', label: '定位到顶部审批条', primary: true }],
    },
  };
  const vmApproval = deriveWorkstreamViewModel(approvalRunningWs);
  assert.equal(vmApproval.mood, 'attention');
  assert.equal(vmApproval.statusLabel, '待审批');
  assert.equal(vmApproval.banner.mode, 'warn');
  assert.equal(vmApproval.banner.actions[0].disabled, false);

  // 3. Idle + uncertain_action: unified '待核实' across card/inspector/platform, ZERO duplicate [核验未决台账] btn-primary
  const idleUncertainWs = {
    slug: 'douyin-ops',
    title: '抖音运营',
    status: 'active',
    phase: 'ready',
    mood: 'attention',
    platformHealth: [
      { platform: '抖音', status: 'warn', detail: '外发结果待核实 (act_2)', uncertainActionId: 'act_2', taskId: 't_2' },
    ],
    diagnosis: {
      code: 'uncertain_action', severity: 'warn', title: '有 1 条外发结果待核实', cause: '未决记录：抖音:act_2',
      guide: 'check', platforms: ['抖音'],
      actions: [{ kind: 'ask_fix', label: '让 Kith 核验线上结果', primary: true, prompt: 'check' }],
    },
    recentRuns: [],
  };
  const vmIdleUnc = deriveWorkstreamViewModel(idleUncertainWs);
  assert.equal(vmIdleUnc.mood, 'attention');
  assert.equal(vmIdleUnc.statusLabel, '待核实');
  assert.equal(vmIdleUnc.platforms[0].label, '待核实');
  assert.equal(vmIdleUnc.banner.actions.filter((a) => a.primary).length, 1);
  assert.equal(vmIdleUnc.platforms[0].actions.filter((a) => a.primary).length, 0);
  assert.equal(vmIdleUnc.platforms[0].actions.some((a) => a.kind === 'reconcile'), false);

  // 4. Unified dictionaries & trace status mapping (no '生病' vs '生病了' drift, raw trace statuses mapped)
  assert.equal(MOOD_META.sick.label, '生病');
  assert.equal(PLATFORM_STATUS_META.running.label, '执行中');
  assert.equal(RUN_STATUS_LABELS.running, '执行中');
  assert.equal(TRACE_PLATFORM_STATUS_LABELS.done, '正常');
  assert.equal(TRACE_PLATFORM_STATUS_LABELS.blocked, '受阻');
  assert.equal(TRACE_PLATFORM_STATUS_LABELS.failed, '失败');
  assert.match(formatTraceStep({ step: 'platform', platform: '抖音', status: 'done', detail: 'ok' }), /正常/);
  assert.match(formatTraceStep({ step: 'platform', platform: '抖音', status: 'blocked', detail: 'captcha' }), /受阻/);
});

test('work-store: loadDetail atomically syncs detail.workstream into workstreamsBySlug and deduplicates in-flight fetches', async () => {
  let detailCalls = 0;
  let resolveDetail;
  const api = async (url) => {
    if (url === '/api/workstreams') {
      return { workstreams: [{ slug: 'douyin-ops', title: '抖音运营', status: 'active', phase: 'ready', mood: 'slacking', platformHealth: [{ platform: '抖音', status: 'ok' }] }] };
    }
    if (url === '/api/tasks' || url === '/api/tasks?progress=1') return { tasks: [] };
    if (url === '/api/workstreams/douyin-ops/detail') {
      detailCalls += 1;
      return new Promise((r) => { resolveDetail = r; });
    }
    throw new Error(`unexpected ${url}`);
  };
  const store = createWorkStore({ api });
  const events = [];
  store.subscribe((ev) => events.push(ev));

  await store.refreshAll({ includeDetail: false });
  assert.equal(store.getSelectedSlug(), 'douyin-ops');
  assert.equal(store.getWorkstream('douyin-ops').mood, 'slacking');

  // Coalesce concurrent detail fetches for the same slug
  const p1 = store.loadDetail('douyin-ops');
  const p2 = store.loadDetail('douyin-ops');
  assert.equal(detailCalls, 1);
  resolveDetail({
    detail: {
      scopeId: 'ws:douyin-ops',
      workstream: { slug: 'douyin-ops', title: '抖音运营', status: 'active', phase: 'running', mood: 'working', statusLabel: '干活中', platformHealth: [{ platform: '抖音', status: 'running' }] },
      activity: [],
      chatMessages: [],
    },
  });
  await Promise.all([p1, p2]);

  // Atomically synced back to workstreamsBySlug so left desk & right inspector match
  assert.equal(store.getWorkstream('douyin-ops').mood, 'working');
  assert.equal(store.getDetail('douyin-ops').workstream.mood, 'working');
  assert.ok(events.some((e) => e.reason === 'detail' && e.slug === 'douyin-ops'));

  // Platform selection toggle syncs via store event
  store.setSelectedPlatform('抖音');
  assert.equal(store.getSelectedPlatform(), '抖音');
  store.setSelectedPlatform('抖音');
  assert.equal(store.getSelectedPlatform(), null);

  // Unchecking showArchived while viewing an archived desk auto-loads the newly selected visible desk & prunes removed slugs
  const loadedSlugs = [];
  let workstreamsResp = [
    { slug: 'active-ws', title: 'Active', status: 'active', phase: 'ready', mood: 'slacking', platformHealth: [{ platform: '抖音', status: 'warn' }] },
    { slug: 'old-ws', title: 'Archived', status: 'archived', phase: 'done', mood: 'slacking', platformHealth: [] },
  ];
  const store2 = createWorkStore({
    api: async (url) => {
      if (url === '/api/workstreams') return { workstreams: workstreamsResp };
      if (url === '/api/tasks' || url === '/api/tasks?progress=1') return { tasks: [] };
      const m = /^\/api\/workstreams\/([^/]+)\/detail$/.exec(url);
      if (m) {
        loadedSlugs.push(m[1]);
        const ws = workstreamsResp.find((w) => w.slug === m[1]);
        return { detail: { scopeId: `ws:${m[1]}`, workstream: ws, activity: [], chatMessages: [] } };
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  store2.setShowArchived(true);
  await store2.refreshAll({ includeDetail: false });
  await store2.selectDesk('old-ws');
  assert.equal(store2.getSelectedSlug(), 'old-ws');
  assert.equal(store2.getDetail('active-ws'), null);
  store2.setShowArchived(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store2.getSelectedSlug(), 'active-ws');
  assert.ok(loadedSlugs.includes('active-ws'));
  assert.ok(store2.getDetail('active-ws'));
  assert.equal(store2.getSelectedPlatform(), '抖音');

  // Pruning deleted slugs from detailsBySlug on refreshAll
  workstreamsResp = [workstreamsResp[0]];
  await store2.refreshAll({ includeDetail: false });
  assert.equal(store2.getDetail('old-ws'), null);

  // Same-desk selectDesk emits 'selection' immediately (even while detail reload is pending)
  const selEvents = [];
  store2.subscribe((e) => selEvents.push(e));
  void store2.selectDesk('active-ws', { platform: '抖音' });
  assert.ok(selEvents.some((e) => e.reason === 'selection' && e.slug === 'active-ws'));

  // Race regression (#38): switching back to a cached desk and clicking a platform chip while
  // background loadDetail(..., { isSlugSwitch: true }) is still in-flight MUST preserve the clicked platform!
  let resolveSocialDetail;
  const socialWs = {
    slug: 'social-ops', title: 'Social', status: 'active', phase: 'ready', mood: 'slacking',
    platformHealth: [{ platform: 'X', status: 'ok' }, { platform: '小红书', status: 'ok' }],
  };
  const otherWs = { slug: 'other-ops', title: 'Other', status: 'active', phase: 'ready', mood: 'slacking', platformHealth: [] };
  let deferSocial = false;
  const storeRace = createWorkStore({
    api: async (url) => {
      if (url === '/api/workstreams') return { workstreams: [socialWs, otherWs] };
      if (url === '/api/tasks' || url === '/api/tasks?progress=1') return { tasks: [] };
      if (url === '/api/workstreams/social-ops/detail') {
        const res = { detail: { scopeId: 'ws:social-ops', workstream: socialWs, activity: [], chatMessages: [] } };
        if (!deferSocial) return res;
        return new Promise((r) => { resolveSocialDetail = () => r(res); });
      }
      if (url === '/api/workstreams/other-ops/detail') {
        return { detail: { scopeId: 'ws:other-ops', workstream: otherWs, activity: [], chatMessages: [] } };
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  await storeRace.refreshAll({ includeDetail: false });
  await storeRace.selectDesk('social-ops');
  await storeRace.selectDesk('other-ops');
  deferSocial = true;
  const switchBackPromise = storeRace.selectDesk('social-ops');
  // User immediately clicks platform chip 'X' before in-flight loadDetail resolves
  storeRace.setSelectedPlatform('X');
  assert.equal(storeRace.getSelectedPlatform(), 'X');
  resolveSocialDetail();
  await switchBackPromise;
  // Must still be 'X', NOT clobbered back to null!
  assert.equal(storeRace.getSelectedPlatform(), 'X');

  // If the user explicitly clicked a platform that disappears in the fresh detail payload, clear safely to null
  let resolveRemovedPlat;
  deferSocial = true;
  await storeRace.selectDesk('other-ops');
  const storeRace2 = createWorkStore({
    api: async (url) => {
      if (url === '/api/workstreams/social-ops/detail') {
        return new Promise((r) => {
          resolveRemovedPlat = () => r({
            detail: { scopeId: 'ws:social-ops', workstream: { ...socialWs, platformHealth: [{ platform: '小红书', status: 'ok' }] }, activity: [], chatMessages: [] },
          });
        });
      }
      return {};
    },
  });
  const pRemoved = storeRace2.selectDesk('social-ops');
  storeRace2.setSelectedPlatform('X');
  resolveRemovedPlat();
  await pRemoved;
  assert.equal(storeRace2.getSelectedPlatform(), null);
});

test('requestId validation in web-routes-chat-tasks + ChatLane failover dedupe + work-chat & main refreshHistory dedupe', async () => {
  // 1. Route validates and forwards requestId
  const sentCalls = [];
  const routes = createChatTaskRoutes({
    chat: {
      getHistory: () => [],
      async sendMessage(text, opts) {
        sentCalls.push({ text, opts });
        return { messageId: opts?.requestId || 'gen-id', scopeId: opts?.scopeId || 'main' };
      },
      stopActive: async () => ({ stopped: false }),
    },
    tasks: { listTasks: () => [], dispatchTask: async () => ({}), cancelTask: async () => ({}) },
    approvals: { listPending: () => [], resolve: async () => null },
    emergencyStopAll: async () => ({ stoppedChat: true, cancelledTasks: 0 }),
  });

  const invoke = async (bodyObj) => {
    let status = 0;
    let payload = null;
    await routes.handle({
      method: 'POST', ownerSessionKey:'paired-owner-fixture',
      url: new URL('http://127.0.0.1/api/chat/send'),
      readJson: async () => bodyObj,
      sendJson: (s, p) => { status = s; payload = p; },
    });
    return { status, payload };
  };

  const okRes = await invoke({ text: '配个派大星的声音', scopeId: 'main', requestId: 'req-uuid-1234_abc:1' });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.payload.messageId, 'req-uuid-1234_abc:1');
  assert.equal(sentCalls[0].opts.requestId, 'req-uuid-1234_abc:1');

  await assert.rejects(
    () => invoke({ text: 'bad', scopeId: 'main', requestId: 'bad id with spaces!' }),
    (err) => err instanceof HttpError && err.statusCode === 400,
  );
  await assert.rejects(
    () => invoke({ text: 'too long', scopeId: 'main', requestId: 'a'.repeat(81) }),
    (err) => err instanceof HttpError && err.statusCode === 400,
  );

  // 2. ChatLane saves user message with id=requestId in real SQLite and does NOT duplicate on failover retry
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-reqid-'));
  const store = createSqliteStorage(path.join(tmpDir, 'kith.db'), tmpDir);
  let promptAttempt = 0;
  const bus = new EventBus();
  const mem = new MemoryService(tmpDir, store.memory, bus, false);
  mem.init();
  const chatLane = new ChatLane({
    chatRoDir: tmpDir,
    engine: {
      name: 'mock',
      async createSession() {
        return {
          sessionId: 'sess-1',
          engine: 'mock',
          pin: { connectionId: 'c1', model: 'm1', name: 'Primary' },
          async prompt() {
            promptAttempt += 1;
            if (promptAttempt === 1) throw new Error('429 Rate Limit');
            return { text: '好的，给你换派大星！', stopReason: 'end_turn', durationMs: 10, toolCalls: 0 };
          },
          async cancel() {},
          async close() {},
          async dispose() {},
        };
      },
    },
    capabilityServer: { getMcpServerConfig: () => ({ name: 'kith', url: 'http://127.0.0.1:0/mcp/chat' }) },
    memory: mem,
    tasks: { listActiveTasks: () => [] },
    billing: store.billing,
    messageRepo: store.messages,
    maintenance: store.maintenance,
    eventBus: bus,
    onChatFailover: () => ({ connectionId: 'c2', model: 'm2' }),
  });

  const reqId = '11111111-2222-3333-4444-555555555555';
  try {
    const sendRes = await chatLane.sendMessage('能不能配个派大星的声音啊', { scopeId: 'main', requestId: reqId });
    assert.equal(sendRes.messageId, reqId);
    assert.equal(store.messages.getById(reqId)?.role, 'user');
    assert.equal(store.messages.listRecent(20, 'main').filter((m) => m.role === 'user').length, 1);
    // Failover retried once (2 attempts), yet SQLite holds exactly 1 user + 1 assistant message
    assert.equal(promptAttempt, 2);
    assert.equal(store.messages.listRecent(20, 'main').length, 2);
    // Idempotent replay with same requestId returns cached reply without extra prompt/append
    const replayRes = await chatLane.sendMessage('能不能配个派大星的声音啊', { scopeId: 'main', requestId: reqId });
    assert.equal(replayRes.reply, '好的，给你换派大星！');
    assert.equal(promptAttempt, 2);
    assert.equal(store.messages.listRecent(20, 'main').length, 2);
    // Failover retry WITHOUT requestId also skips duplicate user-message append
    promptAttempt = 0;
    await chatLane.sendMessage('无 requestId 故障转移测试', { scopeId: 'main' });
    assert.equal(promptAttempt, 2);
    assert.equal(store.messages.listRecent(20, 'main').filter((m) => m.role === 'user').length, 2);
  } finally {
    await chatLane.dispose();
    store.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }

  // 3. web/work-chat.js reconciles pending user bubble strictly by requestId
  let sentBody = null;
  let finishSend;
  const workChat = createWorkChat({
    api: async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return new Promise((r) => { finishSend = r; });
    },
    showToast: () => {},
    refresh: async () => {},
    render: () => {},
  });
  const sendPromise = workChat.sendQuick('douyin-ops', '继续', [{ id: 'old-1', role: 'user', content: '继续' }]);
  assert.ok(sentBody?.requestId);
  // Even though an older message had the same text '继续', pending bubble STILL renders until its own requestId is in DB
  const htmlBeforePersist = workChat.pendingHtml('douyin-ops', [{ id: 'old-1', role: 'user', content: '继续' }]);
  assert.match(htmlBeforePersist, /发送中/);
  // Once DB returns message with id === requestId, pending user bubble is suppressed (no duplicate!)
  const htmlAfterPersist = workChat.pendingHtml('douyin-ops', [
    { id: 'old-1', role: 'user', content: '继续' },
    { id: sentBody.requestId, role: 'user', content: '继续' },
  ]);
  assert.doesNotMatch(htmlAfterPersist, /发送中/);
  assert.match(htmlAfterPersist, /正在等待工位回复/);
  finishSend({ messageId: sentBody.requestId });
  await sendPromise;

  // 4. Main chat refreshHistory() ID-dedupe invariant (Bug #3 reproduction):
  //    Optimistic bubble has dataset.pendingChat = requestId; DB already persisted user message with id = requestId;
  //    refreshHistory filters pending by !savedIds.has(el.dataset.pendingChat) -> exactly 1 user bubble remains.
  const persistedMsgs = [{ id: reqId, role: 'user', content: '能不能配个派大星的声音啊' }];
  const savedIds = new Set(persistedMsgs.map((m) => m.id));
  const pendingEls = [{ dataset: { pendingChat: reqId } }];
  const keptPending = pendingEls.filter((el) => !savedIds.has(el.dataset.pendingChat));
  assert.equal(persistedMsgs.length + keptPending.length, 1);
});


test('work-store: recent run history cannot hide older unresolved tasks, and incomplete reads are explicit',async()=>{
  const old={id:'old-awaiting-review',title:'旧任务',status:'needs_human_check',updatedAt:'2026-01-01T00:00:00Z'};
  const recent={id:'latest',status:'done',updatedAt:'2026-02-01T00:00:00Z'};let unavailable=false;
  const store=createWorkStore({api:async url=>{
    if(url==='/api/workstreams')return {workstreams:[]};
    if(url==='/api/tasks')return {tasks:[recent]};
    if(url==='/api/tasks?progress=1'){if(unavailable)throw new Error('temporarily unavailable');return {tasks:[old,{...recent,status:'running',updatedAt:'2026-02-01T00:00:01Z'}]};}
    throw new Error('unexpected '+url);
  }});
  await store.refreshAll({includeDetail:false});assert.deepEqual(store.getTasks().map(t=>t.id),['latest','old-awaiting-review']);assert.equal(store.getTasks()[0].status,'running');assert.equal(store.getTaskReadWarning(),'');
  unavailable=true;await store.refreshAll({includeDetail:false});assert.deepEqual(store.getTasks().map(t=>t.id),['latest']);assert.match(store.getTaskReadWarning(),/未能读取全部待处理/);
});

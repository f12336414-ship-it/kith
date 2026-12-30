import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoalMainChat, findOverlappingRecurringGoal } from '../dist/runtime/goal-main-chat.js';

function makeChatStore() {
  const messages = [];
  const requests = new Map();
  let seq = 0;
  return {
    messages,
    submit(requestId, text, at) {
      const msg = { id: `m-${++seq}`, requestId, role: 'user', text, at };
      messages.push(msg);
      requests.set(requestId, { requestId, messageId: msg.id, text, proposal: null, retryCount: 0, state: 'queued', reply: null });
      return msg;
    },
    claim() {
      for (const req of requests.values()) {
        if (req.state === 'queued') {
          req.state = 'running';
          return req;
        }
      }
      return null;
    },
    saveProposal(c, proposal) {
      c.proposal = proposal;
      return true;
    },
    finish(c, text, _goalId, at) {
      c.state = 'completed';
      const reply = { id: `r-${++seq}`, requestId: c.requestId, role: 'assistant', text, at };
      c.reply = reply;
      messages.push(reply);
      return true;
    },
    recentBefore() { return []; },
    searchBefore() { return []; },
    history() { return messages; },
    getReply(requestId) { return requests.get(requestId)?.reply ?? null; },
    getRequestState(requestId) { return requests.get(requestId)?.state ?? null; },
  };
}

test('GoalMainChat injects bounded non-archived goal status summary without raw objective dumps', async () => {
  const now = 1_800_000_000_000;
  const dueAt = now + 6 * 3600_000;
  const chat = makeChatStore();
  let capturedPrompt = '';

  const goals = [
    {
      id: 'owner:csdn-read',
      revision: 1,
      state: 'active',
      definition: {
        id: 'owner:csdn-read',
        kind: 'recurring',
        title: 'CSDN 内容运营（只读追踪）',
        objective: 'RAW_OBJECTIVE_SHOULD_NOT_LEAK_'.repeat(300),
        acceptance: ['ok'],
        constraints: [],
        authorizationRef: 'auth:csdn-read',
        requiredCapabilities: ['goal.compute', 'browser.read'],
        triggerSpec: [
          { id: 'manual', kind: 'manual', overlap: 'skip' },
          { id: 'schedule', kind: 'interval', startAt: dueAt, intervalMs: 21600_000, overlap: 'skip' },
        ],
      },
    },
    {
      id: 'owner:needs-auth',
      revision: 1,
      state: 'paused',
      definition: {
        id: 'owner:needs-auth',
        kind: 'once',
        title: '待授权任务',
        objective: 'obj',
        acceptance: ['ok'],
        constraints: [],
        authorizationRef: 'auth:missing',
        requiredCapabilities: ['csdn.publish'],
        triggerSpec: null,
      },
    },
    {
      id: 'owner:stuck',
      revision: 1,
      state: 'active',
      definition: {
        id: 'owner:stuck',
        kind: 'once',
        title: '卡住的盘点',
        objective: 'obj',
        acceptance: ['ok'],
        constraints: [],
        authorizationRef: null,
        requiredCapabilities: ['goal.compute'],
        triggerSpec: null,
      },
    },
    {
      id: 'legacy:old',
      revision: 1,
      state: 'archived',
      definition: {
        id: 'legacy:old',
        kind: 'recurring',
        title: '旧版已归档',
        objective: 'ARCHIVED_SECRET',
        acceptance: [],
        constraints: [],
        authorizationRef: null,
        requiredCapabilities: ['capability.unresolved'],
        triggerSpec: null,
      },
    },
  ];

  const main = new GoalMainChat({
    chat,
    port: {
      listGoals: () => goals,
      listRuns: () => [
        { id: 'run-stuck', goalId: 'owner:stuck', state: 'active', mode: 'paused', acceptedEvidence: null },
      ],
    },
    authorization: (id) => id === 'auth:csdn-read'
      ? { id, goalId: 'owner:csdn-read', goalRevision: 1, revision: 1, validFrom: now - 1000, validUntil: now + 86400_000, revokedAt: null, rules: [] }
      : null,
    nextDue: (g, _r, t) => (g === 'owner:csdn-read' && t === 'schedule' ? dueAt : null),
    verifications: (runId) => runId === 'run-stuck' ? [{ subject: 'task', id: 't1', state: 'blocked', reason: 'acceptance_not_verified' }] : [],
    model: () => ({
      prompt: async (prompt) => {
        capturedPrompt = prompt;
        return { text: JSON.stringify({ kind: 'reply', text: '已看到状态' }), stopReason: 'stop', toolCalls: 0 };
      },
      stop: async () => ({ confirmed: true, evidence: 'stopped' }),
    }),
    createGoal: () => {},
    knownCapabilities: () => ['goal.compute', 'browser.read'],
    sanitize: (s) => s,
    now: () => now,
  });

  const res = await main.ask('req-1', 'CSDN怎么不发帖了', 3000);
  assert.equal(res.reply, '已看到状态');
  assert.ok(!capturedPrompt.includes('RAW_OBJECTIVE_SHOULD_NOT_LEAK_'));
  assert.ok(!capturedPrompt.includes('旧版已归档'));
  assert.ok(capturedPrompt.includes('The goals field is a read-only summary'));

  const jsonStart = capturedPrompt.indexOf('{"recent":');
  assert.ok(jsonStart > 0);
  const payload = JSON.parse(capturedPrompt.slice(jsonStart));
  assert.equal(payload.goals.length, 3);

  const csdn = payload.goals.find((g) => g.id === 'owner:csdn-read');
  assert.equal(csdn.authorized, 'valid');
  assert.deepEqual(csdn.capabilities, ['goal.compute', 'browser.read']);
  assert.deepEqual(csdn.triggers, ['manual', 'interval:360m']);
  assert.equal(csdn.nextDueAt, new Date(dueAt).toISOString());
  assert.equal(csdn.latestRun, null);

  const needsAuth = payload.goals.find((g) => g.id === 'owner:needs-auth');
  assert.equal(needsAuth.authorized, 'required');

  const stuck = payload.goals.find((g) => g.id === 'owner:stuck');
  assert.equal(stuck.authorized, 'not_required');
  assert.deepEqual(stuck.latestRun, {
    id: 'run-stuck',
    state: 'active',
    mode: 'paused',
    accepted: false,
    displayStatus: 'paused',
    displayLabel: '已暂停',
    needsUserAction: true,
    displayReason: 'Run is paused by user',
    counts: {
      total: 0,
      activeRunning: 0,
      autoRecovering: 0,
      verifying: 0,
      pendingAction: 0,
      accepted: 0,
      failed: 0,
      cancelled: 0,
    },
    blockedVerifications: ['acceptance_not_verified'],
  });
});

test('GoalMainChat emits sanitized diagnostic error when propose fails', async () => {
  const chat = makeChatStore();
  const logged = [];
  const main = new GoalMainChat({
    chat,
    port: { listGoals: () => [], listRuns: () => [] },
    onError: (msg) => logged.push(msg),
    model: () => ({
      prompt: async () => { throw new Error('upstream timeout token=SECRET_VALUE_123'); },
      stop: async () => ({ confirmed: true, evidence: 'stopped' }),
    }),
    createGoal: () => {},
    knownCapabilities: () => ['goal.compute'],
    sanitize: (s) => s.replace('SECRET_VALUE_123', '[REDACTED]'),
    now: () => 1_800_000_000_000,
  });

  const res = await main.ask('req-err', '你好', 3000);
  assert.equal(res.reply, '这次意图或模型连接暂未核实，未声称完成目标。请稍后重试。');
  assert.equal(logged.length, 1);
  assert.ok(logged[0].startsWith('main_chat_failed:Error: upstream timeout token=[REDACTED]'));
  assert.ok(!logged[0].includes('SECRET_VALUE_123'));
});

test('GoalMainChat asks for confirmation instead of creating an overlapping recurring goal', async () => {
  const existing = [{
    id: 'owner:csdn-read',
    revision: 1,
    state: 'active',
    definition: {
      id: 'owner:csdn-read',
      kind: 'recurring',
      title: 'CSDN 内容运营（账号 m0_59392335 定时追踪）',
      objective: 'read',
      acceptance: ['ok'],
      constraints: [],
      authorizationRef: 'auth:csdn-read',
      requiredCapabilities: ['goal.compute', 'browser.read'],
      authorizationProposal: [{ id: 'r1', capability: 'browser.read', target: 'https://mp.csdn.net', targetMatch: 'origin', maxRisk: 'low', mode: 'automatic' }],
      triggerSpec: [{ id: 'manual', kind: 'manual', overlap: 'skip' }],
    },
  }];

  // Pure helper checks
  assert.equal(findOverlappingRecurringGoal(existing, { kind: 'once', capabilities: ['csdn.publish'], targets: ['csdn:m0_59392335'] }, '帮我发一篇')?.id ?? null, null);
  assert.equal(findOverlappingRecurringGoal(existing, { kind: 'recurring', capabilities: ['browser.read'], targets: ['https://x.com'] }, '每天看 X')?.id ?? null, null);
  assert.equal(findOverlappingRecurringGoal(existing, { kind: 'recurring', capabilities: ['csdn.publish'], targets: ['csdn:m0_59392335'] }, '每天都要去发帖，优先 kith')?.id, 'owner:csdn-read');
  assert.equal(findOverlappingRecurringGoal(existing, { kind: 'recurring', capabilities: ['csdn.publish'], targets: ['csdn:m0_59392335'] }, '确认新建：每天 20:00 发 CSDN 帖子')?.id ?? null, null);
  assert.equal(findOverlappingRecurringGoal(existing, { kind: 'recurring', capabilities: ['csdn.publish'], targets: ['csdn:m0_59392335'] }, '请创建长期目标（每隔 360 分钟）：CSDN')?.id ?? null, null);

  // End-to-end GoalMainChat gate
  const chat = makeChatStore();
  let created = 0;
  const main = new GoalMainChat({
    chat,
    port: {
      listGoals: () => existing,
      getGoal: () => null,
      listRuns: () => [],
      enqueue: () => ({}),
    },
    model: () => ({
      prompt: async () => ({
        text: JSON.stringify({
          kind: 'goal',
          title: 'CSDN 每日发帖（优先 Kith 选题）',
          goalKind: 'recurring',
          acceptance: ['每天发帖'],
          capabilities: ['goal.compute', 'csdn.publish'],
          authorizationTargets: [{ capability: 'csdn.publish', target: 'csdn:m0_59392335', maxRisk: 'high', mode: 'automatic' }],
        }),
        stopReason: 'stop',
        toolCalls: 0,
      }),
      stop: async () => ({ confirmed: true, evidence: 'stopped' }),
    }),
    createGoal: () => { created++; },
    knownCapabilities: () => ['goal.compute', 'browser.read', 'csdn.publish'],
    sanitize: (s) => s,
    now: () => 1_800_000_000_000,
  });

  const blocked = await main.ask('req-overlap', '每天都要去发帖，优先 kith', 3000);
  assert.equal(created, 0);
  assert.ok(blocked.reply.includes('CSDN 内容运营（账号 m0_59392335 定时追踪）'));
  assert.ok(blocked.reply.includes('确认新建'));

  const allowed = await main.ask('req-explicit', '确认新建：每天 20:00 发 CSDN 帖子，优先 Kith', 3000);
  assert.equal(created, 1);
  assert.ok(allowed.reply.includes('已登记目标：CSDN 每日发帖'));
});

test('GoalMainChat revise_goal handles cadence-only edits, content edits, and rejects legacy/archived goals', async () => {
  const existing = [
    {
      id: 'owner:csdn-post',
      revision: 1,
      state: 'active',
      definition: {
        id: 'owner:csdn-post',
        kind: 'recurring',
        title: 'CSDN 每日发帖',
        objective: '每天发帖',
        acceptance: ['每天发布 1 篇'],
        constraints: [],
        authorizationRef: 'auth:csdn-post',
        requiredCapabilities: ['goal.compute', 'csdn.publish'],
        authorizationProposal: [{ id: 'r1', capability: 'csdn.publish', target: 'csdn:m0_59392335', targetMatch: 'exact', maxRisk: 'high', mode: 'automatic' }],
        triggerSpec: [
          { id: 'manual', kind: 'manual', overlap: 'skip' },
          { id: 'schedule', kind: 'daily', startAt: 1000, scheduleLocalTime: '09:00', scheduleTimeZone: 'Asia/Shanghai', overlap: 'skip' },
        ],
      },
    },
    {
      id: 'legacy:old-csdn',
      revision: 1,
      state: 'paused',
      definition: {
        id: 'legacy:old-csdn',
        kind: 'recurring',
        title: '旧版 CSDN',
        objective: 'old',
        acceptance: ['ok'],
        constraints: [],
        authorizationRef: null,
        requiredCapabilities: ['capability.unresolved'],
        authorizationProposal: [],
        triggerSpec: null,
      },
    },
  ];

  const scheduleCalls = [];
  const reviseCalls = [];
  let modelReply = null;
  const chat = makeChatStore();
  const main = new GoalMainChat({
    chat,
    port: {
      listGoals: () => existing,
      getGoal: (id) => existing.find((g) => g.id === id) ?? null,
      listRuns: () => [],
      applySchedules: () => 1,
    },
    requestSchedule: (def, rev) => { scheduleCalls.push({ def, rev }); return true; },
    reviseGoal: (def, rev) => { reviseCalls.push({ def, rev }); return rev + 1; },
    model: () => ({
      prompt: async () => ({ text: JSON.stringify(modelReply), stopReason: 'stop', toolCalls: 0 }),
      stop: async () => ({ confirmed: true, evidence: 'stopped' }),
    }),
    createGoal: () => { throw Error('should not create a new goal'); },
    knownCapabilities: () => ['goal.compute', 'csdn.publish'],
    sanitize: (s) => s,
    now: () => 1_800_000_000_000,
  });

  // 1. Cadence-only change routes through requestSchedule and preserves authority.
  modelReply = { kind: 'revise_goal', goalId: 'owner:csdn-post' };
  const cadenceRes = await main.ask('rev-cadence', '把 CSDN 每日发帖改成每天晚上 20:00', 3000);
  assert.equal(scheduleCalls.length, 1);
  assert.equal(reviseCalls.length, 0);
  assert.equal(scheduleCalls[0].def.triggerSpec[1].scheduleLocalTime, '20:00');
  assert.ok(cadenceRes.reply.includes('原有授权已自动保留'));

  // 2. Content change routes through reviseGoal and prompts re-authorization.
  modelReply = {
    kind: 'revise_goal',
    goalId: 'owner:csdn-post',
    objective: '每天围绕 Kith 架构实战发布一篇技术文章',
    acceptance: ['发布 1 篇原创文章', '附代码依据'],
  };
  const contentRes = await main.ask('rev-content', '修改 CSDN 每日发帖目标为聚焦 Kith 架构实战', 3000);
  assert.equal(reviseCalls.length, 1);
  assert.equal(reviseCalls[0].def.objective, '每天围绕 Kith 架构实战发布一篇技术文章');
  assert.deepEqual(reviseCalls[0].def.acceptance, ['发布 1 篇原创文章', '附代码依据']);
  assert.ok(contentRes.reply.includes('v2'));
  assert.ok(contentRes.reply.includes('重新确认授权'));

  // 3. Legacy goal rejected cleanly.
  modelReply = { kind: 'revise_goal', goalId: 'legacy:old-csdn', title: '新标题' };
  const legacyRes = await main.ask('rev-legacy', '修改旧版 CSDN 标题', 3000);
  assert.equal(reviseCalls.length, 1);
  assert.ok(legacyRes.reply.includes('不支持直接修订'));
});

test('GoalMainChat supports run_goal, pause_goal, and resume_goal with authorization and legacy guards', async () => {
  const now = 1_800_000_000_000;
  const goals = [
    {
      id: 'owner:csdn-post',
      revision: 1,
      state: 'active',
      definition: {
        id: 'owner:csdn-post',
        kind: 'recurring',
        title: 'CSDN 每日发帖（优先 Kith 选题）',
        objective: 'post',
        acceptance: ['ok'],
        constraints: [],
        authorizationRef: 'auth:csdn-post',
        requiredCapabilities: ['goal.compute', 'csdn.publish'],
        authorizationProposal: [],
        triggerSpec: [{ id: 'manual', kind: 'manual', overlap: 'skip' }],
      },
    },
    {
      id: 'legacy:unresolved',
      revision: 1,
      state: 'paused',
      definition: {
        id: 'legacy:unresolved',
        kind: 'recurring',
        title: '旧版未核实任务',
        objective: 'old',
        acceptance: ['ok'],
        constraints: [],
        authorizationRef: null,
        requiredCapabilities: ['capability.unresolved'],
        authorizationProposal: [],
        triggerSpec: null,
      },
    },
  ];
  let authValid = true;
  const enqueued = [];
  const pauseCalls = [];
  let modelReply = null;
  const chat = makeChatStore();
  const main = new GoalMainChat({
    chat,
    port: {
      listGoals: () => goals,
      getGoal: (id) => goals.find((g) => g.id === id) ?? null,
      listRuns: () => [],
      enqueue: (g, key, trig) => { enqueued.push({ g, key, trig }); return { goalId: g, key }; },
      pauseGoal: (g, paused, rev) => {
        pauseCalls.push({ g, paused, rev });
        const target = goals.find((x) => x.id === g);
        if (target) target.state = paused ? 'paused' : 'active';
        return true;
      },
    },
    authorization: () => authValid
      ? { id: 'auth:csdn-post', goalId: 'owner:csdn-post', goalRevision: 1, revision: 1, validFrom: now - 1000, validUntil: now + 86400_000, revokedAt: null, rules: [] }
      : null,
    model: () => ({
      prompt: async () => ({ text: JSON.stringify(modelReply), stopReason: 'stop', toolCalls: 0 }),
      stop: async () => ({ confirmed: true, evidence: 'stopped' }),
    }),
    createGoal: () => { throw Error('should not create a new goal'); },
    knownCapabilities: () => ['goal.compute', 'csdn.publish'],
    sanitize: (s) => s,
    now: () => now,
  });

  // 1. Authorized active goal executes immediately.
  modelReply = { kind: 'run_goal', goalId: 'owner:csdn-post' };
  const runRes = await main.ask('run-now', '现在就可以让 csdn 发帖看看', 3000);
  assert.deepEqual(enqueued, [{ g: 'owner:csdn-post', key: 'chat:run-now', trig: 'manual' }]);
  assert.ok(runRes.reply.includes('已立即触发目标'));

  // 2. Unauthorized goal refuses to enqueue.
  authValid = false;
  const blockedRes = await main.ask('run-unauth', '再跑一次 csdn', 3000);
  assert.equal(enqueued.length, 1);
  assert.ok(blockedRes.reply.includes('尚未完成当前版本授权'));

  // 3. Pause and resume work directly.
  modelReply = { kind: 'pause_goal', goalId: 'owner:csdn-post' };
  const pauseRes = await main.ask('pause-1', '先暂停 csdn', 3000);
  assert.ok(pauseRes.reply.includes('已暂停目标'));

  modelReply = { kind: 'resume_goal', goalId: 'owner:csdn-post' };
  const resumeRes = await main.ask('resume-1', '恢复 csdn', 3000);
  assert.ok(resumeRes.reply.includes('已恢复目标'));
  assert.deepEqual(pauseCalls, [
    { g: 'owner:csdn-post', paused: true, rev: 1 },
    { g: 'owner:csdn-post', paused: false, rev: 1 },
  ]);

  // 4. Unresolved legacy goal cannot be resumed from chat.
  modelReply = { kind: 'resume_goal', goalId: 'legacy:unresolved' };
  const legacyRes = await main.ask('resume-legacy', '恢复旧版任务', 3000);
  assert.equal(pauseCalls.length, 2);
  assert.ok(legacyRes.reply.includes('尚未核实能力'));
});

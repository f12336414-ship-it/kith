import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractFrontmatter,
  summarizeObjective,
  formatShortSchedule,
  humanCapability,
  buildAdoptDraft,
  findAdoptedGoal,
  matchesStateFilter,
  latestRunIssue,
  activeTriggerStatus,
  latestFailedRunIssue,
  runFailureDetails,
  extractEditableSchedule,
} from '../web/goal-app-tasks.js';
import { goalReasonText } from '../web/goal-user-panels.js';
import { GoalLegacyReview } from '../dist/runtime/goal-legacy-review.js';
import { createGoalRuntimeRoutes } from '../dist/adapters/channels/web-routes-goal-runtime.js';
import { HttpError } from '../dist/adapters/channels/web-http.js';

test('extractFrontmatter parses YAML key-value pairs and strips header cleanly', () => {
  const raw = [
    '---',
    'status: active',
    'autonomy: draft',
    'platform: CSDN',
    '---',
    '',
    '# CSDN 内容运营',
    '',
    '## 目标与定位',
    '专注 CSDN 中文硬核技术博客内容运营。',
  ].join('\n');

  const parsed = extractFrontmatter(raw);
  assert.deepEqual(parsed.meta, [
    ['status', 'active'],
    ['autonomy', 'draft'],
    ['platform', 'CSDN'],
  ]);
  assert.ok(parsed.body.startsWith('# CSDN 内容运营'));
  assert.ok(!parsed.body.includes('autonomy: draft'));

  const plain = extractFrontmatter('直接整理今天的资料。');
  assert.deepEqual(plain.meta, []);
  assert.equal(plain.body, '直接整理今天的资料。');
});

test('summarizeObjective strips frontmatter, markdown syntax, intake prefixes, and duplicate headings', () => {
  const csdnRaw = [
    '---',
    'status: active',
    'autonomy: draft',
    'platform: CSDN',
    '---',
    '',
    '# CSDN 内容运营',
    '',
    '## 目标与定位',
    '专注 **CSDN** 中文硬核技术博客内容运营（账号 `m0_59392335`），聚焦 AI Agent、MCP 与工程实战。',
    '',
    '## 每日节奏',
    '- 每天 20:00 更新',
  ].join('\n');

  const summary = summarizeObjective(csdnRaw, 'CSDN 内容运营');
  assert.ok(!summary.includes('---'));
  assert.ok(!summary.includes('autonomy:'));
  assert.ok(!summary.includes('**'));
  assert.ok(!summary.includes('`'));
  assert.ok(!summary.includes('目标与定位'));
  assert.ok(summary.startsWith('专注 CSDN 中文硬核技术博客内容运营'));

  const intakeRaw = '请创建一次性目标：盘点当前本地目标执行链路核心组件职责，输出简明结构化总结。';
  assert.equal(
    summarizeObjective(intakeRaw, '盘点组件职责'),
    '盘点当前本地目标执行链路核心组件职责，输出简明结构化总结。'
  );

  const longRaw = '这是一段很长的目标说明。'.repeat(20);
  const truncated = summarizeObjective(longRaw);
  assert.ok(truncated.length <= 160);
  assert.ok(truncated.endsWith('…'));
});

test('formatShortSchedule converts intervals into concise human-readable badges', () => {
  assert.equal(formatShortSchedule({ kind: 'once' }), '一次性');
  assert.equal(formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'manual', kind: 'manual' }] }), '手动触发');
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'manual', kind: 'manual' }, { id: 'p1', kind: 'interval', intervalMs: 21600000 }] }),
    '每 6 小时'
  );
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'p2', kind: 'interval', intervalMs: 14400000 }] }),
    '每 4 小时'
  );
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'p3', kind: 'interval', intervalMs: 1800000 }] }),
    '每 30 分钟'
  );
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'p4', kind: 'interval', intervalMs: 86400000 }] }),
    '每 1 天'
  );
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'd1', kind: 'daily', scheduleLocalTime: '20:00' }] }),
    '每天 20:00'
  );
});

test('humanCapability maps known identifiers and preserves unknown ones', () => {
  assert.equal(humanCapability('goal.compute'), '本地分析与计算');
  assert.equal(humanCapability('capability.unresolved'), '待核实能力');
  assert.equal(humanCapability('csdn.write'), 'CSDN 发布 / 草稿');
  assert.equal(humanCapability('custom.tool'), 'custom.tool');
});

test('buildAdoptDraft extracts clean editable objective, interval, and real acceptance', () => {
  const legacyRecurring = {
    kind: 'recurring',
    title: 'X 热点雷达与运营',
    objective: '---\nstatus: active\nautonomy: draft\n---\n\n# X 热点雷达与运营\n\n## 目标与定位\n定期只读浏览 X 抓取 AI 热点。',
    acceptance: ['原目标及验收条件需核实；历史记录不视为新执行证明'],
    triggerSpec: [
      { id: 'manual', kind: 'manual' },
      { id: 'p1', kind: 'interval', intervalMs: 14400000, objective: '@MBene99866 只读巡检' },
    ],
  };
  const draft = buildAdoptDraft(legacyRecurring);
  assert.equal(draft.kind, 'recurring');
  assert.equal(draft.intervalMinutes, 240);
  assert.ok(draft.objective.includes('X 热点雷达与运营'));
  assert.ok(draft.objective.includes('定期只读浏览 X 抓取 AI 热点。'));
  assert.ok(draft.objective.includes('定时计划：@MBene99866 只读巡检'));
  assert.ok(!draft.objective.includes('autonomy: draft'));
  assert.equal(draft.acceptance, '按计划完成目标并提供可核实的结果');

  const onceGoal = {
    kind: 'once',
    title: '整理报告',
    objective: '请创建一次性目标：整理今天的实验报告。',
    acceptance: ['输出 Markdown 总结'],
    triggerSpec: null,
  };
  const onceDraft = buildAdoptDraft(onceGoal);
  assert.equal(onceDraft.kind, 'once');
  assert.equal(onceDraft.intervalMinutes, '');
  assert.equal(onceDraft.acceptance, '输出 Markdown 总结');
});

test('GoalLegacyReview.inspect reports blocker reasons and review-legacy route surfaces clear 409 message', async () => {
  const pausedGoal = { id: 'legacy:x-ops', revision: 1, state: 'paused', definition: { id: 'legacy:x-ops', kind: 'recurring', title: 'X', objective: 'obj', acceptance: [], constraints: [], requiredCapabilities: ['capability.unresolved'], authorizationRef: null, triggerSpec: null } };
  let unmapped = 1;
  let evidence = 'requires_bounded_review';
  const review = new GoalLegacyReview({
    goal: () => pausedGoal,
    legacy: () => ({ sourceTable: 'workstreams', originalState: 'active', unmappedTriggerCount: unmapped, historicalEffectCount: 0, historicalWriteTaskCount: 0, metadata: { objectiveEvidence: evidence }, history: [] }),
    open: () => { throw Error('should not invoke model when blocked'); },
    capabilities: () => [],
    resources: () => [],
    revise: () => 2,
    sanitize: (s) => s,
    now: () => Date.now(),
  });

  const blocked = review.inspect('legacy:x-ops');
  assert.equal(blocked?.canAutoReview, false);
  assert.equal(blocked?.reasons.length, 2);
  assert.ok(blocked?.reasons[0].includes('1 条旧版触发条件未自动迁移'));
  assert.ok(blocked?.reasons[1].includes('原工位说明过长或受限'));

  const route = createGoalRuntimeRoutes({
    port: {
      listGoals: () => [pausedGoal], listRuns: () => [], listTasks: () => [], attempts: () => [],
      workers: () => [], listOccurrences: () => [], events: () => [],
    },
    store: { cursor: () => null },
    createGoal: () => {},
    installRoot: () => false,
    pendingApprovals: () => [],
    resolveApproval: () => false,
    legacyReview: (id, r) => review.prepare(id, r),
    legacyReviewStatus: (id) => review.inspect(id),
    isStopped: () => false,
    emergencyStop: () => false,
    sanitize: (s) => s,
  });

  await assert.rejects(
    () => route.handle({
      url: new URL('http://127.0.0.1:3190/api/goal-runtime/goals/legacy%3Ax-ops/review-legacy'),
      method: 'POST',
      ownerSessionKey: 'owner-1',
      authenticated: true,
      readJson: async () => ({ revision: 1 }),
      res: { setHeader: () => {} },
      sendJson: () => {},
    }),
    (err) => err instanceof HttpError && err.statusCode === 409 && err.message.includes('1 条旧版触发条件未自动迁移')
  );

  unmapped = 0;
  evidence = 'project_snapshot';
  assert.deepEqual(review.inspect('legacy:x-ops'), { canAutoReview: true, reasons: [], originalState: 'active' });
});

test('findAdoptedGoal ignores existing and legacy goals and prefers expected kind', () => {
  const existingIds = new Set(['owner:old', 'legacy:csdn']);
  assert.equal(
    findAdoptedGoal([
      { id: 'owner:old', kind: 'recurring', legacy: false },
      { id: 'legacy:csdn', kind: 'recurring', legacy: true },
      { id: 'legacy:new', kind: 'recurring', legacy: true },
    ], existingIds, 'recurring'),
    null
  );

  const match = findAdoptedGoal([
    { id: 'owner:old', kind: 'recurring', legacy: false },
    { id: 'owner:once-new', kind: 'once', legacy: false },
    { id: 'owner:rec-new', kind: 'recurring', legacy: false },
  ], existingIds, 'recurring');
  assert.equal(match?.id, 'owner:rec-new');

  const fallback = findAdoptedGoal([
    { id: 'owner:once-only', kind: 'once', legacy: false },
  ], existingIds, 'recurring');
  assert.equal(fallback?.id, 'owner:once-only');
});

test('matchesStateFilter hides archived goals from default view while keeping runs and explicit archived filter working', () => {
  assert.equal(matchesStateFilter({ state: 'active' }, 'recurring', 'all'), true);
  assert.equal(matchesStateFilter({ state: 'paused' }, 'recurring', 'all'), true);
  assert.equal(matchesStateFilter({ state: 'completed' }, 'once', 'all'), true);
  assert.equal(matchesStateFilter({ state: 'archived' }, 'recurring', 'all'), false);
  assert.equal(matchesStateFilter({ state: 'archived' }, 'recurring', 'archived'), true);
  assert.equal(matchesStateFilter({ state: 'active' }, 'recurring', 'archived'), false);
  assert.equal(matchesStateFilter({ state: 'active', accepted: false }, 'runs', 'all'), true);
  assert.equal(matchesStateFilter({ state: 'verifying', accepted: false }, 'runs', 'running'), true);
  assert.equal(matchesStateFilter({ state: 'succeeded', accepted: true }, 'runs', 'accepted'), true);
  assert.equal(matchesStateFilter({ state: 'cancelled', accepted: false }, 'runs', 'failed'), true);
});

test('latestRunIssue surfaces paused and verification-blocked active runs and ignores finished runs', () => {
  assert.equal(latestRunIssue({ runs: [] }, 'g1'), null);
  assert.equal(
    latestRunIssue({
      runs: [{ id: 'r-ok', goalId: 'g1', state: 'succeeded', mode: 'running', verifications: [], tasks: [] }],
    }, 'g1'),
    null
  );
  assert.equal(
    latestRunIssue({
      runs: [{ id: 'r-cancel', goalId: 'g1', state: 'cancelled', mode: 'paused', verifications: [{ state: 'blocked', reason: 'acceptance_not_verified' }], tasks: [] }],
    }, 'g1'),
    null
  );
  const issue = latestRunIssue({
    runs: [{
      id: 'r-stuck',
      goalId: 'g1',
      state: 'active',
      mode: 'paused',
      verifications: [{ state: 'blocked', reason: 'acceptance_not_verified' }],
      tasks: [{ blocker: null }],
    }],
  }, 'g1');
  assert.ok(issue);
  assert.equal(issue.runId, 'r-stuck');
  assert.equal(issue.paused, true);
  assert.equal(issue.blockedVerifications, 1);
  assert.deepEqual(issue.pills, ['执行已暂停', '验收未通过']);
  assert.ok(issue.details.some((d) => d.includes('已暂停')));
  assert.ok(issue.details.some((d) => d.includes('独立验收未通过')));
});

test('latestFailedRunIssue and runFailureDetails surface incident reasons for failed runs only', () => {
  const snapshot = {
    runs: [
      {
        id: 'r-fail',
        goalId: 'g-x',
        state: 'failed',
        tasks: [
          { id: 't-1', state: 'failed', incidents: [] },
          { id: 't-2', state: 'cancelled', incidents: [] },
        ],
      },
      { id: 'r-ok', goalId: 'g-ok', state: 'succeeded', tasks: [{ id: 't-ok', state: 'succeeded', incidents: [] }] },
    ],
    incidents: [
      {
        id: 'inc-1',
        affectedTaskIds: ['t-1'],
        evidence: { taskId: 't-1', code: 'goal_worker_tool_limit', detail: 'limit hit at 24 calls', at: 200 },
      },
    ],
  };

  assert.equal(latestFailedRunIssue(snapshot, 'g-ok'), null);
  const issue = latestFailedRunIssue(snapshot, 'g-x');
  assert.ok(issue);
  assert.equal(issue.runId, 'r-fail');
  assert.ok(issue.details[0].includes('超出工具调用上限'));
  assert.ok(issue.details[0].includes('limit hit at 24 calls'));
  assert.equal(runFailureDetails(snapshot, snapshot.runs[0]).length, 1);
  assert.ok(goalReasonText('goal_worker_tool_limit').includes('工具调用上限'));
});

test('activeTriggerStatus and POST /goals/:id/run report live queued, planning, running, and overlap skipped states', async () => {
  assert.equal(activeTriggerStatus({ runs: [], occurrences: [] }, 'g1'), null);
  assert.deepEqual(
    activeTriggerStatus({ runs: [], occurrences: [{ goalId: 'g1', state: 'queued' }] }, 'g1'),
    { kind: 'queued', label: '排队中…', detail: '已入队，正在等待规划调度…', runId: null },
  );
  assert.equal(
    activeTriggerStatus({ runs: [], occurrences: [{ goalId: 'g1', state: 'planning' }] }, 'g1')?.label,
    '规划中…',
  );
  assert.deepEqual(
    activeTriggerStatus({ runs: [{ id: 'r1', goalId: 'g1', state: 'active' }], occurrences: [{ goalId: 'g1', state: 'planning' }] }, 'g1'),
    { kind: 'running', label: '后台执行中', detail: '当前有执行正在后台推进，点击右侧按钮查看实时步骤与回执。', runId: 'r1' },
  );

  let callCount = 0;
  const route = createGoalRuntimeRoutes({
    port: {
      getGoal: (id) => id === 'g1' ? { id, revision: 1, state: 'active', definition: { id, kind: 'recurring', triggerSpec: [{ id: 'manual', kind: 'manual', overlap: 'skip' }] } } : null,
      enqueue: () => {
        callCount++;
        return callCount === 1
          ? { goalId: 'g1', key: 'k1', state: 'queued', reason: null }
          : { goalId: 'g1', key: 'k2', state: 'skipped', reason: 'overlap' };
      },
      listGoals: () => [], listRuns: () => [], listTasks: () => [], attempts: () => [],
      workers: () => [], listOccurrences: () => [], events: () => [],
    },
    store: { cursor: () => null },
    createGoal: () => {},
    installRoot: () => false,
    pendingApprovals: () => [],
    resolveApproval: () => false,
    isStopped: () => false,
    emergencyStop: () => false,
    sanitize: (s) => s,
  });

  let status = 0, payload = null;
  const runReq = (reqId) => route.handle({
    url: new URL('http://127.0.0.1:3190/api/goal-runtime/goals/g1/run'),
    method: 'POST',
    ownerSessionKey: 'owner-1',
    authenticated: true,
    readJson: async () => ({ requestId: reqId }),
    res: { setHeader: () => {} },
    sendJson: (s, p) => { status = s; payload = p; },
  });

  await runReq('req-1');
  assert.equal(status, 200);
  assert.deepEqual(payload, { accepted: true, queued: true, state: 'queued', reason: null });

  await runReq('req-2');
  assert.equal(status, 200);
  assert.deepEqual(payload, { accepted: true, queued: false, state: 'skipped', reason: 'overlap' });
});

test('extractEditableSchedule and POST /goals/:id/revise handle daily schedule and full content edits', async () => {
  assert.equal(extractEditableSchedule({ kind: 'once' }).editable, false);
  assert.deepEqual(
    extractEditableSchedule({
      kind: 'recurring',
      triggerSpec: [{ id: 'manual', kind: 'manual' }, { id: 'schedule', kind: 'daily', scheduleLocalTime: '09:00', scheduleTimeZone: 'Asia/Shanghai' }],
    }),
    { editable: true, mode: 'daily', dailyTime: '09:00', intervalMinutes: '360', timeZone: 'Asia/Shanghai', upstreamGoalId: '' }
  );
  assert.equal(
    extractEditableSchedule({
      kind: 'recurring',
      triggerSpec: [{ id: 'manual', kind: 'manual' }, { id: 'p1', kind: 'interval', intervalMs: 21600000 }],
    }).intervalMinutes,
    '360'
  );
  assert.equal(
    extractEditableSchedule({
      kind: 'recurring',
      triggerSpec: [{ id: 'manual', kind: 'manual' }, { id: 'p1', kind: 'interval', intervalMs: 3600000, objective: 'scoped' }],
    }).editable,
    false
  );

  let goal = {
    id: 'owner:csdn-post',
    revision: 1,
    state: 'active',
    definition: {
      id: 'owner:csdn-post',
      kind: 'recurring',
      title: 'CSDN 每日发帖',
      objective: '每天发帖',
      acceptance: ['发布 1 篇'],
      constraints: [],
      authorizationRef: 'auth:csdn-post',
      requiredCapabilities: ['goal.compute', 'csdn.publish'],
      authorizationProposal: [],
      triggerSpec: [
        { id: 'manual', kind: 'manual', overlap: 'skip' },
        { id: 'schedule', kind: 'daily', startAt: 1000, scheduleLocalTime: '09:00', scheduleTimeZone: 'Asia/Shanghai', overlap: 'skip' },
      ],
    },
  };
  let schedCalls = 0;
  let reviseCalls = 0;
  const route = createGoalRuntimeRoutes({
    port: {
      getGoal: () => goal,
      listGoals: () => [goal],
      listRuns: () => [],
      listTasks: () => [],
      attempts: () => [],
      workers: () => [],
      listOccurrences: () => [],
      events: () => [],
      applySchedules: () => 1,
      reviseGoal: (def, rev) => { reviseCalls++; goal = { ...goal, revision: rev + 1, definition: def }; return rev + 1; },
    },
    store: { cursor: () => null },
    createGoal: () => {},
    reviseGoal: (def, rev) => { reviseCalls++; goal = { ...goal, revision: rev + 1, definition: def }; return rev + 1; },
    requestSchedule: (def, rev) => { schedCalls++; goal = { ...goal, revision: rev + 1, definition: def }; return true; },
    installRoot: () => false,
    pendingApprovals: () => [],
    resolveApproval: () => false,
    isStopped: () => false,
    emergencyStop: () => false,
    sanitize: (s) => s,
  });

  const callRevise = async (body) => {
    let status = 0;
    let payload = null;
    await route.handle({
      url: new URL('http://127.0.0.1:3190/api/goal-runtime/goals/owner%3Acsdn-post/revise'),
      method: 'POST',
      ownerSessionKey: 'owner-1',
      authenticated: true,
      readJson: async () => body,
      res: { setHeader: () => {} },
      sendJson: (s, p) => { status = s; payload = p; },
    });
    return { status, payload };
  };

  // 1. Daily schedule-only edit preserves authorization via requestSchedule
  const schedRes = await callRevise({ revision: 1, schedule: { mode: 'daily', dailyTime: '20:00', timeZone: 'Asia/Shanghai' } });
  assert.equal(schedRes.status, 200);
  assert.equal(schedRes.payload.requiresReauthorization, false);
  assert.equal(schedCalls, 1);
  assert.equal(reviseCalls, 0);
  assert.equal(goal.definition.triggerSpec[1].scheduleLocalTime, '20:00');

  // 2. Content edit increments revision via reviseGoal and flags re-authorization
  const contentRes = await callRevise({
    revision: 2,
    title: 'CSDN 每日发帖（晚间版）',
    objective: '每天 20:00 围绕 Kith 发布一篇原创',
    acceptance: ['原创且通过质检'],
  });
  assert.equal(contentRes.status, 200);
  assert.equal(contentRes.payload.revision, 3);
  assert.equal(contentRes.payload.requiresReauthorization, true);
  assert.equal(reviseCalls, 1);
  assert.equal(goal.definition.title, 'CSDN 每日发帖（晚间版）');
});

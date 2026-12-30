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
  computeTaskMetrics,
  buildTaskRecoveryMarkup,
  buildPendingActionPanelMarkup,
  extractWorkerSummary,
  runHasActiveWork,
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
import {
  evaluateTaskDisplayStatus,
  evaluateRunDisplayStatus,
  availableRecoveryActions,
  deriveEvidenceRequirements,
} from '../dist/domain/goals/goal-recovery-policy.js';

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
  assert.equal(matchesStateFilter({ state: 'active', accepted: false }, 'runs', 'running'), true);
  assert.equal(matchesStateFilter({ state: 'verifying', accepted: false }, 'runs', 'running'), false);
  assert.equal(matchesStateFilter({ state: 'verifying', accepted: false }, 'runs', 'verifying'), true);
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

test('computeTaskMetrics separates running, auto-recovering, verifying, and pending actions without double-counting', () => {
  const snapshot = {
    goals: [
      { id: 'g1', state: 'active' },
      { id: 'g2', state: 'paused' },
    ],
    approvals: [{ id: 'ap-1' }],
    scopeRequests: [{ id: 'sc-1' }],
    runs: [
      {
        id: 'r-run',
        goalId: 'g1',
        state: 'active',
        mode: 'running',
        accepted: false,
        verifications: [],
        tasks: [{ id: 't-run', state: 'running', blocker: null }],
      },
      {
        id: 'r-blocked-verif',
        goalId: 'g1',
        state: 'verifying',
        mode: 'running',
        accepted: false,
        verifications: [{ subject: 'task', id: 't-bv', state: 'blocked', reason: 'missing_evidence' }],
        tasks: [{ id: 't-bv', state: 'verifying', blocker: null, displayStatus: { code: 'verifying', label: '验收中', reason: 'pending', needsUserAction: false } }],
      },
      {
        id: 'r-verif',
        goalId: 'g1',
        state: 'verifying',
        mode: 'running',
        accepted: false,
        verifications: [],
        tasks: [{ id: 't-v', state: 'verifying', blocker: null }],
      },
      {
        id: 'r-recover',
        goalId: 'g1',
        state: 'active',
        mode: 'running',
        accepted: false,
        verifications: [],
        tasks: [{ id: 't-rec', state: 'running', blocker: null, recoveryCount: 1, recoveryMode: 'collect_evidence', displayStatus: { code: 'auto_recovering', label: '自动补证中', reason: '缺少截图', needsUserAction: false } }],
      },
      {
        id: 'r-review',
        goalId: 'g1',
        state: 'active',
        mode: 'running',
        accepted: false,
        verifications: [{ subject: 'task', id: 't-hr', state: 'blocked', reason: 'human_review' }],
        tasks: [{ id: 't-hr', state: 'waiting', blocker: 'human_review', displayStatus: { code: 'pending_action', label: '待人工复核', reason: '需确认', needsUserAction: true } }],
      },
      {
        id: 'r-done',
        goalId: 'g1',
        state: 'succeeded',
        mode: 'running',
        accepted: true,
        verifications: [],
        tasks: [{ id: 't-done', state: 'succeeded', blocker: null }],
      },
    ],
  };

  const metrics = computeTaskMetrics(snapshot);
  assert.deepEqual(metrics, {
    activeGoals: 1,
    runningRuns: 1,
    autoRecoveringRuns: 1,
    pending: 4, // 1 approval + 1 scopeRequest + t-bv (blocked verification) + t-hr (human_review, counted once)
    pausedGoals: 1,
    acceptedRuns: 1,
  });

  assert.equal(matchesStateFilter(snapshot.runs[0], 'runs', 'running'), true);
  assert.equal(matchesStateFilter(snapshot.runs[1], 'runs', 'running'), false);
  assert.equal(matchesStateFilter(snapshot.runs[1], 'runs', 'pending_action'), true);
  assert.equal(matchesStateFilter(snapshot.runs[2], 'runs', 'running'), false);
  assert.equal(matchesStateFilter(snapshot.runs[2], 'runs', 'verifying'), true);
  assert.equal(matchesStateFilter(snapshot.runs[3], 'runs', 'auto_recovering'), true);
  assert.equal(matchesStateFilter(snapshot.runs[3], 'runs', 'running'), false);
  assert.equal(matchesStateFilter(snapshot.runs[4], 'runs', 'pending_action'), true);
  assert.equal(activeTriggerStatus({ runs: [snapshot.runs[1]], occurrences: [] }, 'g1')?.kind, 'pending_action');
  assert.equal(activeTriggerStatus({ runs: [snapshot.runs[2]], occurrences: [] }, 'g1')?.kind, 'verifying');
  assert.equal(activeTriggerStatus({ runs: [snapshot.runs[3]], occurrences: [] }, 'g1')?.kind, 'auto_recovering');
  assert.notEqual(activeTriggerStatus({ runs: [snapshot.runs[1]], occurrences: [] }, 'g1')?.label, '后台执行中');
});

test('buildTaskRecoveryMarkup renders auto-recovery badge, read-only hint, evidence checklist, dynamic actions, and history', () => {
  const run = {
    id: 'run-1',
    goalId: 'goal-1',
    revision: 3,
    verificationHistory: [
      {
        id: 'vh-1',
        subject: 'task',
        subjectId: 'task-1',
        runId: 'run-1',
        attemptId: 'att-1',
        verdict: 'rejected',
        reason: 'missing_evidence',
        decision: { verdict: 'rejected', summary: '缺少截图', issues: [{ code: 'missing_evidence', criterionId: '0', description: '缺图', evidenceRefs: [], missingEvidence: [] }] },
        at: 1700000000000,
      },
    ],
  };
  const recoveringTask = {
    id: 'task-1',
    state: 'running',
    blocker: null,
    recoveryCount: 1,
    recoveryMode: 'collect_evidence',
    repairFeedback: '补充缺失的网页截图证据',
    hasExternalEffects: false,
    latestAttemptId: 'att-1',
    displayStatus: { code: 'auto_recovering', label: '自动补证中', reason: '补充缺失的网页截图证据', needsUserAction: false },
    evidenceRequirements: [
      { id: 'req:read', kind: 'read_receipt', label: '网页读取回执', required: true },
      { id: 'req:shot', kind: 'screenshot', label: '页面截图证据', required: true },
    ],
    repairIssues: [
      {
        criterionId: '0',
        code: 'missing_evidence',
        description: '当前轮次缺少截图',
        evidenceRefs: [],
        missingEvidence: [{ id: 'req:shot', kind: 'screenshot', label: '页面截图证据', required: true }],
      },
    ],
    recoveryHistory: [
      {
        id: 'rec-1',
        taskId: 'task-1',
        fromAttemptId: 'att-1',
        toAttemptId: 'att-2',
        mode: 'collect_evidence',
        source: 'auto',
        requestKey: 'rk-1',
        issues: [{ code: 'missing_evidence', criterionId: '0', description: '缺图', evidenceRefs: [], missingEvidence: [] }],
        reason: 'missing_evidence',
        progressFingerprint: null,
        state: 'dispatched',
        createdAt: 1700000001000,
      },
    ],
    availableActions: ['reverify', 'collect_evidence', 'revise_output', 'reconcile_effect', 'authorize', 'stop'],
  };

  const html = buildTaskRecoveryMarkup(recoveringTask, run, { taskIndex: 0, taskTotal: 5 });
  assert.match(html, /步骤 1 \/ 5 · 自动补证中/);
  assert.match(html, /自动修复第 1 次/);
  assert.match(html, /预计执行只读操作，不涉及发布/);
  assert.match(html, /data-met="true" data-req-id="req:read">.*✓.*网页读取回执/s);
  assert.match(html, /data-met="false" data-req-id="req:shot">.*✗.*页面截图证据.*缺少关键证据/s);
  assert.match(html, /data-mode="reverify">重新验收</);
  assert.match(html, /data-mode="collect_evidence">补充证据</);
  assert.match(html, /data-mode="revise_output">修订成果</);
  assert.match(html, /data-mode="reconcile_effect">核实执行结果</);
  assert.match(html, /data-authorize-goal="goal-1">补充授权</);
  assert.match(html, /data-action="run-cancel" data-id="run-1" data-revision="3">停止任务</);
  assert.match(html, /<details class="run-history-details">/);
  assert.match(html, /修复与验收记录（2）/);

  const reviewTask = {
    id: 'task-2',
    state: 'waiting',
    blocker: 'human_review',
    latestAttemptId: 'att-9',
    availableActions: ['collect_evidence', 'stop'],
  };
  const reviewHtml = buildTaskRecoveryMarkup(reviewTask, run, { taskIndex: 1, taskTotal: 2 });
  assert.match(reviewHtml, /data-mode="collect_evidence">补充证据</);
  assert.match(reviewHtml, /data-action="recover-task" data-task-id="task-2" data-attempt-id="att-9" data-mode="cancel" data-human-review="true">停止任务</);
  assert.doesNotMatch(reviewHtml, /重新验收/);
  assert.doesNotMatch(reviewHtml, /修订成果/);
});

test('snapshot exposes policy displayStatus/history/actions and POST /recover-task enforces validation, delegation, cancel rule, and idempotency', async () => {
  const seenKeys = new Set();
  let wokeCount = 0;
  const tasks = [
    {
      id: 't-verif',
      runId: 'r-1',
      key: 'k1',
      objective: 'Read site',
      acceptance: ['has screenshot'],
      capabilities: ['browser.read', 'browser.screenshot'],
      dependsOn: [],
      effectRisk: 'read_only',
      maxAttempts: 4,
      state: 'verifying',
      blocker: null,
      acceptedEvidence: null,
      attemptCount: 1,
      failedAttempts: 0,
      recoveryCount: 1,
      recoveryMode: 'collect_evidence',
      repairFeedback: 'need screenshot',
      repairIssues: [
        {
          criterionId: '0',
          code: 'missing_evidence',
          description: 'missing',
          evidenceRefs: [],
          missingEvidence: [{ id: 'req:cap:browser.screenshot', kind: 'screenshot', label: 'Screenshot evidence', required: true }],
        },
      ],
    },
    {
      id: 't-review',
      runId: 'r-1',
      key: 'k2',
      objective: 'Review output',
      acceptance: ['approved'],
      capabilities: ['browser.read'],
      dependsOn: [],
      effectRisk: 'read_only',
      maxAttempts: 4,
      state: 'waiting',
      blocker: 'human_review',
      acceptedEvidence: null,
      attemptCount: 2,
      failedAttempts: 0,
      recoveryCount: 2,
      recoveryMode: 'human_review',
      repairFeedback: 'budget hit',
      repairIssues: [],
    },
  ];
  const runs = [
    {
      id: 'r-1',
      goalId: 'g-1',
      goalRevision: 1,
      triggerKey: 'manual:1',
      definition: { id: 'g-1', kind: 'once', title: 'Test Run', objective: 'obj', acceptance: ['ok'], constraints: [], authorizationRef: null, triggerSpec: null },
      state: 'verifying',
      mode: 'running',
      controlRevision: 5,
      acceptedEvidence: null,
    },
  ];
  const attemptsByTask = {
    't-verif': [
      { id: 'att-1', taskId: 't-verif', workerId: 'w-1', workerRevision: '1', number: 1, leaseToken: 'lt', leaseUntil: 0, state: 'ended', stopEvidence: 'stopped', observation: 'ok', effectResolution: 'none', plannedStop: true, checkpointId: null },
    ],
    't-review': [
      { id: 'att-2', taskId: 't-review', workerId: 'w-1', workerRevision: '1', number: 2, leaseToken: 'lt', leaseUntil: 0, state: 'ended', stopEvidence: 'stopped', observation: 'draft', effectResolution: 'confirmed', plannedStop: true, checkpointId: null },
    ],
  };
  const recoveryCalls = [];
  const reviewCalls = [];
  let retryVerifCalls = 0;

  const route = createGoalRuntimeRoutes({
    port: {
      listGoals: () => [],
      listRuns: () => runs,
      listTasks: (rid) => rid === 'r-1' ? tasks : [],
      attempts: (tid) => attemptsByTask[tid] ?? [],
      workers: () => [],
      listOccurrences: () => [],
      events: () => [],
    },
    store: {
      cursor: () => null,
      verificationStatus: () => [{ subject: 'task', id: 't-verif', state: 'blocked', reason: 'missing_evidence' }],
      wakeVerification: () => { retryVerifCalls++; wokeCount++; return wokeCount === 1; },
    },
    createGoal: () => {},
    installRoot: () => false,
    pendingApprovals: () => [],
    resolveApproval: () => false,
    isStopped: () => false,
    emergencyStop: () => false,
    sanitize: (s) => s,
    now: () => 1700000000000,
    evaluateTaskDisplayStatus,
    evaluateRunDisplayStatus,
    availableRecoveryActions,
    deriveEvidenceRequirements,
    taskHasExternalEffects: (tid) => tid === 't-review',
    verificationHistory: () => [{
      id: 'vh-1', subject: 'task', subjectId: 't-verif', runId: 'r-1', attemptId: 'att-1',
      verdict: 'rejected', reason: 'missing_evidence',
      decision: { verdict: 'rejected', summary: 'need screenshot', issues: [] }, at: 100,
    }],
    recoveryHistory: (tid) => tid === 't-verif' ? [{
      id: 'rec-1', taskId: tid, fromAttemptId: 'att-1', toAttemptId: null,
      mode: 'collect_evidence', source: 'auto', requestKey: 'auto-1', issues: [],
      reason: 'missing_evidence', progressFingerprint: null, state: 'pending', createdAt: 101,
    }] : [],
    recoverTask: (req) => {
      recoveryCalls.push(req);
      if (seenKeys.has(req.requestKey)) return { admitted: false, reason: 'duplicate_request_key' };
      if (req.expectedAttemptId !== 'att-1') return { admitted: false, reason: 'stale_attempt' };
      seenKeys.add(req.requestKey);
      return {
        admitted: true,
        reason: 'dispatched',
        record: {
          id: 'rec-2', taskId: req.taskId, fromAttemptId: req.expectedAttemptId, toAttemptId: 'att-3',
          mode: req.mode, source: req.source, requestKey: req.requestKey, issues: [],
          reason: 'manual_recovery', progressFingerprint: null, state: 'dispatched', createdAt: 200,
        },
      };
    },
    resolveHumanReview: (taskId, action, requestKey, now) => {
      reviewCalls.push({ taskId, action, requestKey, now });
      if (seenKeys.has(requestKey)) return { admitted: false, reason: 'duplicate_request_key' };
      seenKeys.add(requestKey);
      return { admitted: true, reason: 'resolved' };
    },
  });

  const call = async (method, path, body) => {
    let status = 0;
    let payload = null;
    await route.handle({
      url: new URL('http://127.0.0.1:3190' + path),
      method,
      ownerSessionKey: 'owner-1',
      authenticated: true,
      readJson: async () => body ?? {},
      res: { setHeader: () => {} },
      sendJson: (s, p) => { status = s; payload = p; },
    });
    return { status, payload };
  };

  // Snapshot exposes domain policy output and recovery metadata
  const snap = await call('GET', '/api/goal-runtime');
  assert.equal(snap.status, 200);
  const runSnap = snap.payload.runs[0];
  assert.equal(runSnap.displayStatus.code, 'pending_action');
  assert.equal(runSnap.verificationHistory.length, 1);
  const verifTask = runSnap.tasks.find((t) => t.id === 't-verif');
  assert.equal(verifTask.displayStatus.code, 'pending_action');
  assert.equal(verifTask.latestAttemptId, 'att-1');
  assert.equal(verifTask.hasExternalEffects, false);
  assert.equal(verifTask.recoveryCount, 1);
  assert.equal(verifTask.recoveryMode, 'collect_evidence');
  assert.deepEqual(verifTask.availableActions, ['reverify', 'stop']);
  assert.equal(verifTask.evidenceRequirements.length, 2);
  assert.equal(verifTask.recoveryHistory.length, 1);
  assert.equal(verifTask.attempts[0].effectResolution, 'none');
  const reviewTask = runSnap.tasks.find((t) => t.id === 't-review');
  assert.equal(reviewTask.hasExternalEffects, true);
  assert.equal(reviewTask.attempts[0].effectResolution, 'confirmed');

  // Validation errors -> 400
  await assert.rejects(() => call('POST', '/api/goal-runtime/recover-task', { taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'bogus', requestKey: 'k1' }), (e) => e instanceof HttpError && e.statusCode === 400);
  await assert.rejects(() => call('POST', '/api/goal-runtime/recover-task', { taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'reverify', requestKey: '' }), (e) => e instanceof HttpError && e.statusCode === 400);
  await assert.rejects(() => call('POST', '/api/goal-runtime/recover-task', { taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'reverify', requestKey: 'x'.repeat(129) }), (e) => e instanceof HttpError && e.statusCode === 400);
  await assert.rejects(() => call('POST', '/api/goal-runtime/recover-task', { taskId: 't-verif', mode: 'reverify', requestKey: 'no-att' }), (e) => e instanceof HttpError && e.statusCode === 400);

  // Cancel on verifying directs caller to run cancel endpoint
  const badCancel = await call('POST', '/api/goal-runtime/recover-task', { taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'cancel', requestKey: 'c-1' });
  assert.deepEqual(badCancel, { status: 409, payload: { accepted: false, reason: 'use_run_cancel_endpoint' } });

  // Stale attempt -> 409
  const stale = await call('POST', '/api/goal-runtime/recover-task', { taskId: 't-verif', expectedAttemptId: 'att-old', mode: 'reverify', requestKey: 'rk-stale' });
  assert.deepEqual(stale, { status: 409, payload: { accepted: false, reason: 'stale_attempt' } });

  // Accepted manual recovery -> 200 with record; duplicate key -> 409
  const okRec = await call('POST', '/api/goal-runtime/recover-task', { taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'collect_evidence', requestKey: 'rk-ok' });
  assert.equal(okRec.status, 200);
  assert.equal(okRec.payload.accepted, true);
  assert.equal(okRec.payload.record.id, 'rec-2');
  const dupRec = await call('POST', '/api/goal-runtime/recover-task', { taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'collect_evidence', requestKey: 'rk-ok' });
  assert.deepEqual(dupRec, { status: 409, payload: { accepted: false, reason: 'duplicate_request_key' } });
  assert.equal(recoveryCalls.at(-1).source, 'manual');

  // human_review delegates to resolveHumanReview (including cancel and retry_step)
  const hrOk = await call('POST', '/api/goal-runtime/recover-task', { taskId: 't-review', mode: 'cancel', requestKey: 'hr-1' });
  assert.deepEqual(hrOk, { status: 200, payload: { accepted: true, reason: 'resolved' } });
  const hrRetry = await call('POST', '/api/goal-runtime/recover-task', { taskId: 't-review', mode: 'retry_step', requestKey: 'hr-retry' });
  assert.deepEqual(hrRetry, { status: 200, payload: { accepted: true, reason: 'resolved' } });
  const hrDup = await call('POST', '/api/goal-runtime/recover-task', { taskId: 't-review', mode: 'cancel', requestKey: 'hr-1' });
  assert.deepEqual(hrDup, { status: 409, payload: { accepted: false, reason: 'duplicate_request_key' } });
  assert.deepEqual(reviewCalls[0], { taskId: 't-review', action: 'cancel', requestKey: 'hr-1', now: 1700000000000 });
  assert.deepEqual(reviewCalls[1], { taskId: 't-review', action: 'retry_step', requestKey: 'hr-retry', now: 1700000000000 });

  // Legacy retry-verification remains backward compatible
  const legacyRetry = await call('POST', '/api/goal-runtime/retry-verification', { subject: 'task', id: 't-verif' });
  assert.deepEqual(legacyRetry, { status: 200, payload: { accepted: true } });
  assert.equal(retryVerifCalls, 1);

  // Fallback wakeVerification when recoverTask is omitted
  const fallbackRoute = createGoalRuntimeRoutes({
    port: {
      listGoals: () => [],
      listRuns: () => runs,
      listTasks: (rid) => rid === 'r-1' ? tasks : [],
      attempts: (tid) => attemptsByTask[tid] ?? [],
      workers: () => [],
      listOccurrences: () => [],
      events: () => [],
    },
    store: {
      cursor: () => null,
      wakeVerification: () => { wokeCount++; return wokeCount === 2; },
    },
    createGoal: () => {},
    installRoot: () => false,
    pendingApprovals: () => [],
    resolveApproval: () => false,
    isStopped: () => false,
    emergencyStop: () => false,
    sanitize: (s) => s,
  });
  const callFallback = async (body) => {
    let status = 0;
    let payload = null;
    await fallbackRoute.handle({
      url: new URL('http://127.0.0.1:3190/api/goal-runtime/recover-task'),
      method: 'POST',
      ownerSessionKey: 'owner-1',
      authenticated: true,
      readJson: async () => body,
      res: { setHeader: () => {} },
      sendJson: (s, p) => { status = s; payload = p; },
    });
    return { status, payload };
  };
  const fbStale = await callFallback({ taskId: 't-verif', expectedAttemptId: 'att-wrong', mode: 'reverify', requestKey: 'fb-1' });
  assert.deepEqual(fbStale, { status: 409, payload: { accepted: false, reason: 'stale_attempt' } });
  const fbUnsupported = await callFallback({ taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'collect_evidence', requestKey: 'fb-2' });
  assert.deepEqual(fbUnsupported, { status: 409, payload: { accepted: false, reason: 'recovery_handler_unavailable' } });
  const fbOk = await callFallback({ taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'reverify', requestKey: 'fb-3' });
  assert.deepEqual(fbOk, { status: 200, payload: { accepted: true, reason: 'verification_woken' } });
  const fbAgain = await callFallback({ taskId: 't-verif', expectedAttemptId: 'att-1', mode: 'reverify', requestKey: 'fb-4' });
  assert.deepEqual(fbAgain, { status: 409, payload: { accepted: false, reason: 'verification_not_blocked' } });
});

test('cancelling run with effect_unverified is never double-counted as running or pending_action and exposes immediate cancel UI', () => {
  const cancellingRun = {
    id: 'r-cancel',
    goalId: 'g-1',
    title: 'CSDN 每日发帖',
    state: 'active',
    mode: 'cancelling',
    revision: 2,
    accepted: false,
    displayStatus: { code: 'active_running', label: '正在取消', reason: 'Run cancellation in progress', needsUserAction: false },
    tasks: [
      { id: 't-done', state: 'succeeded', blocker: null },
      { id: 't-unv', state: 'waiting', blocker: 'effect_unverified', availableActions: ['reconcile_effect'] },
      { id: 't-c', state: 'cancelled', blocker: null },
    ],
    verifications: [],
  };
  const snap = {
    goals: [{ id: 'g-1', state: 'active', kind: 'recurring' }],
    runs: [cancellingRun],
    approvals: [],
    scopeRequests: [],
    occurrences: [],
  };
  const metrics = computeTaskMetrics(snap);
  assert.equal(metrics.runningRuns, 0, 'cancelling run must not count as active running');
  assert.equal(metrics.pending, 0, 'cancelling run must not count as pending_action');
  assert.equal(matchesStateFilter(cancellingRun, 'runs', 'running'), false);
  assert.equal(matchesStateFilter(cancellingRun, 'runs', 'pending_action'), false);
  assert.equal(activeTriggerStatus(snap, 'g-1')?.label, '正在取消');
  assert.equal(latestRunIssue(snap, 'g-1'), null);
  const taskHtml = buildTaskRecoveryMarkup(cancellingRun.tasks[1], cancellingRun, { taskIndex: 3, taskTotal: 5 });
  assert.match(taskHtml, /正在取消（保留待核实记录）/);
  assert.match(taskHtml, /data-action="run-cancel" data-id="r-cancel" data-revision="2">立即取消</);
  assert.doesNotMatch(taskHtml, /核实执行结果/);
});

test('first-screen pending action panel surfaces step reason, worker explanation, safe retry_step action, and hides pause when run has no active work', () => {
  const blockedStep = {
    id: 't-pub',
    title: '发布已保存的 CSDN 草稿',
    state: 'waiting',
    blocker: 'human_review',
    hasExternalEffects: false,
    latestAttemptId: 'att-4',
    availableActions: ['retry_step', 'stop'],
    repairIssues: [{
      criterionId: 'action_receipt',
      code: 'missing_evidence',
      description: 'Missing confirmed external action receipt',
      evidenceRefs: [],
      missingEvidence: [{ id: 'ev_pub', kind: 'action_receipt', label: 'CSDN 文章发布回执', required: true }],
    }],
    attempts: [{
      id: 'att-4',
      number: 1,
      observation: JSON.stringify({ answer: '本轮未执行发布（缺少原文依赖），未触发外部写入。' }),
    }],
  };
  const pendingRun = {
    id: 'r-pending',
    goalId: 'g-csdn',
    title: 'CSDN 每日发帖',
    state: 'active',
    mode: 'running',
    revision: 1,
    accepted: false,
    verifications: [{ subject: 'task', id: 't-pub', state: 'blocked', reason: 'acceptance_not_verified: 缺少已核实的外部写入回执' }],
    tasks: [
      { id: 't-1', title: '核查存量', state: 'succeeded', blocker: null },
      { id: 't-2', title: '撰写正文', state: 'succeeded', blocker: null },
      { id: 't-3', title: '保存草稿', state: 'succeeded', blocker: null },
      blockedStep,
      { id: 't-5', title: '核验发布', state: 'waiting', blocker: 'dependencies' },
    ],
  };

  assert.equal(runHasActiveWork(pendingRun), false);
  assert.equal(runHasActiveWork({ ...pendingRun, tasks: [...pendingRun.tasks, { id: 't-6', state: 'running', blocker: null }] }), true);
  assert.equal(extractWorkerSummary(blockedStep), '本轮未执行发布（缺少原文依赖），未触发外部写入。');
  assert.equal(extractWorkerSummary({ attempts: [{ observation: '普通文本回执' }] }), '普通文本回执');

  const panel = buildPendingActionPanelMarkup({ approvals: [], scopeRequests: [] }, pendingRun);
  assert.ok(panel.coveredTaskIds.has('t-pub'));
  assert.match(panel.html, /需要你处理/);
  assert.match(panel.html, /步骤 4 \/ 5/);
  assert.match(panel.html, /待人工复核/);
  assert.match(panel.html, /独立验收未通过：缺少已核实的外部写入回执/);
  assert.match(panel.html, /✗ CSDN 文章发布回执/);
  assert.match(panel.html, /执行说明：.*本轮未执行发布/);
  assert.match(panel.html, /本步骤尚未执行外部写入/);
  assert.match(panel.html, /data-action="recover-task" data-task-id="t-pub" data-attempt-id="att-4" data-mode="retry_step" data-human-review="true">重新执行此步骤</);
  assert.match(panel.html, /data-action="recover-task" data-task-id="t-pub" data-attempt-id="att-4" data-mode="cancel" data-human-review="true">停止任务</);
  assert.match(panel.html, /data-scroll-step="step-t-pub">定位到步骤 4</);
});

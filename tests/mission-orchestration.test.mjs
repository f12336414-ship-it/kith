import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalPath } from '../dist/adapters/storage/canonical-path.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { createMissionRoutes } from '../dist/adapters/channels/web-routes-missions.js';
import { HttpError } from '../dist/adapters/channels/web-http.js';
import { validateMissionPlan } from '../dist/domain/missions/mission-graph.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { projectSlug } from '../dist/kernel/project-slug.js';
import { extractMissionArtifacts } from '../dist/runtime/tasks/mission-dispatch.js';
import { MissionOrchestrator } from '../dist/runtime/tasks/mission-orchestrator.js';
import { MissionPromotionService } from '../dist/runtime/tasks/mission-promotion.js';
import { createMissionToolHandlers, resolveTaskSandboxMount, resolveTaskSandboxWorkDir } from '../dist/runtime/tasks/mission-tool-handlers.js';
import { isPathAllowedWithinRoots } from '../dist/runtime/permissions/permission-paths.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { PermissionSession } from '../dist/runtime/permissions/permission-session.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { taskResources } from '../dist/runtime/tasks/task-resources.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { prepareTask } from '../dist/runtime/workstreams/workstream-context.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { renderMarkdown } from '../web/markdown.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-mission-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function createHarness(ws, mapActions = rows => rows) {
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws, { projectSlug });
  const bus = new EventBus();
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const lifecycle = new TaskLifecycleService(store.tasks);
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, {
    workstreams: store.workstreams,
    schedulerControl: store.schedulerControl,
    lifecycle,
  });
  const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
  const workstreams = new WorkstreamService({
    memory: mem, artifacts: store.artifacts, tasks, proactive,
    skills: { listSkills: () => [], readSkill: () => null },
    workstreamRepo: store.workstreams, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions,
    eventRepo: store.events, eventBus: bus,
  });
  const cancelledCalls = [];
  const missions = new MissionOrchestrator({
    workspaceDir: ws,
    missionRepo: store.missions,
    tasks,
    cancelTask: async (taskId, caller) => {
      cancelledCalls.push({ taskId, caller });
      lifecycle.cancel(taskId, { ignoreTerminal: true });
      bus.emit('task.cancelled', { taskId });
      return { taskId, status: 'cancelled' };
    },
    workstreams: store.workstreams,
    messageRepo: store.messages,
    proactive,
    eventBus: bus,
    schedulerControl: store.schedulerControl,
    listTaskActions: id => mapActions(store.actions.listByTask(id)),
    readArtifact: p => store.artifacts.readArtifact(p),
    verifyArtifact: (p,owner) => store.artifacts.verifyOwnedArtifact(p,owner),
    ensureDir: (dir) => fs.mkdirSync(dir, { recursive: true }),
  });
  const promotion = new MissionPromotionService({
    missionRepo: store.missions,
    workers:store.workers,
    messageRepo: store.messages,
    proactive,
    eventBus: bus,
  });
  const followups = [];
  const coordinator = new TaskCompletionCoordinator({
    eventBus: bus,
    outbox: store.tasks,
    deliverWorkerReceipt: () => {},
    handleMissionCompleted: (task, receipt, raw) => missions.onTaskSettled(task, receipt, raw),
    handleMissionNonTerminal: (taskId, status) => missions.onTaskNonTerminal(taskId, status),
    sendSystemFollowup: async (prompt) => {
      followups.push(prompt);
      return { reply: 'ok' };
    },
    deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: store.messages, eventBus: bus }, receipt, raw),
  });
  coordinator.start();

  const completeTask = (taskId, receipt, rawOutput) => {
    const t = store.tasks.getById(taskId);
    const attemptId = t.status === 'queued' ? lifecycle.claim(t).attempt.id : t.activeAttemptId;
    return lifecycle.complete(taskId, attemptId, receipt, rawOutput);
  };

  const finishTask = (taskId, status, summary, artifactPath) => {
    if (artifactPath) {fs.mkdirSync(path.dirname(path.join(ws,artifactPath)),{recursive:true});fs.writeFileSync(path.join(ws,artifactPath),summary);}
    const task = store.tasks.getById(taskId);
    const receipt = { taskId, scopeId: task.scopeId, status, summary, artifactPath, reportedOutcome:{status:'completed',summary}, finishedAt: new Date().toISOString() };
    completeTask(taskId, receipt, summary);
    bus.emit('task.completed', { receipt, rawOutput: summary });
  };

  return { store, lifecycle, completeTask, bus, mem, tasks, proactive, workstreams, missions, promotion, coordinator, cancelledCalls, followups, finishTask };
}

test('DAG validation rejects cycles, self-dependencies, missing deps, duplicate keys, and >8 nodes', () => {
  assert.throws(() => validateMissionPlan({
    title: 'cycle', goal: 'g',
    steps: [
      { nodeKey: 'a', title: 'A', objective: 'o', workerType: 'temp', tempRole: 'r1', dependsOn: ['b'] },
      { nodeKey: 'b', title: 'B', objective: 'o', workerType: 'temp', tempRole: 'r2', dependsOn: ['a'] },
    ],
  }), /cycle/i);

  assert.throws(() => validateMissionPlan({
    title: 'self', goal: 'g',
    steps: [{ nodeKey: 'a', title: 'A', objective: 'o', workerType: 'temp', tempRole: 'r1', dependsOn: ['a'] }],
  }), /cannot depend on itself/i);

  assert.throws(() => validateMissionPlan({
    title: 'missing', goal: 'g',
    steps: [{ nodeKey: 'a', title: 'A', objective: 'o', workerType: 'temp', tempRole: 'r1', dependsOn: ['nope'] }],
  }), /unknown dependency/i);

  assert.throws(() => validateMissionPlan({
    title: 'dup', goal: 'g',
    steps: [
      { nodeKey: 'a', title: 'A1', objective: 'o', workerType: 'temp', tempRole: 'r1' },
      { nodeKey: 'a', title: 'A2', objective: 'o', workerType: 'temp', tempRole: 'r2' },
    ],
  }), /Duplicate/i);

  assert.throws(() => validateMissionPlan({
    title: 'too-many', goal: 'g',
    steps: Array.from({ length: 9 }, (_, i) => ({
      nodeKey: `s${i}`, title: `S${i}`, objective: 'o', workerType: 'temp', tempRole: 'r',
    })),
  }), /exceeds limit of 8/i);
});

test('Parallel fan-out & fan-in dispatches downstream workstream only after both roots finish and delivers ONE consolidated report', async () => {
  await withTempWs(async (ws) => {
    const h = createHarness(ws);
    try {
      assert.equal(h.store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
      h.workstreams.createWorkstream({ slug: 'blog-ops', title: '技术博客', status: 'active', autonomy: 'draft', goal: '技术发文' });

      const detail = h.missions.createMission({
        title: 'AI 项目评测与博客发布',
        goal: '先让两个外包并行调研和实测，再汇总给博客工位出稿',
        steps: [
          { nodeKey: 'research', title: '源码调研', objective: '读仓库文档', workerType: 'temp', tempRole: 'repo-researcher' },
          { nodeKey: 'bench', title: '沙箱实测', objective: '跑通 Demo', workerType: 'temp', tempRole: 'sandbox-tester' },
          { nodeKey: 'write', title: '撰写博客初稿', objective: '写一篇结构化评测文章', workerType: 'workstream', targetSlug: 'blog-ops', dependsOn: ['research', 'bench'] },
        ],
      });

      const rNode = detail.nodes.find((n) => n.nodeKey === 'research');
      const bNode = detail.nodes.find((n) => n.nodeKey === 'bench');
      const wNode = detail.nodes.find((n) => n.nodeKey === 'write');
      assert.equal(rNode.status, 'running');
      assert.equal(bNode.status, 'running');
      assert.equal(wNode.status, 'pending');
      assert.ok(fs.existsSync(path.join(ws, 'artifacts', 'missions', detail.mission.id, 'research')));
      assert.ok(fs.existsSync(path.join(ws, 'sandbox', 'temp', rNode.id)));

      h.finishTask(rNode.taskId, 'done', '源码结论：支持 SQLite + MCP', `artifacts/missions/${detail.mission.id}/research/report.md`);
      let mid = h.missions.getMissionDetail(detail.mission.id);
      assert.equal(mid.nodes.find((n) => n.nodeKey === 'write').status, 'pending');
      assert.equal(h.followups.length, 0);
      assert.equal(h.store.messages.listRecent(20, 'main').length, 0);

      h.finishTask(bNode.taskId, 'done', '实测通过：延迟 12ms');
      mid = h.missions.getMissionDetail(detail.mission.id);
      const runningWrite = mid.nodes.find((n) => n.nodeKey === 'write');
      assert.equal(runningWrite.status, 'running');
      const writeTask = h.store.tasks.getById(runningWrite.taskId);
      const writePayload = JSON.parse(writeTask.payloadJson);
      assert.equal(writePayload.upstreamDeliverables.length, 2);
      assert.equal(writePayload.upstreamDeliverables[0].artifacts[0], `artifacts/missions/${detail.mission.id}/research/report.md`);
      assert.equal(h.followups.length, 0);

      h.finishTask(runningWrite.taskId, 'done', '博客草稿已写入 workspace/artifacts/draft.md');
      const done = h.missions.getMissionDetail(detail.mission.id);
      assert.equal(done.mission.status, 'done');
      assert.equal(h.followups.length, 0);
      const mainMsgs = h.store.messages.listRecent(20, 'main');
      assert.equal(mainMsgs.length, 1);
      assert.match(mainMsgs[0].content, /AI 项目评测与博客发布.*全部完成/);
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });
});

test('Temp workers are physically isolated from browser cookies, external actions, memory, and boundary escapes', async () => {
  await withTempWs(async (ws) => {
    const h = createHarness(ws);
    try {
      const detail = h.missions.createMission({
        title: '沙箱隔离验证',
        goal: '验证外包权限边界',
        steps: [{ nodeKey: 'eval', title: '评测', objective: '跑脚本', workerType: 'temp', tempRole: 'evaluator' }],
      });
      const evalNode = detail.nodes[0];
      const tempTask = h.store.tasks.getById(evalNode.taskId);
      assert.equal(tempTask.capabilityCeiling.ephemeralWorker, true);
      assert.equal(tempTask.capabilityCeiling.delegationDepth, 1);

      // Zero browser/credential MCP mounting
      const mounted = taskResources(tempTask, {
        listConfigs: () => [{ id: 'bu', name: 'browser-use', enabled: true, transport: 'stdio', allowedLanes: ['task'], tags: ['browser', 'web'], env: { BU_CDP_URL: 'http://127.0.0.1:9222' } }],
        getServersForLane: () => [{ name: 'browser-use', command: 'uv', args: [], env: [] }],
        saveConfigs: () => {},
      });
      assert.equal(mounted.servers.length, 0);

      const permSession = new PermissionSession({checkMemoryConstraint:()=>null});
      const allowedRoots = tempTask.capabilityCeiling.allowedWriteRoots;
      const deliverableFile = path.join(ws, 'artifacts', 'missions', detail.mission.id, 'eval', 'out.md');
      const outsideFile = path.join(ws, 'memory', 'core.md');

      const sbxVerdict = permSession.evaluate(tempTask, { sessionId: 's1', toolName: 'kith_sandbox_exec', title: 'sandbox', rawInput: { workDir: `sandbox/temp/${evalNode.id}`, command: 'python3 --version' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] });
      assert.equal(sbxVerdict.decision, 'allow');

      const pubVerdict = permSession.evaluate(tempTask, { sessionId: 's1', toolName: 'kith_read_public_page', title: 'read', rawInput: { url: 'https://github.com/a/b' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] });
      assert.equal(pubVerdict.decision, 'allow');

      const writeInside = permSession.evaluate(tempTask, { sessionId: 's1', toolName: 'write_file', title: 'write', kind: 'edit', rawInput: { Path: deliverableFile, Content: 'ok' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] });
      assert.equal(writeInside.decision, 'allow');

      for (const blockedTool of ['kith_action_reserve', 'kith_send_email', 'kith_memory_save', 'kith_save_skill', 'kith_notify_user', 'kith_request_login', 'kith_summon_temp_worker', 'kith_mission_create', 'kith_workstream_create', 'kith_promote_temp_role']) {
        const verdict = permSession.evaluate(tempTask, { sessionId: 's1', toolName: blockedTool, title: blockedTool, rawInput: { platform: 'csdn', actionType: 'publish_post', content: 'hi', target: 'core' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] });
        assert.equal(verdict.decision, 'deny', `${blockedTool} must be denied for temp worker`);
      }

      const writeOutside = permSession.evaluate(tempTask, { sessionId: 's1', toolName: 'write_file', title: 'escape', kind: 'edit', rawInput: { Path: outsideFile, Content: 'hack' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] });
      assert.equal(writeOutside.decision, 'deny');

      assert.throws(() => resolveTaskSandboxWorkDir(ws, 'tools/private', tempTask), /禁止越界/);
      const okDir = resolveTaskSandboxWorkDir(ws, `sandbox/temp/${evalNode.id}/sub`, tempTask);
      assert.ok(okDir.includes(evalNode.id));
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });
});

test('Scheme A: formal workstream can summon 1-hop temp worker, but temp worker cannot summon or create missions', async () => {
  await withTempWs(async (ws) => {
    const h = createHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'douyin-ops', title: '抖音运营', status: 'active', autonomy: 'draft', goal: '短视频' });
      const { task: wsTask } = h.tasks.dispatchTask({
        project: 'douyin-ops',
        kind: 'ops',
        title: '制作热点脚本',
        payload: { objective: '调研工具并写脚本' },
      }, undefined, { origin: 'user_workstream' });

      h.lifecycle.claim(wsTask);
      const beforePlans=h.missions.listMissions().length;
      const summoned = h.missions.summonTempWorker({
        title: '调研并发模型框架',
        tempRole: 'framework-researcher',
        objective: '分析优缺点',
      }, wsTask.id);
      assert.equal(summoned.ok, true);
      assert.ok(summoned.taskId);
      const helper=h.store.tasks.getById(summoned.taskId);
      assert.equal(helper.parentTaskId,wsTask.id);
      assert.equal(helper.capabilityCeiling.parentTaskId,wsTask.id);
      assert.equal(helper.capabilityCeiling.missionId,undefined);
      assert.equal(h.missions.listMissions().length,beforePlans);
      assert.equal(h.missions.isActiveTask(helper),true);
      h.lifecycle.cancel(wsTask.id);
      assert.equal(h.missions.isActiveTask(helper),false);

      assert.throws(() => h.missions.summonTempWorker({
        title: '套娃',
        tempRole: 'nested',
        objective: 'try',
      }, summoned.taskId), /禁止再次召唤外包/);

      assert.throws(() => h.missions.createMission({
        title: '外包建单',
        goal: '禁止',
        steps: [{ nodeKey: 'x', title: 'x', objective: 'x', workerType: 'temp', tempRole: 'x' }],
      }, 'main', summoned.taskId), /禁止创建新协作单/);
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });
});

test('Single-node retry, sibling failure convergence, manual retryNode, and startup reconciliation work without re-running upstream', async () => {
  await withTempWs(async (ws) => {
    const h = createHarness(ws);
    try {
      const m1 = h.missions.createMission({
        title: '带重试流水线',
        goal: '上游成功不重跑，失败节点重试超限后支持手动恢复',
        maxRetries: 1,
        steps: [
          { nodeKey: 'prep', title: '准备数据', objective: 'step1', workerType: 'temp', tempRole: 'prepper' },
          { nodeKey: 'flaky', title: '不稳定步骤', objective: 'step2', workerType: 'temp', tempRole: 'runner', dependsOn: ['prep'] },
        ],
      });
      const prep1 = m1.nodes.find((n) => n.nodeKey === 'prep');
      h.finishTask(prep1.taskId, 'done', 'prep done');

      let d1 = h.missions.getMissionDetail(m1.mission.id);
      const flakyTry1 = d1.nodes.find((n) => n.nodeKey === 'flaky');
      assert.equal(flakyTry1.attempt, 1);
      h.finishTask(flakyTry1.taskId, 'failed', 'timeout once');

      d1 = h.missions.getMissionDetail(m1.mission.id);
      const flakyTry2 = d1.nodes.find((n) => n.nodeKey === 'flaky');
      assert.equal(flakyTry2.status, 'running');
      assert.equal(flakyTry2.attempt, 2);
      assert.notEqual(flakyTry2.taskId, flakyTry1.taskId);
      assert.equal(d1.nodes.find((n) => n.nodeKey === 'prep').attempt, 1); // Upstream untouched

      h.finishTask(flakyTry2.taskId, 'failed', 'still failing');
      d1 = h.missions.getMissionDetail(m1.mission.id);
      assert.equal(d1.mission.status, 'failed');
      assert.equal(h.store.messages.listRecent(10, 'main').length, 1);

      const retried = h.missions.retryNode(m1.mission.id, flakyTry2.id);
      assert.equal(retried.mission.status, 'active');
      const flakyTry3 = retried.nodes.find((n) => n.nodeKey === 'flaky');
      assert.equal(flakyTry3.attempt, 3);
      h.finishTask(flakyTry3.taskId, 'done', 'recovered!');
      assert.equal(h.missions.getMissionDetail(m1.mission.id).mission.status, 'done');

      // Parallel sibling failure convergence
      const m2 = h.missions.createMission({
        title: '并行兄弟失败收敛',
        goal: 'A 先永久失败，B 后完成时任务单应收敛为 failed',
        maxRetries: 0,
        steps: [
          { nodeKey: 'a', title: 'A', objective: 'a', workerType: 'temp', tempRole: 'ra' },
          { nodeKey: 'b', title: 'B', objective: 'b', workerType: 'temp', tempRole: 'rb' },
        ],
      });
      const nodeA = m2.nodes.find((n) => n.nodeKey === 'a');
      const nodeB = m2.nodes.find((n) => n.nodeKey === 'b');
      h.finishTask(nodeA.taskId, 'failed', 'A crashed');
      assert.equal(h.missions.getMissionDetail(m2.mission.id).mission.status, 'active');
      h.finishTask(nodeB.taskId, 'done', 'B finished');
      assert.equal(h.missions.getMissionDetail(m2.mission.id).mission.status, 'failed');

      // Startup reconciliation settles finished running task and advances next node
      const m3 = h.missions.createMission({
        title: '重启恢复',
        goal: '恢复已结束的游离任务并推进下游',
        steps: [
          { nodeKey: 's1', title: 'S1', objective: 's1', workerType: 'temp', tempRole: 'r1' },
          { nodeKey: 's2', title: 'S2', objective: 's2', workerType: 'temp', tempRole: 'r2', dependsOn: ['s1'] },
        ],
      });
      const s1TaskId = m3.nodes.find((n) => n.nodeKey === 's1').taskId;
      h.completeTask(s1TaskId, { taskId: s1TaskId, scopeId: h.store.tasks.getById(s1TaskId).scopeId, status: 'done', summary: 'pre-crash finish', reportedOutcome:{status:'completed',summary:'pre-crash finish'}, finishedAt: new Date().toISOString() }, 'pre-crash finish');
      h.missions.reconcileOnStartup();
      const d3 = h.missions.getMissionDetail(m3.mission.id);
      assert.equal(d3.nodes.find((n) => n.nodeKey === 's1').status, 'done');
      assert.equal(d3.nodes.find((n) => n.nodeKey === 's2').status, 'running');
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });
});

test('Temporary role promotion creates a restricted reusable Worker without creating goals or copying SOP/lessons', async () => {
  await withTempWs(async (ws) => {
    const h = createHarness(ws);
    try {
      for (let i = 1; i <= 3; i += 1) {
        const d = h.missions.createMission({
          title: `竞品调研 #${i}`,
          goal: '调研',
          steps: [{ nodeKey: 'scan', title: '竞品追踪', objective: 'scan', workerType: 'temp', tempRole: 'competitor-tracker' }],
        });
        h.finishTask(d.nodes[0].taskId, 'done', `第 ${i} 次成功输出结论`);
      }
      const candidates = h.promotion.listTempRoleCandidates();
      const tracker = candidates.find((c) => c.roleSlug === 'competitor-tracker');
      assert.ok(tracker);
      assert.equal(tracker.wins, 3);
      assert.equal(tracker.suggestedPromotion, true);

      const goalsBefore=h.workstreams.listWorkstreams().length, lessonsBefore=h.mem.listLessons().length;
      const res=h.promotion.promoteTempRole({roleSlug:'competitor-tracker',title:'竞品追踪专员'});
      assert.equal(res.ok,true);assert.deepEqual({mode:res.worker.mode,role:res.worker.role,taskKinds:res.worker.taskKinds,maxConcurrency:res.worker.maxConcurrency},
        {mode:'specialist',role:'competitor-tracker',taskKinds:['temp-worker'],maxConcurrency:1});
      assert.equal(h.workstreams.listWorkstreams().length,goalsBefore);assert.equal(h.mem.listLessons().length,lessonsBefore);
      assert.equal(h.promotion.listTempRoleCandidates().find(c=>c.roleSlug==='competitor-tracker').promotedWorkerId,res.worker.id);
      assert.throws(()=>h.promotion.promoteTempRole({roleSlug:'never-ran-role',title:'空角色'}),/尚无成功交付记录/);
      assert.throws(()=>h.promotion.promoteTempRole({roleSlug:'competitor-tracker',title:'重复转正'}),/禁止重复转正/);
      // A legacy promoted workstream still remains historical data; no migration of its permissions/goal.
      h.store.missions.markTempRolePromoted('competitor-tracker','old-goal');
      const current=h.promotion.listTempRoleCandidates().find(c=>c.roleSlug==='competitor-tracker');assert.equal(current.promotedSlug,'old-goal');assert.equal(current.promotedWorkerId,res.worker.id);
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });
});

test('Regression P0-1 & P0-2: mid-mission dispatch throw isolates cleanly, onTaskSettled is idempotent, v18->v19 dedupes history, and no fallback chat leaks', async () => {
  await withTempWs(async (ws) => {
    const h = createHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'target-ws', title: '目标工位', status: 'active', autonomy: 'draft', goal: 'g' });
      const m = h.missions.createMission({
        title: '中途暂停工位容错',
        goal: 'step1 完成后 target-ws 已暂停，不应抛异常卡死 outbox',
        steps: [
          { nodeKey: 's1', title: 'S1', objective: 's1', workerType: 'temp', tempRole: 'scout' },
          { nodeKey: 's2', title: 'S2', objective: 's2', workerType: 'workstream', targetSlug: 'target-ws', dependsOn: ['s1'] },
        ],
      });
      // Pause target-ws mid-mission so s2 dispatchTask throws
      h.workstreams.updateWorkstream('target-ws', { status: 'paused' });
      const s1TaskId = m.nodes.find((n) => n.nodeKey === 's1').taskId;
      h.finishTask(s1TaskId, 'done', 's1 done');

      // Outbox must be acked (no infinite loop), s2 failed, mission converged to failed
      assert.equal(h.store.tasks.listPendingDeliveries().length, 0);
      const after = h.missions.getMissionDetail(m.mission.id);
      assert.equal(after.nodes.find((n) => n.nodeKey === 's2').status, 'failed');
      assert.equal(after.mission.status, 'failed');
      assert.doesNotThrow(() => h.missions.reconcileOnStartup());

      // Idempotent onTaskSettled + temp_role_history dedupe across duplicate replay
      const m2 = h.missions.createMission({
        title: '幂等回放',
        goal: '重复 onTaskSettled 不得双计 runs/wins',
        steps: [{ nodeKey: 'only', title: 'A-Title', objective: 'o', workerType: 'temp', tempRole: 'dedupe-role' }],
      });
      const t2Id = m2.nodes[0].taskId;
      const receipt2 = { taskId: t2Id, scopeId: h.store.tasks.getById(t2Id).scopeId, status: 'done', summary: 'ok', reportedOutcome:{status:'completed',summary:'ok'}, finishedAt: new Date().toISOString() };
      h.completeTask(t2Id, receipt2, 'ok');
      // First settle via reconcileOnStartup, then drain via TaskCompletionCoordinator replay
      h.missions.reconcileOnStartup();
      h.missions.onTaskSettled(h.store.tasks.getById(t2Id), receipt2, 'ok');
      const stats = h.promotion.listTempRoleCandidates().find((r) => r.roleSlug === 'dedupe-role');
      assert.equal(stats.runs, 1);
      assert.equal(stats.wins, 1);

      // Verify latest_title uses chronological latest, not alphabetical MAX
      const m3 = h.missions.createMission({
        title: '标题排序验证',
        goal: 'g',
        steps: [{ nodeKey: 'n1', title: 'Z-Earlier', objective: 'o', workerType: 'temp', tempRole: 'title-role' }],
      });
      h.finishTask(m3.nodes[0].taskId, 'done', 'first');
      const m4 = h.missions.createMission({
        title: '标题排序验证2',
        goal: 'g',
        steps: [{ nodeKey: 'n1', title: 'A-Latest', objective: 'o', workerType: 'temp', tempRole: 'title-role' }],
      });
      const t4Id = m4.nodes[0].taskId;
      const laterIso = new Date(Date.now() + 5000).toISOString();
      const r4 = { taskId: t4Id, scopeId: h.store.tasks.getById(t4Id).scopeId, status: 'done', summary: 'second', reportedOutcome:{status:'completed',summary:'second'}, finishedAt: laterIso };
      h.completeTask(t4Id, r4, 'second');
      h.bus.emit('task.completed', { receipt: r4, rawOutput: 'second' });
      assert.equal(h.promotion.listTempRoleCandidates().find((r) => r.roleSlug === 'title-role').latestTitle, 'A-Latest');

      // Stale failed temp-worker delivery after retry must NEVER leak to deliverFallback chat
      const msgsBefore = h.store.messages.listRecent(50, 'main').length;
      const m5 = h.missions.createMission({
        title: '防泄漏回放',
        goal: 'g',
        maxRetries: 1,
        steps: [{ nodeKey: 'x', title: 'X', objective: 'o', workerType: 'temp', tempRole: 'noleak' }],
      });
      const oldTaskId = m5.nodes[0].taskId;
      const failReceipt = { taskId: oldTaskId, scopeId: h.store.tasks.getById(oldTaskId).scopeId, status: 'failed', summary: 'internal failure', reportedOutcome:{status:'completed',summary:'internal failure'}, finishedAt: new Date().toISOString() };
      h.completeTask(oldTaskId, failReceipt, 'internal failure');
      // Reconcile retries node -> node.taskId replaced; then coordinator drains stale pending delivery
      h.missions.reconcileOnStartup();
      h.coordinator.dispose();
      const coord2 = new TaskCompletionCoordinator({
        eventBus: h.bus,
        outbox: h.store.tasks,
        deliverWorkerReceipt: () => {},
        handleMissionCompleted: (task, rec, raw) => h.missions.onTaskSettled(task, rec, raw),
        handleMissionNonTerminal: (id, st) => h.missions.onTaskNonTerminal(id, st),
        sendSystemFollowup: async () => ({ reply: 'ok' }),
        deliverFallback: (rec, raw) => deliverTaskFallback({ messageRepo: h.store.messages, eventBus: h.bus }, rec, raw),
      });
      coord2.start();
      assert.equal(h.store.tasks.listPendingDeliveries().length, 0);
      assert.equal(h.store.messages.listRecent(50, 'main').length, msgsBefore);
      coord2.dispose();
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });

  // v18 -> v19 migration deduplicates pre-existing duplicate temp_role_history rows
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'v18.db');
    const raw = new DatabaseSync(dbPath);
    try {
      runSqliteMigrations(raw, { projectSlug }, 18);
      raw.exec('DROP INDEX IF EXISTS idx_temp_role_node_task;');
      raw.prepare(
        `INSERT INTO temp_role_history (id, role_slug, role_title, mission_id, node_id, task_id, status, summary, artifacts_json, promoted_slug, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?)`,
      ).run('trh_dup1', 'r1', 'T1', 'mis_1', 'mnd_1', 'task_1', 'done', 'ok', '2026-01-01T00:00:00Z');
      raw.prepare(
        `INSERT INTO temp_role_history (id, role_slug, role_title, mission_id, node_id, task_id, status, summary, artifacts_json, promoted_slug, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?)`,
      ).run('trh_dup2', 'r1', 'T1', 'mis_1', 'mnd_1', 'task_1', 'done', 'ok', '2026-01-01T00:00:01Z');
      assert.equal(runSqliteMigrations(raw, { projectSlug }), LATEST_SCHEMA_VERSION);
      const count = raw.prepare('SELECT COUNT(*) AS c FROM temp_role_history').get().c;
      assert.equal(count, 1);
    } finally {
      raw.close();
    }
  });
});

test('Regression P0-3, P1-1, P1-2: partial cancel converges, paused needs_human_check recovers via retryNode, cancelled/unmet-dep/stopped guards hold', async () => {
  await withTempWs(async (ws) => {
    const h = createHarness(ws);
    try {
      // Partial cancel: A cancelled -> downstream B cancelled & mission converges to cancelled
      const m1 = h.missions.createMission({
        title: '部分取消收敛',
        goal: 'g',
        steps: [
          { nodeKey: 'a', title: 'A', objective: 'a', workerType: 'temp', tempRole: 'r1' },
          { nodeKey: 'b', title: 'B', objective: 'b', workerType: 'temp', tempRole: 'r2', dependsOn: ['a'] },
        ],
      });
      const nodeA = m1.nodes.find((n) => n.nodeKey === 'a');
      const nodeB = m1.nodes.find((n) => n.nodeKey === 'b');
      h.lifecycle.cancel(nodeA.taskId);
      h.bus.emit('task.cancelled', { taskId: nodeA.taskId });
      const d1 = h.missions.getMissionDetail(m1.mission.id);
      assert.equal(d1.mission.status, 'cancelled');
      assert.equal(d1.nodes.find((n) => n.nodeKey === 'b').status, 'cancelled');

      // Cancelled mission must reject retryNode (no stranding active with 0 tasks!)
      assert.throws(() => h.missions.retryNode(m1.mission.id, nodeB.id), /已取消的协作单不支持单步重跑/);

      // Paused (needs_human_check) recovery via retryNode on running node
      const m2 = h.missions.createMission({
        title: '暂停恢复',
        goal: 'g',
        steps: [{ nodeKey: 's1', title: 'S1', objective: 'o', workerType: 'temp', tempRole: 'r1' }],
      });
      const s1 = m2.nodes[0];
      const s1Claim = h.lifecycle.claim(h.store.tasks.getById(s1.taskId));
      h.lifecycle.pauseForReview(s1.taskId, 'crash_interrupted', { attemptId: s1Claim.attempt.id, recovery: true });
      h.bus.emit('task.updated', { taskId: s1.taskId, scopeId: h.store.tasks.getById(s1.taskId).scopeId, status: 'needs_human_check', summary: 'interrupted' });
      assert.equal(h.missions.getMissionDetail(m2.mission.id).mission.status, 'paused');

      const recovered = h.missions.retryNode(m2.mission.id, s1.id);
      assert.equal(recovered.mission.status, 'active');
      assert.equal(recovered.nodes[0].attempt, 2);
      assert.notEqual(recovered.nodes[0].taskId, s1.taskId);
      h.finishTask(recovered.nodes[0].taskId, 'done', 'recovered ok');
      const doneM2 = h.missions.getMissionDetail(m2.mission.id);
      assert.equal(doneM2.mission.status, 'done');

      // cancelMission on already-done mission must NOT overwrite terminal status
      const cancelDone = await h.missions.cancelMission(m2.mission.id, 'too late');
      assert.equal(cancelDone.status, 'done');

      // Unmet upstream dep retry rejected
      const m3 = h.missions.createMission({
        title: '依赖未完成拒绝重跑',
        goal: 'g',
        maxRetries: 0,
        steps: [
          { nodeKey: 'u1', title: 'U1', objective: 'o', workerType: 'temp', tempRole: 'r1' },
          { nodeKey: 'u2', title: 'U2', objective: 'o', workerType: 'temp', tempRole: 'r2', dependsOn: ['u1'] },
        ],
      });
      h.finishTask(m3.nodes.find((n) => n.nodeKey === 'u1').taskId, 'failed', 'u1 failed');
      const u2Id = m3.nodes.find((n) => n.nodeKey === 'u2').id;
      h.store.missions.markNodeDispatchFailed(u2Id,'synthetic');
      assert.throws(() => h.missions.retryNode(m3.mission.id, u2Id), /上游依赖未完成/);

      // Scheduler stopped blocks createMission / retryNode
      h.store.schedulerControl.stopAll('test', 'emergency');
      assert.throws(() => h.missions.createMission({
        title: '急停拒单',
        goal: 'g',
        steps: [{ nodeKey: 's1', title: 'S1', objective: 'o', workerType: 'temp', tempRole: 'r' }],
      }), /急停/);
      assert.throws(() => h.missions.retryNode(m3.mission.id, m3.nodes.find((n) => n.nodeKey === 'u1').id), /急停/);
      h.store.schedulerControl.resumeAll('test');
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });
});

test('Regression Sec P0-1, P0-2, P0-3 & Arch P1-3: symlink escape, network/policy deny, temp allowlists, shell glob, ws:discovery/manual/recursion blocks', async () => {
  await withTempWs(async (ws) => {
    const h = createHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'manual-ws', title: '手动工位', status: 'active', autonomy: 'manual', goal: 'g' });
      h.workstreams.createWorkstream({ slug: 'full-ws', title: '全权工位', status: 'active', autonomy: 'full', goal: 'g' });

      // Temp worker strict sandbox, symlink, network, policy, tool, read & shell isolation
      const m = h.missions.createMission({
        title: '安全隔离回归',
        goal: 'g',
        steps: [{ nodeKey: 'eval', title: 'Eval', objective: 'o', workerType: 'temp', tempRole: 'sec-eval' }],
      });
      const evalNode = m.nodes[0];
      const tempTask = h.store.tasks.getById(evalNode.taskId);
      const allowedRoots = tempTask.capabilityCeiling.allowedWriteRoots;

      // Symlink escape inside sandbox/temp/<nodeId>/m -> workspace/memory
      fs.mkdirSync(path.join(ws, 'memory'), { recursive: true });
      const linkPath = path.join(ws, 'sandbox', 'temp', evalNode.id, 'm');
      try {
        fs.symlinkSync(path.join(ws, 'memory'), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        assert.throws(() => resolveTaskSandboxMount(ws, `sandbox/temp/${evalNode.id}/m`, tempTask, canonicalPath), /禁止越界/);
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
          // Windows without symlink privilege — still test canonicalized non-symlink path mount root scoping
        } else if (err instanceof assert.AssertionError) {
          throw err;
        }
      }
      const mount = resolveTaskSandboxMount(ws, `sandbox/temp/${evalNode.id}/sub`, tempTask, canonicalPath);
      assert.equal(mount.workspaceRoot, path.resolve(ws, 'sandbox', 'temp', evalNode.id));

      // Temp worker sandbox allowNetwork=true denied; explicit sandbox:'deny' policy respected
      const permDefault = new PermissionSession({checkMemoryConstraint:()=>null});
      assert.equal(
        permDefault.evaluate(tempTask, { sessionId: 's', toolName: 'kith_sandbox_exec', title: 'sbx', rawInput: { command: 'curl x', allowNetwork: true }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] }).decision,
        'deny',
      );
      const permDenySbx = new PermissionSession({ checkMemoryConstraint: i=>i.rule==='sandbox'?{decision:'deny',reason:'owner constraint'}:null });
      assert.equal(
        permDenySbx.evaluate(tempTask, { sessionId: 's', toolName: 'kith_sandbox_exec', title: 'sbx', rawInput: { command: 'echo ok' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] }).decision,
        'deny',
      );

      // Temp worker strict tool allowlist & host shellRead denied & host read_file outside allowed roots denied
      for (const blocked of ['kith_email_accounts', 'kith_email_list', 'kith_email_read', 'kith_context_search', 'kith_context_expand', 'kith_memory_search', 'kith_cancel_task', 'kith_mission_cancel', 'kith_drive_connect', 'kith_discovery_feedback', 'kith_dispatch_task', 'kith_read_skill', 'kith_inspect_task', 'kith_mission_status']) {
        assert.equal(
          permDefault.evaluate(tempTask, { sessionId: 's', toolName: blocked, title: blocked, rawInput: {}, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] }).decision,
          'deny',
          `temp worker must be denied ${blocked}`,
        );
      }
      assert.equal(
        permDefault.evaluate(tempTask, { sessionId: 's', toolName: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls -la' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] }).decision,
        'deny',
      );
      assert.equal(
        permDefault.evaluate(tempTask, { sessionId: 's', toolName: 'read_file', kind: 'read', title: 'read core', rawInput: { Path: path.join(ws, 'memory', 'core.md') }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] }).decision,
        'deny',
      );
      assert.equal(
        permDefault.evaluate(tempTask, { sessionId: 's', toolName: 'read_file', kind: 'read', title: 'read mission artifact', rawInput: { Path: path.join(ws, 'artifacts', 'missions', m.mission.id, 'eval', 'out.md') }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] }).decision,
        'allow',
      );

      // Shell glob bypass (cat workspace/sec*ets.env) must NOT be auto-allowed as shellRead
      assert.notEqual(
        decideTaskPermission({ sessionId: 's', toolName: 'run_command', kind: 'execute', title: 'glob', rawInput: { CommandLine: 'cat workspace/sec*ets.env' }, options: [] }).decision,
        'allow',
      );

      // Windows case-mismatched workspace root still blocks FORBIDDEN_WORKSPACE_ROOTS (config/settings.json)
      const caseWs = process.platform === 'win32'
        ? (ws[0] === ws[0].toLowerCase() ? ws[0].toUpperCase() + ws.slice(1) : ws[0].toLowerCase() + ws.slice(1))
        : ws;
      assert.equal(isPathAllowedWithinRoots(path.join(ws, 'config', 'settings.json'), ws, [caseWs], ws), false);

      // ws:discovery & task-lane callers cannot escalate via mission tools or manual workstream
      const { task: discTask } = h.tasks.dispatchTask({ scopeId: 'ws:discovery', kind: 'discovery-collect', title: 'disc', payload: {} }, undefined, { origin: 'discovery', readOnly: true, denyPlatformWrites: true, allowDiscoveryReadOnly: true });
      for (const tool of ['kith_mission_create', 'kith_mission_cancel', 'kith_summon_temp_worker', 'kith_workstream_create', 'kith_promote_temp_role']) {
        assert.equal(
          permDefault.evaluate(discTask, { sessionId: 's', toolName: tool, title: tool, rawInput: {}, options: [] }, { workspaceDir: ws }).decision,
          'deny',
        );
      }
      assert.throws(() => h.missions.summonTempWorker({ title: 'x', tempRole: 'r', objective: 'o' }, discTask.id), /探索任务禁止/);
      assert.throws(() => h.missions.createMission({ title: 'x', goal: 'g', steps: [{ nodeKey: 'a', title: 'A', objective: 'o', workerType: 'workstream', targetSlug: 'manual-ws' }] }, 'ws:discovery', discTask.id), /探索任务禁止/);

      // Tool handler boundary blocks Task Lane from missionCreate / missionCancel / promoteTempRole
      const toolHandlers = createMissionToolHandlers(h.missions, h.promotion, () => 'main');
      await assert.rejects(() => toolHandlers.missionCreate({ title: 'x', goal: 'g', steps: [] }, { lane: 'task', taskId: discTask.id }), /仅主管对话通道/);
      await assert.rejects(() => toolHandlers.missionCancel({ missionId: m.mission.id }, { lane: 'task', taskId: discTask.id }), /仅主管对话通道/);
      await assert.rejects(() => toolHandlers.promoteTempRole({ roleSlug: 'r', title: 't', goal: 'g' }, { lane: 'task', taskId: discTask.id }), /仅主管对话通道/);

      // mission-step gets delegationDepth: 1 (no recursive missions) and clamps live autonomy in prepareTask
      const mWs = h.missions.createMission({
        title: '正式工位步骤',
        goal: 'g',
        steps: [{ nodeKey: 'run', title: 'Run', objective: 'o', workerType: 'workstream', targetSlug: 'full-ws' }],
      });
      const stepTask = h.store.tasks.getById(mWs.nodes[0].taskId);
      assert.equal(stepTask.capabilityCeiling.delegationDepth, 1);
      assert.throws(() => h.missions.createMission({
        title: '递归炸弹',
        goal: 'g',
        steps: [{ nodeKey: 'r', title: 'R', objective: 'o', workerType: 'temp', tempRole: 'r' }],
      }, 'ws:full-ws', stepTask.id), /禁止创建新协作单/);

      h.workstreams.updateWorkstream('full-ws', { autonomy: 'draft' });
      const clampedTask = prepareTask(stepTask, { workstreams: h.workstreams, memory: h.mem });
      assert.equal(typeof clampedTask, 'object');
      assert.equal(clampedTask.capabilityCeiling.autonomy, 'draft');

      h.workstreams.updateWorkstream('full-ws', { autonomy: 'manual' });
      assert.equal(prepareTask(stepTask, { workstreams: h.workstreams, memory: h.mem }), 'cancel');
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });
});

test('Regression Sec P1-1, P1-2, P1-3 & P2-1: step type validation, web route readJson CSRF/bounds, markdown attr safety, artifact scoping', async () => {
  // P1-1: malformed steps throw clean Error (never raw TypeError)
  for (const badSteps of [[{}], [{ nodeKey: 123, title: 't', objective: 'o', workerType: 'temp', tempRole: 'r' }], [{ nodeKey: 'a', title: 't', objective: 'x'.repeat(2001), workerType: 'temp', tempRole: 'r' }], [{ nodeKey: 'a', title: 't', objective: 'o', workerType: 'temp', tempRole: 'r', dependsOn: [123] }]]) {
    assert.throws(() => validateMissionPlan({ title: 'T', goal: 'G', steps: badSteps }), (err) => err instanceof Error && !(err instanceof TypeError));
  }

  // P2-1: extractMissionArtifacts scopes rawOutput to current missionId and rejects '..'
  const scopedArts = extractMissionArtifacts(
    { taskId: 't1', status: 'done', summary: 'ok', artifactPath: 'artifacts/missions/mis_ok/s1/../../secrets.env', finishedAt: new Date().toISOString() },
    'See artifacts/missions/mis_ok/s1/report.md and artifacts/missions/mis_other/s1/leak.md and artifacts/missions/mis_ok/../secrets.env',
    'mis_ok', 's1', candidate=>candidate==='artifacts/missions/mis_ok/s1/report.md',
  );
  assert.deepEqual(scopedArts, ['artifacts/missions/mis_ok/s1/report.md']);

  // P1-3: markdown.js inline code inside image/link label cannot inject raw quotes/tags into HTML attributes
  const imgHtml = renderMarkdown('![a `b` c](/api/artifacts?path=artifacts/x.png&raw=1)');
  assert.match(imgHtml, /alt="a b c"/);
  assert.match(imgHtml, /data-preview-title="a b c"/);
  assert.doesNotMatch(imgHtml, /alt="[^"]*<code/);

  // P1-2: web-routes-missions preserves 415/400 from readJson, enforces bounds, forwards platforms, defaults empty ?limit=
  let capturedLimit = -1;
  let capturedPromote = null;
  const routes = createMissionRoutes({
    listMissions: (limit) => { capturedLimit = limit; return []; },
    getMissionDetail: () => null,
    cancelMission: async () => null,
    retryNode: () => null,
    listTempRoleCandidates: () => [],
    promoteTempRole: (input) => { capturedPromote = input; return { ok: true, worker: {}, notice: 'ok' }; },
  });
  let statusOut = 0;
  await routes.handle({
    method: 'GET',
    url: new URL('http://127.0.0.1/api/missions?limit='),
    readJson: async () => ({}),
    sendJson: (s) => { statusOut = s; },
  });
  assert.equal(statusOut, 200);
  assert.equal(capturedLimit, 30);

  await assert.rejects(() => routes.handle({
    method: 'POST', ownerSessionKey: 'verified-test-owner',
    url: new URL('http://127.0.0.1/api/missions/mis_1/cancel'),
    readJson: async () => { throw new HttpError(415, 'Content-Type must be application/json.'); },
    sendJson: () => {},
  }), (err) => err instanceof HttpError && err.statusCode === 415);

  await assert.rejects(() => routes.handle({
    method: 'POST', ownerSessionKey: 'verified-test-owner',
    url: new URL('http://127.0.0.1/api/missions/mis_1/nodes/mnd_1/retry'),
    readJson: async () => { throw new HttpError(415, 'Content-Type must be application/json.'); },
    sendJson: () => {},
  }), (err) => err instanceof HttpError && err.statusCode === 415);

  await routes.handle({
    method: 'POST', ownerSessionKey: 'verified-test-owner',
    url: new URL('http://127.0.0.1/api/missions/temp-roles/r1/promote'),
    readJson: async () => ({ title: 'Role 1', goal: 'Goal 1', platforms: ['juejin', 'csdn'] }),
    sendJson: (s) => { statusOut = s; },
  });
  assert.equal(statusOut, 200);
  assert.deepEqual(capturedPromote,{roleSlug:'r1',title:'Role 1'},'legacy goal/platform/SOP fields cannot enter worker authority');
});


test('revision: durable plan criteria, receipt evidence, real artifacts, review pause and safe retry', async()=>{
  await withTempWs(async ws=>{
    const h=createHarness(ws);
    try {
      const base=()=>({title:'Finite Plan',goal:'Evaluate locally',steps:[
        {nodeKey:'source',title:'Source',objective:'Read inputs',workerType:'temp',tempRole:'reader',acceptanceCriteria:['Produce report','Report failures']},
        {nodeKey:'next',title:'Next',objective:'Consume report',workerType:'temp',tempRole:'reader',dependsOn:['source']},
      ]});
      assert.throws(()=>validateMissionPlan({...base(),steps:[{...base().steps[0],acceptanceCriteria:['']}] }),/acceptanceCriteria/);
      assert.throws(()=>validateMissionPlan({...base(),steps:[{...base().steps[0],acceptanceCriteria:Array(7).fill('a')}] }),/acceptanceCriteria/);
      let plan=h.missions.createMission(base()), node=plan.nodes.find(n=>n.nodeKey==='source');
      assert.deepEqual(node.acceptanceCriteria,['Produce report','Report failures']);
      const task=h.store.tasks.getById(node.taskId);
      assert.deepEqual(JSON.parse(task.payloadJson).acceptanceCriteria,node.acceptanceCriteria);
      assert.equal(h.missions.isActiveTask(task),true);
      const claimed=`artifacts/missions/${plan.mission.id}/source/claimed.md`;
      const actual=`artifacts/missions/${plan.mission.id}/source/actual.md`;
      fs.writeFileSync(path.join(ws,actual),'real deliverable');
      h.finishTask(task.id,'done',`Worker mentions ${claimed} and ${actual}`);
      plan=h.missions.getMissionDetail(plan.mission.id);
      node=plan.nodes.find(n=>n.nodeKey==='source');
      assert.equal(node.status,'done');
      assert.deepEqual(node.outputArtifacts,[actual]);
      const downstream=plan.nodes.find(n=>n.nodeKey==='next');
      assert.deepEqual(JSON.parse(h.store.tasks.getById(downstream.taskId).payloadJson).upstreamDeliverables[0].artifacts,[actual]);
      assert.equal(h.missions.isActiveTask(task),false,'stale finished binding denied');

      // A requeued legacy task with live side-effect evidence may not start again under the same binding.
      const replay = h.missions.createMission(base());
      const replayNode = replay.nodes.find(n=>n.nodeKey==='source'), queued = h.store.tasks.getById(replayNode.taskId);
      assert.equal(queued.status,'queued');
      assert.equal(h.store.actions.reserve({id:'act_'+queued.id,taskId:queued.id,scopeId:queued.scopeId,platform:'x',account:'synthetic',actionType:'publish',contentHash:queued.id}).allowed,true);
      assert.equal(h.missions.isActiveTask(queued),false);
      h.missions.reconcileOnStartup();
      assert.equal(h.missions.getMissionDetail(replay.mission.id).mission.status,'paused');
      assert.equal(h.missions.getMissionDetail(replay.mission.id).nodes.find(n=>n.id===replayNode.id).status,'needs_review');

      // Terminal status alone cannot invent completion. A missing bound task remains review, no auto replay.
      for (const mode of ['missing','missing-receipt','platform-issue','artifact-missing','effect','reserved','uncertain','confirmed']) {
        const created=h.missions.createMission(base());
        const first=created.nodes.find(n=>n.nodeKey==='source'), t=h.store.tasks.getById(first.taskId);
        if(mode==='missing'){
          const db=new DatabaseSync(path.join(ws,'kith.db'));
          try{db.prepare('DELETE FROM tasks WHERE id=?').run(t.id);}finally{db.close();}
          h.missions.reconcileOnStartup();
        }else if(mode==='missing-receipt'){
          const db=new DatabaseSync(path.join(ws,'kith.db'));
          try{db.prepare("UPDATE tasks SET status='done', receipt_json=NULL WHERE id=?").run(t.id);}finally{db.close();}
          h.missions.reconcileOnStartup();
        }else{
          const c = h.lifecycle.claim(h.store.tasks.getById(t.id));
          if(mode==='effect') h.lifecycle.markSideEffect(t.id, c.attempt.id);
          if(['reserved','uncertain','confirmed'].includes(mode)){
            const id='act_'+t.id;
            assert.equal(h.store.actions.reserve({id,taskId:t.id,scopeId:t.scopeId,platform:'x',account:'synthetic',actionType:'publish',contentHash:'synthetic-'+t.id}).allowed,true);
            if(mode!=='reserved') assert.equal(h.store.actions.finish({actionId:id,status:mode,note:'synthetic'},{taskId:t.id,scopeId:t.scopeId},'reserved','runtime')?.status,mode);
          }
          const receipt={taskId:t.id,scopeId:t.scopeId,finishedAt:new Date().toISOString(),summary:'synthetic terminal',reportedOutcome:{status:'completed',summary:'synthetic terminal'},
            status:mode==='platform-issue'||mode==='artifact-missing'||mode==='reserved'?'done':'failed',
            ...(mode==='platform-issue'?{platformIssues:[{platform:'x',status:'failed',detail:'synthetic failure'}]}:{}),
            ...(mode==='artifact-missing'?{artifactPath:`artifacts/missions/${created.mission.id}/source/fake.md`}:{})};
          h.lifecycle.complete(t.id, c.attempt.id, receipt, receipt.summary);h.bus.emit('task.completed',{receipt,rawOutput:receipt.summary});
        }
        const current=h.missions.getMissionDetail(created.mission.id), paused=current.nodes.find(n=>n.nodeKey==='source');
        assert.equal(current.mission.status,'paused',mode);
        assert.equal(paused.status,'needs_review',mode);
        assert.equal(paused.attempt,1,mode);
        assert.equal(current.nodes.find(n=>n.nodeKey==='next').status,'pending',mode);
        h.missions.reconcileOnStartup();
        assert.equal(h.missions.getMissionDetail(created.mission.id).mission.status,'paused',mode);
        assert.equal(h.missions.isActiveTask(t),false,mode);
        if(!['platform-issue','artifact-missing'].includes(mode)){
          assert.throws(()=>h.missions.retryNode(created.mission.id,first.id),/禁止重跑|重跑安全/,mode);
        }
      }
    }finally{h.coordinator.dispose();h.store.close();}
  });
});

test('explicit worker incomplete/blocked outcomes override done receipts and verified artifacts',async()=>{
  await withTempWs(async ws=>{
    const h=createHarness(ws);
    try{
      for(const [outcome,effect] of [['incomplete',false],['blocked',true]]){
        const plan=h.missions.createMission({title:'Verify outcome',goal:'Generate report',steps:[
          {nodeKey:'source',title:'Source',objective:'Read inputs',workerType:'temp',tempRole:'reader'},
          {nodeKey:'next',title:'Next',objective:'Consume result',workerType:'temp',tempRole:'reader',dependsOn:['source']}
        ]});
        const node=plan.nodes.find(n=>n.nodeKey==='source'), task=h.store.tasks.getById(node.taskId);
        const artifactPath=`artifacts/missions/${plan.mission.id}/source/partial.md`;
        fs.writeFileSync(path.join(ws,artifactPath),'Partial real result');
        const c = h.lifecycle.claim(h.store.tasks.getById(task.id));
        if(effect)h.lifecycle.markSideEffect(task.id, c.attempt.id);
        const receipt={taskId:task.id,scopeId:task.scopeId,status:'done',summary:'Worker stopped normally',
          finishedAt:new Date().toISOString(),artifactPath,reportedOutcome:{status:outcome,summary:'Missing source',...(outcome==='blocked'?{blocker:'Missing source'}:{})}};
        h.lifecycle.complete(task.id, c.attempt.id, receipt, receipt.summary);
        assert.deepEqual(h.store.tasks.getById(task.id).receipt.reportedOutcome,receipt.reportedOutcome);
        assert.throws(()=>h.store.missions.settleNodeAttempt({nodeId:node.id,expectedTaskId:task.id,status:'done',outputArtifacts:[artifactPath]}),/not safe for settlement/);
        h.bus.emit('task.completed',{receipt,rawOutput:artifactPath});
        const paused=h.missions.getMissionDetail(plan.mission.id);
        assert.equal(paused.mission.status,'paused');
        assert.equal(paused.nodes.find(n=>n.nodeKey==='source').status,'needs_review');
        assert.match(paused.nodes.find(n=>n.nodeKey==='source').errorMessage,/Missing source/);
        assert.equal(paused.nodes.find(n=>n.nodeKey==='next').status,'pending');
        h.missions.reconcileOnStartup();
        assert.equal(h.missions.getMissionDetail(plan.mission.id).nodes.find(n=>n.nodeKey==='source').status,'needs_review');
        if(effect) assert.throws(()=>h.missions.retryNode(plan.mission.id,node.id),/禁止重跑/);
        else assert.equal(h.missions.retryNode(plan.mission.id,node.id).nodes.find(n=>n.nodeKey==='source').attempt,2);
      }
    }finally{h.coordinator.dispose();h.store.close();}
  });
});

test('only trusted SQLite external outcome provenance can settle/retry a plan',async()=>{
  await withTempWs(async ws=>{
    const h=createHarness(ws);
    try {
      for (const status of ['confirmed','failed_safe']) for(const source of ['adapter','verified_readonly','user_reconcile','model_reported','model_reconcile',undefined]){
        const trusted=['adapter','verified_readonly','user_reconcile'].includes(source);
        const plan=h.missions.createMission({title:'Verify evidence',goal:'Evaluate',steps:[
          {nodeKey:'source',title:'Source',objective:'Perform synthetic work',workerType:'temp',tempRole:'reader'},
          {nodeKey:'next',title:'Next',objective:'Consume verified result',workerType:'temp',tempRole:'reader',dependsOn:['source']}
        ]});
        const node=plan.nodes.find(n=>n.nodeKey==='source'),task=h.store.tasks.getById(node.taskId);
        const id='act_'+task.id;
        assert.equal(h.store.actions.reserve({id,taskId:task.id,scopeId:task.scopeId,platform:'x',account:'synthetic',actionType:'publish',contentHash:task.id}).allowed,true);
        assert.equal(h.store.actions.finish({actionId:id,status,note:'test evidence',externalUrl:'https://example.test/action'},{taskId:task.id,scopeId:task.scopeId},'reserved',source)?.evidenceSource,source);
        assert.equal(h.missions.isActiveTask(task),status==='failed_safe'&&trusted,'queued admission requires proven replay safety');
        const receipt={taskId:task.id,scopeId:task.scopeId,status:status==='confirmed'?'done':'failed',
          summary:'Synthetic outcome',reportedOutcome:{status:'completed',summary:'Synthetic outcome'},finishedAt:new Date().toISOString()};
        h.completeTask(task.id, receipt, receipt.summary);
        if(!trusted){
          assert.throws(()=>h.store.missions.settleNodeAttempt({nodeId:node.id,expectedTaskId:task.id,status:status==='confirmed'?'done':'pending'}),/not safe for settlement/,'DB proof gate');
        }
        h.bus.emit('task.completed',{receipt,rawOutput:receipt.summary});
        const detail=h.missions.getMissionDetail(plan.mission.id),restored=detail.nodes.find(n=>n.nodeKey==='source');
        if(!trusted){
          assert.equal(restored.status,'needs_review');
          assert.equal(detail.mission.status,'paused');
          assert.equal(detail.nodes.find(n=>n.nodeKey==='next').status,'pending');
          assert.throws(()=>h.missions.retryNode(plan.mission.id,node.id),/禁止重跑/);
        }else if(status==='confirmed'){
          assert.equal(restored.status,'done');
          assert.equal(detail.nodes.find(n=>n.nodeKey==='next').status,'running');
        }else{
          assert.equal(restored.status,'running');
          assert.equal(restored.attempt,2);
          assert.notEqual(restored.taskId,task.id);
        }
      }
    }finally{h.coordinator.dispose();h.store.close();}
  });
});

test('new mission acceptance marker requires valid report, legacy receipts remain readable',async()=>{
  await withTempWs(async ws=>{
    const h=createHarness(ws);
    try{
      for(const report of [undefined,null,{status:'completed',summary:''},{status:'completed',summary:'ok',next:'escape'},{status:'blocked',summary:'blocked'},{status:'made_up',summary:'ok'}]){
        const plan=h.missions.createMission({title:'Verify outcome',goal:'Generate report',steps:[{nodeKey:'source',title:'Source',objective:'Read inputs',workerType:'temp',tempRole:'reader'}]});
        const node=plan.nodes[0],task=h.store.tasks.getById(node.taskId);
        const receipt={taskId:task.id,scopeId:task.scopeId,status:'done',summary:'Worker run finished',
          finishedAt:new Date().toISOString(),reportedOutcome:report};
        h.completeTask(task.id, receipt, receipt.summary);
        assert.throws(()=>h.store.missions.settleNodeAttempt({nodeId:node.id,expectedTaskId:task.id,status:'done'}),/not safe for settlement/);
        h.bus.emit('task.completed',{receipt,rawOutput:receipt.summary});
        assert.equal(h.missions.getMissionDetail(plan.mission.id).nodes[0].status,'needs_review');
      }
      const legacy=h.missions.createMission({title:'Old task',goal:'Legacy goal',steps:[{nodeKey:'source',title:'Source',objective:'Old worker',workerType:'temp',tempRole:'reader'}]});
      const lnode=legacy.nodes[0],ltask=h.store.tasks.getById(lnode.taskId),db=new DatabaseSync(path.join(ws,'kith.db'));
      try{const p=JSON.parse(ltask.payloadJson);delete p.acceptanceCriteria;db.prepare('UPDATE tasks SET payload_json=? WHERE id=?').run(JSON.stringify(p),ltask.id);}finally{db.close();}
      const receipt={taskId:ltask.id,scopeId:ltask.scopeId,status:'done',summary:'Old durable receipt',finishedAt:new Date().toISOString()};
      h.completeTask(ltask.id, receipt, receipt.summary);h.bus.emit('task.completed',{receipt,rawOutput:receipt.summary});
      assert.equal(h.missions.getMissionDetail(legacy.mission.id).nodes[0].status,'done');
    }finally{h.coordinator.dispose();h.store.close();}
  });
});

test('mission artifact ownership rejects symlink ancestors, hardlinks, directories, empty files and other nodes',async()=>{
  await withTempWs(async ws=>{
    const h=createHarness(ws);
    try{
      for(const mode of ['symlink-ancestor','symlink-root','file-symlink','hardlink','empty','directory','other-node','offload','regular']){
        const plan=h.missions.createMission({title:'Ownership',goal:'Verify',steps:[{nodeKey:'source',title:'Source',objective:'Read',workerType:'temp',tempRole:'reader'}]});
        const node=plan.nodes[0],task=h.store.tasks.getById(node.taskId);
        const root=`artifacts/missions/${plan.mission.id}/source`, other=`artifacts/missions/${plan.mission.id}/other`, owner={taskId:task.id,missionId:plan.mission.id,nodeKey:node.nodeKey};
        fs.mkdirSync(path.join(ws,other),{recursive:true});fs.writeFileSync(path.join(ws,other,'stolen.md'),'other node result');
        let rel=root+'/result.md';
        if(mode==='symlink-ancestor'){
          fs.symlinkSync(path.join(ws,other),path.join(ws,root,'link'),'dir');rel=root+'/link/stolen.md';
        }else if(mode==='symlink-root'){
          fs.rmdirSync(path.join(ws,root));fs.symlinkSync(path.join(ws,other),path.join(ws,root),'dir');rel=root+'/stolen.md';
        }else if(mode==='file-symlink')fs.symlinkSync(path.join(ws,other,'stolen.md'),path.join(ws,rel));
        else if(mode==='hardlink')fs.linkSync(path.join(ws,other,'stolen.md'),path.join(ws,rel));
        else if(mode==='empty')fs.writeFileSync(path.join(ws,rel),'');
        else if(mode==='directory')fs.mkdirSync(path.join(ws,rel));
        else if(mode==='other-node')rel=other+'/stolen.md';
        else if(mode==='offload')rel=h.store.artifacts.offloadArtifact(task.id,'result.md','host-written result');
        else fs.writeFileSync(path.join(ws,rel),'actual file');
        const valid=mode==='offload'||mode==='regular';
        assert.equal(h.store.artifacts.verifyOwnedArtifact(rel,owner),valid,mode);
        const receipt={taskId:task.id,scopeId:task.scopeId,status:'done',summary:'Worker run finished',artifactPath:rel,
          finishedAt:new Date().toISOString(),reportedOutcome:{status:'completed',summary:'Reported complete'}};
        h.completeTask(task.id, receipt, receipt.summary);h.bus.emit('task.completed',{receipt,rawOutput:rel});
        const after=h.missions.getMissionDetail(plan.mission.id).nodes[0];
        assert.equal(after.status,valid?'done':'needs_review',mode);
        assert.deepEqual(after.outputArtifacts,valid?[rel]:[],mode);
      }
    }finally{h.coordinator.dispose();h.store.close();}
  });
});

test('host-detected execution failure without worker report may safely retry a bounded plan',async()=>{
  await withTempWs(async ws=>{
    const h=createHarness(ws);
    try{
      const plan=h.missions.createMission({title:'Retry host failure',goal:'Verify',maxRetries:1,steps:[{nodeKey:'source',title:'Source',objective:'Read',workerType:'temp',tempRole:'reader'}]});
      const node=plan.nodes[0],task=h.store.tasks.getById(node.taskId);
      const receipt={taskId:task.id,scopeId:task.scopeId,status:'failed',summary:'Provider connection failed',finishedAt:new Date().toISOString()};
      h.completeTask(task.id, receipt, receipt.summary);h.bus.emit('task.completed',{receipt,rawOutput:receipt.summary});
      const retry=h.missions.getMissionDetail(plan.mission.id).nodes[0];
      assert.equal(retry.attempt,2);assert.notEqual(retry.taskId,task.id);
    }finally{h.coordinator.dispose();h.store.close();}
  });
});

test('review verifies original unknown outcome after trusted recovery without replay',async()=>{
  await withTempWs(async ws=>{
    const h=createHarness(ws);
    try{
      const plan=h.missions.createMission({title:'Reconcile plan',goal:'Verify',steps:[
        {nodeKey:'source',title:'Source',objective:'Read',workerType:'temp',tempRole:'reader'},
        {nodeKey:'next',title:'Next',objective:'Consume',workerType:'temp',tempRole:'reader',dependsOn:['source']}
      ]});
      const node=plan.nodes.find(n=>n.nodeKey==='source'),task=h.store.tasks.getById(node.taskId),id='act_'+task.id;
      const c = h.lifecycle.claim(task);
      h.lifecycle.markSideEffect(task.id, c.attempt.id);
      assert.equal(h.store.actions.reserve({id,taskId:task.id,scopeId:task.scopeId,platform:'x',account:'synthetic',actionType:'publish',contentHash:task.id}).allowed,true);
      assert.equal(h.store.actions.finish({actionId:id,status:'uncertain',note:'unknown'},{taskId:task.id,scopeId:task.scopeId},'reserved','adapter')?.status,'uncertain');
      const artifactPath=h.store.artifacts.offloadArtifact(task.id,'result.md','Actual output');
      const receipt={taskId:task.id,scopeId:task.scopeId,status:'done',summary:'Worker finished',artifactPath,
        finishedAt:new Date().toISOString(),reportedOutcome:{status:'completed',summary:'Worker reported complete'}};
      h.lifecycle.complete(task.id, c.attempt.id, receipt, receipt.summary);h.bus.emit('task.completed',{receipt,rawOutput:receipt.summary});
      const initial=h.missions.getMissionDetail(plan.mission.id);
      assert.equal(initial.mission.status,'paused');
      assert.equal(h.missions.reviewNode(plan.mission.id,node.id).nodes.find(n=>n.id===node.id).status,'needs_review');
      assert.throws(()=>h.missions.retryNode(plan.mission.id,node.id),/禁止重跑/);
      assert.equal(h.store.actions.finish({actionId:id,status:'confirmed',note:'Checked external result'},{taskId:task.id,scopeId:task.scopeId},'uncertain','user_reconcile')?.status,'confirmed');
      const after=h.missions.reviewNode(plan.mission.id,node.id),source=after.nodes.find(n=>n.id===node.id),next=after.nodes.find(n=>n.nodeKey==='next');
      assert.equal(source.status,'done');assert.equal(source.taskId,task.id);assert.equal(source.attempt,1);
      assert.deepEqual(source.outputArtifacts,[artifactPath]);assert.equal(after.mission.status,'active');assert.equal(next.status,'running');
      const replay=h.missions.reviewNode(plan.mission.id,node.id);
      assert.equal(replay.nodes.find(n=>n.nodeKey==='next').taskId,next.taskId);
    }finally{h.coordinator.dispose();h.store.close();}
  });
});

test('external evidence must match the bound task, scope and immutable operation fields',async()=>{
  await withTempWs(async ws=>{
    let mode='wrong-scope';
    const h=createHarness(ws,rows=>mode==='wrong-task'?rows.map(a=>({...a,taskId:'another-task'})):rows);
    try{
      for(mode of ['wrong-scope','wrong-task','malformed-operation']) for(const status of ['confirmed','failed_safe']){
        const plan=h.missions.createMission({title:'Ledger identity',goal:'Verify',steps:[{nodeKey:'source',title:'Source',objective:'Read',workerType:'temp',tempRole:'reader'}]});
        const node=plan.nodes[0],task=h.store.tasks.getById(node.taskId),id='act_'+task.id;
        const scopeId=mode==='wrong-scope'?'ws:another':task.scopeId;
        const actionType=mode==='malformed-operation'?'':'publish';
        assert.equal(h.store.actions.reserve({id,taskId:task.id,scopeId,platform:'x',account:'synthetic',actionType,contentHash:task.id}).allowed,true);
        assert.equal(h.store.actions.finish({actionId:id,status,note:'synthetic'},{taskId:task.id,scopeId},'reserved','adapter')?.status,status);
        assert.equal(h.missions.isActiveTask(task),false,mode);
        const receipt={taskId:task.id,scopeId:task.scopeId,status:status==='confirmed'?'done':'failed',summary:'Worker finished',
          finishedAt:new Date().toISOString(),reportedOutcome:{status:'completed',summary:'Worker report'}};
        h.completeTask(task.id, receipt, receipt.summary);
        if(mode!=='wrong-task') assert.throws(()=>h.store.missions.settleNodeAttempt({nodeId:node.id,expectedTaskId:task.id,status:status==='confirmed'?'done':'pending'}),/not safe for settlement/);
        h.bus.emit('task.completed',{receipt,rawOutput:receipt.summary});
        const after=h.missions.getMissionDetail(plan.mission.id);
        assert.equal(after.mission.status,'paused',mode);assert.equal(after.nodes[0].status,'needs_review',mode);
      }
    }finally{h.coordinator.dispose();h.store.close();}
  });
});

test('v30 actually upgrades an existing mission with default acceptance criteria without rewriting it',async()=>{
  await withTempWs(async ws=>{
    const file=path.join(ws,'kith.db'), old=new DatabaseSync(file);
    runSqliteMigrations(old,{projectSlug},29);
    const now=new Date().toISOString();
    old.prepare("INSERT INTO missions(id,title,goal,origin_scope_id,status,max_nodes,max_retries,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run('mis_legacy','Old plan','Old goal','main','active',8,2,now,now);
    old.prepare("INSERT INTO mission_nodes(id,mission_id,node_key,title,objective,worker_type,temp_role,depends_on_json,status,attempt,max_retries,output_artifacts_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run('node_old','mis_legacy','one','Old node','Existing objective','temp','reader','[]','pending',0,2,'[]',now,now);
    old.close();
    const storage=createSqliteStorage(file,ws,{projectSlug});
    try{
      assert.ok(storage.getSchemaVersion()>=30);
      const detail=storage.missions.getMissionDetail('mis_legacy');
      assert.equal(detail.nodes[0].objective,'Existing objective');
      assert.deepEqual(detail.nodes[0].acceptanceCriteria,['提交本步骤产物/结果，并如实说明未验收事项']);
    }finally{storage.close();}
  });
});

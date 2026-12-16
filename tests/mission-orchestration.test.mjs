import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION } from '../dist/adapters/storage/sqlite-migrations.js';
import { validateMissionPlan } from '../dist/domain/missions/mission-graph.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { projectSlug } from '../dist/kernel/project-slug.js';
import { MissionOrchestrator } from '../dist/runtime/mission-orchestrator.js';
import { MissionPromotionService } from '../dist/runtime/mission-promotion.js';
import { resolveTaskSandboxWorkDir } from '../dist/runtime/mission-tool-handlers.js';
import { PermissionSession } from '../dist/runtime/permission-session.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/task-completion-coordinator.js';
import { taskResources } from '../dist/runtime/task-resources.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import { WorkstreamService } from '../dist/runtime/workstream-service.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-mission-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function createHarness(ws) {
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws, { projectSlug });
  const bus = new EventBus();
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, {
    workstreams: store.workstreams,
    schedulerControl: store.schedulerControl,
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
      store.tasks.updateStatus(taskId, 'cancelled');
      bus.emit('task.cancelled', { taskId });
      return { taskId, status: 'cancelled' };
    },
    workstreams: store.workstreams,
    messageRepo: store.messages,
    proactive,
    eventBus: bus,
    schedulerControl: store.schedulerControl,
    ensureDir: (dir) => fs.mkdirSync(dir, { recursive: true }),
  });
  const promotion = new MissionPromotionService({
    missionRepo: store.missions,
    workstreamRepo: store.workstreams,
    workstreams,
    memory: mem,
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

  const finishTask = (taskId, status, summary, artifactPath) => {
    const receipt = { taskId, scopeId: store.tasks.getById(taskId).scopeId, status, summary, artifactPath, finishedAt: new Date().toISOString() };
    store.tasks.finish(receipt, summary);
    bus.emit('task.completed', { receipt, rawOutput: summary });
  };

  return { store, bus, mem, tasks, proactive, workstreams, missions, promotion, coordinator, cancelledCalls, followups, finishTask };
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

      const permSession = new PermissionSession({});
      const allowedRoots = tempTask.capabilityCeiling.allowedWriteRoots;
      const deliverableFile = path.join(ws, 'artifacts', 'missions', detail.mission.id, 'eval', 'out.md');
      const outsideFile = path.join(ws, 'memory', 'core.md');

      const sbxVerdict = permSession.evaluate(tempTask, { sessionId: 's1', toolName: 'kith_sandbox_exec', title: 'sandbox', rawInput: { workDir: `sandbox/temp/${evalNode.id}`, command: 'python3 --version' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] });
      assert.equal(sbxVerdict.decision, 'allow');

      const pubVerdict = permSession.evaluate(tempTask, { sessionId: 's1', toolName: 'kith_read_public_page', title: 'read', rawInput: { url: 'https://github.com/a/b' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] });
      assert.equal(pubVerdict.decision, 'allow');

      const writeInside = permSession.evaluate(tempTask, { sessionId: 's1', toolName: 'write_file', title: 'write', kind: 'edit', rawInput: { Path: deliverableFile, Content: 'ok' }, options: [] }, { workspaceDir: ws, allowedWriteRoots: allowedRoots, cwd: allowedRoots[0] });
      assert.equal(writeInside.decision, 'allow');

      for (const blockedTool of ['kith_action_reserve', 'kith_send_email', 'kith_memory_save', 'kith_save_skill', 'kith_notify_user', 'kith_request_login', 'kith_summon_temp_worker', 'kith_mission_create', 'kith_promote_temp_role']) {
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

      const summoned = h.missions.summonTempWorker({
        title: '调研并发模型框架',
        tempRole: 'framework-researcher',
        objective: '分析优缺点',
      }, wsTask.id);
      assert.equal(summoned.ok, true);
      assert.ok(summoned.taskId);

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
      h.store.tasks.finish({ taskId: s1TaskId, scopeId: h.store.tasks.getById(s1TaskId).scopeId, status: 'done', summary: 'pre-crash finish', finishedAt: new Date().toISOString() }, 'pre-crash finish');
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

test('Temp-to-perm promotion enforces draft autonomy, seeds SOP lesson, and respects active workstream cap', async () => {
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

      const res = h.promotion.promoteTempRole({
        roleSlug: 'competitor-tracker',
        title: '竞品追踪专员',
        goal: '长期追踪重点竞品动态',
      });
      assert.equal(res.ok, true);
      assert.equal(res.workstream.autonomy, 'draft');
      const wsLessons = h.mem.listLessons(`ws:${res.workstream.slug}`);
      assert.equal(wsLessons.length, 1);
      assert.equal(h.promotion.listTempRoleCandidates().find((c) => c.roleSlug === 'competitor-tracker').promotedSlug, res.workstream.slug);

      // Fill remaining active workstreams up to 8, then verify 9th promotion is rejected
      for (let i = 2; i <= 8; i += 1) {
        h.workstreams.createWorkstream({ slug: `extra-${i}`, title: `Extra ${i}`, status: 'active', autonomy: 'draft', goal: 'g' });
      }
      assert.throws(() => h.promotion.promoteTempRole({
        roleSlug: 'another-role',
        title: '超编工位',
        goal: 'g',
      }), /上限/);
    } finally {
      h.coordinator.dispose();
      h.store.close();
    }
  });
});

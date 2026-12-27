import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiscoveryRoutes } from '../dist/adapters/channels/web-routes-discovery.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createDefaultDiscoveryCollectors } from '../dist/adapters/signals/discovery-collectors.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../dist/contracts/discovery-types.js';
import { parseNaturalDiscoveryFeedback } from '../dist/domain/discovery/sharing.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { DEFAULT_CONTEXT_SLOTS } from '../dist/kernel/context-budget.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { DiscoveryService } from '../dist/runtime/discovery-service.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p1-t15-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

const mkMsg = (id, role, content, offsetSec) => ({
  id,
  sessionId: 's1',
  scopeId: 'main',
  role,
  content,
  createdAt: new Date(1_797_300_000_000 + offsetSec * 1000).toISOString(),
});

test('T15: Structured constraint compaction handles object/attribute scoping, value overlap, multi-round stability & removes test literals', async () => {
  // Static check: no hardcoded test-case literals remain in constraint-compaction / constraint-parser.
  for (const rel of ['src/runtime/memory/constraint-compaction.ts', 'src/runtime/memory/constraint-parser.ts']) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    for (const banned of ['甲模', '乙模', '用甲', '用乙']) {
      assert.equal(src.includes(banned), false, `${rel} must not contain hardcoded literal ${banned}`);
    }
  }

  // Case A: same object ("邮件"), orthogonal attributes (approval vs language) -> BOTH survive.
  await withTempWs(async (ws) => {
    const s = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const ctx = new ChatContextManager({
        messageRepo: s.messages, maintenance: s.maintenance,
        slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
      });
      s.messages.append(mkMsg('m1', 'user', '发邮件必须先确认', 1));
      s.messages.append(mkMsg('m2', 'user', '邮件标题改用英文', 2));
      for (let i = 1; i <= 7; i++) s.messages.append(mkMsg(`p_${i}`, 'user', `第${i}轮日常进度确认`, 10 + i));
      ctx.compactScope('main', true);
      const d = ctx.buildScopeBootstrapData('main');
      const boot = [...(d.scopeConstraints ?? []), d.scopeSummary ?? ''].join('\n');
      assert.match(boot, /发邮件必须先确认/);
      assert.match(boot, /邮件标题改用英文/);
    } finally { s.close(); }
  });

  // Case B: different objects ("日报" vs "周报"), same value ("丙模板") -> BOTH survive.
  await withTempWs(async (ws) => {
    const s = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const ctx = new ChatContextManager({
        messageRepo: s.messages, maintenance: s.maintenance,
        slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
      });
      s.messages.append(mkMsg('m1', 'user', '日报用丙模板', 1));
      s.messages.append(mkMsg('m2', 'user', '周报改成用丙模板', 2));
      for (let i = 1; i <= 7; i++) s.messages.append(mkMsg(`p_${i}`, 'user', `第${i}轮普通同步信息`, 10 + i));
      ctx.compactScope('main', true);
      const d = ctx.buildScopeBootstrapData('main');
      const boot = [...(d.scopeConstraints ?? []), d.scopeSummary ?? ''].join('\n');
      assert.match(boot, /日报用丙模板/);
      assert.match(boot, /周报改成用丙模板/);
    } finally { s.close(); }
  });

  // Case C: multi-clause partial replacement survives 3 consecutive compactions without old clause reappearing.
  await withTempWs(async (ws) => {
    const s = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const ctx = new ChatContextManager({
        messageRepo: s.messages, maintenance: s.maintenance,
        slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
      });
      s.messages.append(mkMsg('u1', 'user', '日报用A方案，周报用B方案', 1));
      for (let i = 1; i <= 6; i++) s.messages.append(mkMsg(`pa_${i}`, 'user', `第一批普通话题 ${i} 检查目录`, 10 + i));
      ctx.compactScope('main', true);

      s.messages.append(mkMsg('u2', 'user', '日报改用C方案', 30));
      for (let i = 1; i <= 6; i++) s.messages.append(mkMsg(`pb_${i}`, 'user', `第二批普通话题 ${i} 检查日志`, 40 + i));
      ctx.compactScope('main', true);

      for (let i = 1; i <= 6; i++) s.messages.append(mkMsg(`pc_${i}`, 'user', `第三批普通话题 ${i} 检查端口`, 70 + i));
      ctx.compactScope('main', true);

      const d = ctx.buildScopeBootstrapData('main');
      const boot = [...(d.scopeConstraints ?? []), d.scopeSummary ?? ''].join('\n');
      assert.equal(boot.includes('日报用A方案'), false, 'superseded clause must never reappear across 3 compactions');
      assert.match(boot, /周报用B方案/);
      assert.match(boot, /日报改用C方案/);
    } finally { s.close(); }
  });

  // Case D: unrelated constraints ("未经确认不得发布文章" + "不要覆盖文件") + ambiguous revoke keeps both.
  await withTempWs(async (ws) => {
    const s = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const ctx = new ChatContextManager({
        messageRepo: s.messages, maintenance: s.maintenance,
        slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
      });
      s.messages.append(mkMsg('c1', 'user', '未经确认不得发布文章', 1));
      s.messages.append(mkMsg('c2', 'user', '不要覆盖文件', 2));
      s.messages.append(mkMsg('c3', 'user', '旧约定作废', 3));
      for (let i = 1; i <= 6; i++) s.messages.append(mkMsg(`pd_${i}`, 'user', `常规对话轮次 ${i}`, 10 + i));
      ctx.compactScope('main', true);
      const d = ctx.buildScopeBootstrapData('main');
      const boot = [...(d.scopeConstraints ?? []), d.scopeSummary ?? ''].join('\n');
      assert.match(boot, /未经确认不得发布文章/);
      assert.match(boot, /不要覆盖文件/);
      assert.match(boot, /kith_context_expand/);
    } finally { s.close(); }
  });
});

test('T16: Read-only chat context, negation/question/quote immunity, non-fallback missing ID, and kith vs user scope separation', async () => {
  // Negations, questions, and quoted mentions return null from parseNaturalDiscoveryFeedback.
  assert.equal(parseNaturalDiscoveryFeedback('不要做成视频，只给我看原文'), null);
  assert.equal(parseNaturalDiscoveryFeedback('先别收藏'), null);
  assert.equal(parseNaturalDiscoveryFeedback('这条值得做成视频吗？'), null);
  assert.equal(parseNaturalDiscoveryFeedback('我们聊聊「做成视频」这个按钮的文案'), null);
  assert.equal(parseNaturalDiscoveryFeedback('要不要继续挖'), null);
  assert.equal(parseNaturalDiscoveryFeedback('少看这类')?.kind, 'less');
  assert.equal(parseNaturalDiscoveryFeedback('做成视频')?.kind, 'make_video');

  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const settingsStore = new SettingsStore(ws);
    settingsStore.update({ discovery: { ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, defaultCreationWorkstream: 'creator-ws' } });
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const workstreams = new WorkstreamService({
      memory: mem, artifacts: store.artifacts, tasks, proactive,
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: store.workstreams, actionRepo: store.actions,
      monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events, eventBus: bus,
    });

    try {
      const batch = store.discovery.commitSourceBatch({
        sourceKey: 'gh_ai', source: 'github', accountScope: 'public', enabled: true, ok: true,
        checkedAt: '2026-12-15T04:00:00.000Z', nextRunAt: '2026-12-15T05:00:00.000Z',
        items: [{
          source: 'github', accountScope: 'public', rawItemId: 'repo-1',
          url: 'https://github.com/demo/agent', canonicalUrl: 'https://github.com/demo/agent',
          entityKey: 'github:demo/agent', title: 'Demo Agent', summary: 'Interesting agent repo',
        }],
      });
      const discId = batch.affectedDiscoveryIds[0];
      store.discovery.upsertResearch({ discoveryId: discId, score: 80, facts: ['Verified benchmark'], shareEligible: true });
      store.messages.append({
        id: `discovery-share-${discId}-r1`, sessionId: 's', scopeId: 'main', role: 'assistant',
        content: `推荐 [发现编号: ${discId}]`, createdAt: new Date().toISOString(),
      });

      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors(),
        messageRepo: store.messages,
        eventBus: bus,
        dispatchResearchTask: (i) => tasks.dispatchTask(i),
        dispatchCreationTask: (i) => tasks.dispatchTask(i),
      });

      // 1. "不要做成视频，只给我看原文" -> 0 feedback, 0 tasks, returns original link.
      const negCtx = svc.resolveChatContext('不要做成视频，只给我看原文');
      assert.match(negCtx ?? '', /https:\/\/github\.com\/demo\/agent/);
      assert.equal(store.discovery.listFeedback({}).length, 0);
      assert.equal(store.tasks.list(20).length, 0);

      // 2. Even imperative "做成视频" during chat context assembly performs ZERO mutations / ZERO tasks!
      const posCtx = svc.resolveChatContext('做成视频');
      assert.match(posCtx ?? '', /未写入数据库也未派单/);
      assert.equal(store.discovery.listFeedback({}).length, 0);
      assert.equal(store.tasks.list(20).length, 0);

      // 3. Explicit missing discovery ID NEVER falls back to latest shared item!
      const missCtx = svc.resolveChatContext('把 disc_missing999 忽略掉');
      assert.match(missCtx ?? '', /未找到编号 disc_missing999/);
      assert.equal(missCtx?.includes('Demo Agent'), false);
      assert.equal(store.discovery.listFeedback({}).length, 0);
      assert.equal(store.tasks.list(20).length, 0);

      // 4. MCP tool `kith_discovery_feedback` passes ctx & forces scope='kith'; HTTP route uses scope='user'.
      const handlers = createInternalToolHandlers({
        workspaceDir: ws, workstreams, memory: mem, tasks,
        sandbox: { name: 's', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { listRuns: () => [], runSelfHeal: async () => ({}) },
        proactive, loginPrompts: { requestLogin: async () => ({ ok: false }) },
        cancelTask: async () => ({ ok: true, id: 'x', alreadyDone: false }),
        discoveryRepo: store.discovery,
        discoveryFeedback: (i) => Promise.resolve({ ok: true, ...svc.recordFeedback({ ...i, scope: 'kith' }) }),
      });
      const specs = createInternalToolSpecs(handlers);
      const fbTool = specs.find((s) => s.name === 'kith_discovery_feedback');
      assert.ok(fbTool);
      const toolRes = await fbTool.execute(
        { discoveryId: discId, kind: 'more', note: 'agent-note' },
        { lane: 'chat', scopeId: 'main' },
      );
      assert.equal(toolRes.feedback.scope, 'kith', 'MCP tool call must force scope=kith, never user');

      const routes = createDiscoveryRoutes({
        getSettings: () => svc.getSettings(),
        listDiscoveries: (q) => svc.listDiscoveries(q),
        getDiscovery: (x) => svc.getDiscovery(x),
        listCursors: () => svc.listCursors(),
        collectDueSources: (n, k) => svc.collectDueSources(n, k),
        applyFeedback: (i) => svc.recordFeedback({ ...i, scope: 'user' }),
      });
      let code = 0, payload;
      await routes.handle({
        method: 'POST', url: new URL(`http://127.0.0.1:3190/api/discovery/${discId}/feedback`),
        readJson: async () => ({ kind: 'bookmark', note: 'human-note' }),
        sendJson: (s, d) => { code = s; payload = d; },
      });
      assert.equal(code, 200);
      assert.equal(payload.feedback.scope, 'user', 'authenticated HTTP route writes scope=user');
    } finally {
      workstreams.dispose();
      proactive.dispose();
      store.close();
    }
  });
});

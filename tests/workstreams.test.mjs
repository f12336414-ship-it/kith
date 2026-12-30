import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { DatabaseSync } from 'node:sqlite';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { buildDynamicCapabilities } from '../dist/runtime/capability-catalog.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-ws-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function createHarness(ws) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store.tasks, bus);
  const proactive = new ProactiveEngine(store.proactive, mem, { notify: async () => {} }, bus);
  const skills = new SkillLoader(ws, parseFrontmatter);
  const workstreams = new WorkstreamService({
    memory: mem,
    artifacts: store.artifacts,
    tasks,
    proactive,
    skills,
    workstreamRepo: store.workstreams,
    eventBus: bus,
  });
  return { bus, store, mem, tasks, proactive, skills, workstreams };
}

test('WorkstreamService parses project markdown, scopes explicit tasks/artifacts/skills/wakeup, and isolates projects', async () => {
  await withTempWs((ws) => {
    const { store, mem, tasks, proactive, workstreams } = createHarness(ws);

    mem.writeProject(
      'x-csdn-ops',
      [
        '---', 'status: active', 'autonomy: full', '---', '# X & CSDN 双平台运营项目',
        '',
        '## 当前阶段重点：先启动 CSDN',
        '以当前 **Kith 项目**为核心案例，输出 0-1 教学专栏连载。',
        '',
        '## 当前进展',
        '- 已产出第 1 篇草稿与总纲。',
        '',
        '## 下一步',
        '1. 审校第 1 篇草稿并定时巡检评论区。',
      ].join('\n')
    );
    mem.writeProject('other-ops', '---\nstatus: paused\nplatform: GitHub\n---\n\n# 开源维护\n\n## 目标\n维护仓库。\n');

    fs.mkdirSync(path.join(ws, 'artifacts', 'csdn'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'artifacts', 'csdn', 'ep01.md'), '# Episode 1\nBody', 'utf8');
    fs.writeFileSync(path.join(ws, 'artifacts', 'csdn', 'shot.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    fs.mkdirSync(path.join(ws, 'skills', 'csdn-kith-tutorial-ops'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'skills', 'csdn-kith-tutorial-ops', 'SKILL.md'),
      '---\nname: csdn-kith-tutorial-ops\ndescription: CSDN tutorial workflow\nscope: channel:csdn\n---\n\nSOP body',
      'utf8'
    );

    tasks.dispatchTask({ kind: 'content-ops', title: 'CSDN 第1篇定稿并保存草稿', project: 'x-csdn-ops', payload: { topic: 'ep1' } });
    tasks.dispatchTask({ kind: 'sandbox', title: 'Unassigned CSDN keyword should not pollute', payload: { sandboxCommand: 'echo ok' } });
    tasks.dispatchTask({ kind: 'research', title: 'Misleading CSDN keyword assigned elsewhere', project: 'other-ops', payload: {} });

    proactive.scheduleWakeup({ topicKey: 'ws:x-csdn-ops', note: '巡检 CSDN 首篇评论区', wakeAtIso: '2026-12-10T09:00:00.000Z' });

    const list = workstreams.listWorkstreams();
    const csdn = list.find((w) => w.slug === 'x-csdn-ops');
    assert.ok(csdn);
    assert.equal(csdn.title, 'X & CSDN 双平台运营项目');
    assert.equal(csdn.status, 'active');
    assert.ok(csdn.focus.includes('Kith 项目'));
    assert.ok(csdn.nextStep.includes('审校第 1 篇草稿'));
    assert.equal(csdn.totalRunCount, 1);
    assert.equal(csdn.recentRuns[0].kind, 'content-ops');
    assert.equal(csdn.artifacts.length, 2);
    assert.equal(csdn.artifacts.some((a) => a.relPath === 'artifacts/csdn/shot.png' && a.kind === 'image'), true);
    assert.equal(csdn.skills.length, 1);
    assert.equal(csdn.skills[0].id, 'csdn-kith-tutorial-ops');
    assert.equal(csdn.nextWakeup?.topicKey, 'ws:x-csdn-ops');

    const other = list.find((w) => w.slug === 'other-ops');
    assert.equal(other?.status, 'paused');
    assert.equal(other?.totalRunCount, 1);
    store.close();
  });
});

test('WorkstreamService createWorkstream, updateWorkstream, binary read guards, and startup waiting_approval recovery', async () => {
  await withTempWs((ws) => {
    const { store, tasks, workstreams } = createHarness(ws);

    const created = workstreams.createWorkstream({
      title: '纯中文运营计划',
      platforms: ['知乎', 'CSDN'],
      cadence: '每周一篇',
      goal: '持续输出真实实战文章。',
      nextStep: '梳理本周选题。',
    });
    assert.match(created.slug, /^work-[a-f0-9]{16}$/);
    assert.equal(created.status, 'active');

    const updated = workstreams.updateWorkstream(created.slug, { status: 'paused', cadence: '双周一篇' });
    assert.equal(updated?.status, 'paused');
    assert.equal(updated?.cadence, '双周一篇');
    assert.ok(updated?.rawContent.includes('持续输出真实实战文章。'));

    fs.mkdirSync(path.join(ws, 'artifacts', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'artifacts', 'demo', 'ok.png'), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(ws, 'artifacts', 'demo', 'note.md'), 'hi');
    assert.equal(store.artifacts.readArtifactBinary('artifacts/demo/ok.png')?.contentType, 'image/png');
    assert.equal(store.artifacts.readArtifactBinary('artifacts/demo/note.md').contentType, 'text/plain; charset=utf-8');
    assert.equal(store.artifacts.readArtifactBinary('../secrets.env'), null);
    assert.match(workstreams.formatActiveSummary(), /none/);
    workstreams.updateWorkstream(created.slug, { status: 'active' });
    assert.match(workstreams.formatActiveSummary(), new RegExp(created.slug));

    const tWait = tasks.dispatchTask({ kind: 'content-ops', title: 'Interrupted approval task', project: created.slug, payload: {} }).task;
    assert.equal(JSON.parse(tWait.payloadJson).project, created.slug);
    assert.equal(store.workstreams.findSlugByTaskId(tWait.id), created.slug);
    const lifecycle = new TaskLifecycleService(store.tasks);
    const waitClaim = lifecycle.claim(tWait);
    lifecycle.requestApproval(tWait.id, waitClaim.attempt.id);
    const rec = tasks.reconcileOnStartup();
    assert.equal(rec.needsCheckIds.includes(tWait.id), true);
    assert.equal(tasks.inspectTask(tWait.id)?.status, 'needs_human_check');
    store.close();
  });
});

test('WebChannel exposes workstreams CRUD, skill lookup, and binary artifact endpoints', async () => {
  await withTempWs(async (ws) => {
    const { bus, store, mem, skills, workstreams } = createHarness(ws);
    fs.mkdirSync(path.join(ws, 'artifacts', 'web'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'artifacts', 'web', 'preview.png'), Buffer.from([137, 80, 78, 71]));
    fs.mkdirSync(path.join(ws, 'skills', 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: Demo Skill\ndescription: d\nscope: general\n---\nBody', 'utf8');

    const routes = [
      createKnowledgeRoutes({
        memory: mem,
        skills,
        artifacts: store.artifacts,
        workstreams: {
          listWorkstreams: () => workstreams.listWorkstreams(),
          createWorkstream: (i) => workstreams.createWorkstream(i),
          updateWorkstream: (s, p) => workstreams.updateWorkstream(s, p),
          triggerWorkstream: (s, note, limit) => ({ accepted: Boolean(s && note === 'check' && limit === 'manual') }),
        },
      }),
    ];

    const sessions = new WebSessions(ws,path.join(ws,'sessions'));
    const web = new WebChannel(path.resolve('web'), routes, bus, { port: 0,sessions });
    await web.start();
    try {
      const base = `http://127.0.0.1:${web.getPort()}`;
      const pair = await fetch(base+'/api/session/pair',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({code:sessions.issue()})});
      assert.equal(pair.status,200);
      const auth = { Cookie:pair.headers.get('set-cookie').split(';')[0],Origin:base };
      const createRes = await fetch(`${base}/api/workstreams`, {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Web 测试工作流', platforms: ['CSDN'], browserProfile: 'editor', artifactDir: 'web' }),
      });
      assert.equal(createRes.status, 200);
      const { workstream } = await createRes.json();
      assert.equal(workstream.artifacts.length, 1);
      assert.equal(workstream.browserProfile, 'editor');
      assert.equal(store.workstreams.getBySlug(workstream.slug).browserProfile, 'editor');
      const trigger = autonomyLimit => fetch(base + '/api/workstreams/' + workstream.slug + '/trigger', {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ note:'check', autonomyLimit }),
      });
      assert.equal((await (await trigger('manual')).json()).accepted, true);
      assert.equal((await trigger('invalid')).status, 400);

      const listRes = await fetch(`${base}/api/workstreams`, { headers: auth });
      assert.equal((await listRes.json()).workstreams.length, 1);

      const patchRes = await fetch(`${base}/api/workstreams/${encodeURIComponent(workstream.slug)}`, {
        method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'archived', revision: workstream.revision }),
      });
      assert.equal((await patchRes.json()).workstream.status, 'archived');
      const stale = await fetch(`${base}/api/workstreams/${encodeURIComponent(workstream.slug)}`, {
        method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active', content: '# old', revision: workstream.revision }),
      });
      assert.equal(stale.status, 409);
      const current = await fetch(`${base}/api/workstreams`, { headers: auth });
      assert.equal((await current.json()).workstreams[0].status, 'archived');

      const skillRes = await fetch(`${base}/api/skills?id=demo-skill`, { headers: auth });
      assert.equal((await skillRes.json()).skill.name, 'Demo Skill');

      const imgRes = await fetch(`${base}/api/artifacts?path=artifacts/web/preview.png&raw=1`, { headers: auth });
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get('content-type'), 'image/png');
      assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
    } finally {
      await web.stop();
      store.close();
    }
  });
});

test('A work bootstrap reads only its own state, one write updates one index row, global summaries stay in main', async t => {
  await withTempWs(async ws => {
    const { store, workstreams } = createHarness(ws);
    try {
      for (const slug of ['alpha', 'beta']) workstreams.createWorkstream({ slug, title: slug, goal: slug + '_GOAL' });
      const upsert = t.mock.method(store.workstreams, 'upsert');
      workstreams.updateWorkstream('beta', { waitFor: 'user', waitReason: 'BETA_ONLY' });
      assert.equal(upsert.mock.callCount(), 1);
      const scans = t.mock.method(store.artifacts, 'listScopedArtifacts');
      const ctx = new ChatContextManager({ messageRepo: store.messages, maintenance: store.maintenance, workstreams });
      const caps = buildDynamicCapabilities({
        settings: { get: () => ({}) }, secrets: { get: () => null },
        externalMcps: { listConfigs: () => [] }, skillLoader: { listSkills: () => [] },
      });
      const a = JSON.stringify([ctx.buildScopeBootstrapData('ws:alpha'), caps]);
      assert.match(a, /alpha_GOAL/);
      assert.doesNotMatch(a, /BETA_ONLY|beta_GOAL/);
      assert.match(ctx.buildScopeBootstrapData('main').recentScopesIndex, /BETA_ONLY/);
      assert.equal(scans.mock.callCount(), 0);
    } finally { store.close(); }
  });
});

test('An old active task remains counted and archived links never expand to a SQL parameter list', async () => {
  await withTempWs(async ws => {
    const { store, tasks, workstreams } = createHarness(ws);
    const db = new DatabaseSync(path.join(ws, 'kith.db'));
    try {
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha' });
      const enqueue = title => tasks.dispatchTask({ project: 'alpha', title, kind: 'research' }).task;
      const seed = enqueue('pending');
      const lifecycle = new TaskLifecycleService(store.tasks);
      for (let i = 0; i < 100; i++) {
        const task = { ...seed, id: 'arch-' + i, idempotencyKey: 'k' + i, title: 'done ' + i };
        store.tasks.create(task);
        const c = lifecycle.claim(task);
        lifecycle.complete(task.id, c.attempt.id, { taskId: task.id, summary: task.title, status: 'done', finishedAt: new Date().toISOString() });
      }
      const one = workstreams.getWorkstream('alpha');
      assert.deepEqual([one.totalRunCount, one.activeRunCount, one.recentRuns.length], [101, 1, 15]);
      db.exec(`WITH RECURSIVE rows(x) AS (VALUES (1) UNION ALL SELECT x+1 FROM rows WHERE x < 33000)
        INSERT INTO workstream_runs(workstream_slug,task_id,created_at) SELECT 'alpha','old-'||x,'2020-01-01' FROM rows`);
      const ctx = new ChatContextManager({ messageRepo: store.messages, maintenance: store.maintenance, workstreams });
      assert.match(ctx.buildScopeBootstrapData('main').recentScopesIndex, /Alpha/);
      assert.equal(workstreams.listWorkstreams()[0].totalRunCount, 101);
    } finally { db.close(); store.close(); }
  });
});

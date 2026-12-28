import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION } from '../dist/adapters/storage/sqlite-migrations.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { selectScopedLessons, formatScopedLessonsSection } from '../dist/runtime/memory/lesson-selector.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-lesson-gov-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
}

test('Schema v7 preserves legacy verified lessons, supports new defaults, and round-trips Markdown/reindex/revert', async () => {
  await withTempDir(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const storage0 = createSqliteStorage(dbPath, ws);
    storage0.close();

    // Simulate a v6 database by copying existing table data without v7 columns and setting user_version = 6.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE lessons_v6 (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, summary TEXT NOT NULL, detail TEXT NOT NULL,
        source_task_id TEXT, hit_count INTEGER NOT NULL DEFAULT 1, superseded_by TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(scope, summary)
      );
      DROP TABLE lessons;
      ALTER TABLE lessons_v6 RENAME TO lessons;
      INSERT INTO lessons (id, scope, summary, detail, source_task_id, hit_count, created_at, updated_at)
        VALUES ('lesson_legacy', 'ws:social-ops', 'Legacy tip', 'Old but proven', 'task_old', 4, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      PRAGMA user_version = 6;
    `);
    raw.close();

    const upgraded = createSqliteStorage(dbPath, ws);
    assert.equal(upgraded.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.ok(LATEST_SCHEMA_VERSION >= 12);
    const legacyRow = upgraded.memory.getLessonById('lesson_legacy');
    assert.ok(legacyRow);
    assert.equal(legacyRow.status, 'verified');
    assert.equal(legacyRow.kind, 'playbook');
    assert.equal(legacyRow.niche, 'default');
    upgraded.close();

    // Verify Markdown round-trip (both new structured header and legacy header) + Git revert.
    const freshWs = path.join(ws, 'fresh');
    fs.mkdirSync(freshWs, { recursive: true });
    const bus = new EventBus();
    const s1 = createSqliteStorage(path.join(freshWs, 'kith.db'), freshWs);
    const mem1 = new MemoryService(freshWs, s1.memory, bus);
    mem1.init();

    const created = mem1.upsertLesson({
      scope: 'ws:social-ops',
      summary: 'Diagram hook',
      detail: 'Line one\nLine two',
      kind: 'playbook',
      niche: 'Architecture-Card',
      avoidWhen: 'pure news flash',
      sourceTaskId: 'task_101',
    });
    assert.equal(created.status, 'trial');
    assert.equal(created.niche, 'architecture-card');
    assert.equal(created.avoidWhen, 'pure news flash');

    const promoted = mem1.recordLessonFeedback({ lessonId: created.id, outcome: 'win', note: '250 views' });
    assert.equal(promoted.status, 'trial');
    const verified = mem1.recordLessonFeedback({ lessonId: created.id, outcome: 'win', note: '410 views' });
    assert.equal(verified.status, 'verified');
    assert.equal(verified.wins, 2);
    assert.equal(verified.trials, 2);

    // Append a legacy Markdown block manually and cold-reindex from Markdown.
    const mdFiles = fs.readdirSync(path.join(freshWs, 'lessons'));
    assert.ok(mdFiles.length >= 1);
    const mdPath = path.join(freshWs, 'lessons', mdFiles[0]);
    fs.appendFileSync(mdPath, '- **Legacy md entry** (hits=3, src=manual)\n  first line\n  second line\n', 'utf8');
    s1.close();

    const s2 = createSqliteStorage(path.join(freshWs, 'kith.db'), freshWs);
    const mem2 = new MemoryService(freshWs, s2.memory, bus);
    mem2.init();
    const reindexed = mem2.listLessons('ws:social-ops');
    const structured = reindexed.find((l) => l.summary === 'Diagram hook');
    const legacyMd = reindexed.find((l) => l.summary === 'Legacy md entry');
    assert.ok(structured);
    assert.equal(structured.status, 'verified');
    assert.equal(structured.niche, 'architecture-card');
    assert.equal(structured.avoidWhen, 'pure news flash');
    assert.equal(structured.detail, 'Line one\nLine two');
    assert.equal(structured.wins, 2);
    assert.equal(structured.trials, 2);
    assert.ok(legacyMd);
    assert.equal(legacyMd.status, 'verified');
    assert.equal(legacyMd.hitCount, 3);
    assert.equal(legacyMd.detail, 'first line\nsecond line');

    // Git revert restores retired lesson back to verified.
    mem2.recordLessonFeedback({ lessonId: structured.id, status: 'retired', byHuman: true, note: 'manual retire' });
    assert.equal(mem2.getLessonById(structured.id).status, 'retired');
    assert.equal(mem2.search('Diagram hook').lessons.length, 0);
    assert.equal(mem2.search('Diagram hook').memories.length, 0);
    assert.equal(mem2.revertCommit(mem2.listHistory()[0].hash), true);
    const restored = mem2.listLessons('ws:social-ops').find((l) => l.summary === 'Diagram hook');
    assert.equal(restored.status, 'verified');
    s2.close();
  });
});

test('Lesson lifecycle transitions, replacement swap, and 24-active scope cap work accurately', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();

    // Trial fails once without wins -> immediately retired.
    const lFail = mem.upsertLesson({ scope: 'ws:ops', summary: 'Bad trial', detail: 'Should retire on fail' });
    assert.equal(lFail.status, 'trial');
    const retiredTrial = mem.recordLessonFeedback({ lessonId: lFail.id, outcome: 'fail' });
    assert.equal(retiredTrial.status, 'retired');

    // Verified lesson degrades (<40% win rate with >=4 trials and >=3 fails) -> retired.
    const lDegrade = mem.upsertLesson({ scope: 'ws:ops', summary: 'Degrading rule', detail: 'Good then bad', status: 'verified' });
    mem.recordLessonFeedback({ lessonId: lDegrade.id, outcome: 'win' });
    mem.recordLessonFeedback({ lessonId: lDegrade.id, outcome: 'fail' });
    mem.recordLessonFeedback({ lessonId: lDegrade.id, outcome: 'fail' });
    const retiredVerified = mem.recordLessonFeedback({ lessonId: lDegrade.id, outcome: 'fail' });
    assert.equal(retiredVerified.status, 'retired');

    // replaceLessonId atomically retires old rule.
    const oldRule = mem.upsertLesson({ scope: 'ws:ops', summary: 'Old rule', detail: 'Obsolete', status: 'verified' });
    const newRule = mem.upsertLesson({
      scope: 'ws:ops',
      summary: 'New rule',
      detail: 'Better replacement',
      replaceLessonId: oldRule.id,
    });
    assert.equal(mem.getLessonById(oldRule.id).status, 'retired');
    assert.equal(newRule.status, 'trial');

    // Scope active cap = 24 (never retires pinned/invariant or the newly upserted lesson).
    const inv = mem.upsertLesson({ scope: 'ws:cap', summary: 'Hard invariant', detail: 'Never retire', kind: 'invariant', status: 'verified' });
    for (let i = 0; i < 26; i++) {
      mem.upsertLesson({ scope: 'ws:cap', summary: `Playbook ${i}`, detail: `Detail ${i}` });
    }
    const allCap = mem.listLessons('ws:cap').filter((l) => !l.supersededBy);
    const activeCap = allCap.filter((l) => l.status !== 'retired');
    assert.equal(activeCap.length, 24);
    assert.equal(mem.getLessonById(inv.id).status, 'verified');
    store.close();
  });
});

test('selectScopedLessons enforces stratified slots, diversity, 30d zero-win decay, and clean baseline every 10th run', () => {
  const nowMs = Date.parse('2026-12-14T00:00:00Z');
  const staleIso = '2026-10-01T00:00:00Z';
  const freshIso = '2026-12-13T12:00:00Z';
  const mk = (id, patch) => ({
    id, scope: 'ws:social-ops', kind: 'playbook', status: 'verified', niche: 'default',
    summary: id, detail: `Detail ${id}`, hitCount: 1, trials: 0, wins: 0, fails: 0, pinned: false,
    createdAt: freshIso, updatedAt: freshIso, ...patch,
  });

  const pool = [
    mk('inv1', { kind: 'invariant', pinned: true }),
    mk('inv2', { kind: 'invariant' }),
    mk('inv3', { kind: 'invariant' }),
    mk('pb_hook_top', { niche: 'short-hook', trials: 4, wins: 4, hitCount: 1 }),
    mk('pb_hook_dup', { niche: 'short-hook', trials: 3, wins: 2, hitCount: 1 }),
    mk('pb_deep', { niche: 'deep-dive', trials: 1, wins: 1, hitCount: 1 }),
    mk('pb_stale', { niche: 'postmortem', trials: 2, wins: 0, lastOutcomeAt: staleIso, updatedAt: staleIso }),
    mk('pb_retired', { status: 'retired', niche: 'comparison', wins: 10, trials: 10 }),
    mk('tr1', { status: 'trial', niche: 'postmortem', trials: 0 }),
    mk('tr2', { status: 'trial', niche: 'comparison', trials: 1 }),
    mk('anti1', { kind: 'antipattern', avoidWhen: 'already posted within 1h' }),
  ];

  const normal = selectScopedLessons('social-ops', pool, { maxItems: 6, runIndex: 3, nowMs });
  assert.equal(normal.cleanBaseline, false);
  const ids = normal.selected.map((l) => l.id);
  assert.equal(ids.length, 6);
  assert.ok(ids.includes('inv1'));
  assert.ok(ids.includes('inv2'));
  assert.ok(ids.includes('pb_hook_top'));
  assert.ok(ids.includes('pb_deep'));
  assert.equal(ids.includes('pb_hook_dup'), false);
  assert.equal(ids.includes('pb_stale'), false);
  assert.equal(ids.includes('pb_retired'), false);
  assert.equal(normal.selected.filter((l) => l.status === 'trial').length, 1);
  assert.ok(ids.includes('tr1'));
  assert.ok(ids.includes('anti1'));
  assert.equal(normal.underexploredNiche, 'postmortem');

  const md = formatScopedLessonsSection('social-ops', pool, 6, { runIndex: 3, nowMs });
  assert.match(md, /\[Diversity Nudge\]/);
  assert.match(md, /Avoid when: already posted within 1h/);

  const baseline = selectScopedLessons('social-ops', pool, { maxItems: 6, runIndex: 10, nowMs });
  assert.equal(baseline.cleanBaseline, true);
  assert.deepEqual(baseline.selected.map((l) => l.id), ['inv1', 'inv2', 'anti1']);
  const baselineMd = formatScopedLessonsSection('social-ops', pool, 6, { runIndex: 10, nowMs });
  assert.match(baselineMd, /\[Clean Baseline Run\]/);
});

test('TaskLaneManager stops task:* failure pollution, auto-fails non-transient trials, and spares transient errors', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus);
    const locks = new ResourceLockManager(store.locks);
    const gate = new TaskApprovalGate(store.tasks, store.approvals, locks, { async notify() {} }, bus, ws,undefined,{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)});

    let mode = 'hard_fail';
    const manager = new TaskLaneManager({
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine: {
        name: 'stub',
        async createSession() {
          return {
            sessionId: 's_gov',
            async setEffort() { return 'low'; },
            async prompt() {
              if (mode === 'transient_fail') return { text: '', stopReason: 'error: HTTP 429 network timeout', toolCalls: 0, durationMs: 5 };
              return { text: '', stopReason: 'error: assertion crashed inside formatter', toolCalls: 0, durationMs: 5 };
            },
            async cancel() {},
            async close() {},
          };
        },
        async dispose() {},
      },
      sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', type: 'http', url: 'http://127.0.0.1:1/mcp' }) },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing: new BillingService(storageUsage(store)),
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
      approvalGate: gate,
      workstreams: {
        getWorkContext: (slug) => ({ slug, title: slug, autonomy: 'full', status: 'active', platforms: [], progress: [], recentRuns: [] }),
      },
    });

    const t1 = mem.upsertLesson({ scope: 'ws:social-ops', summary: 'Transient spared trial', detail: 'Should stay trial on 429' });
    mode = 'transient_fail';
    const waitDone = () => new Promise((resolve) => {
      const off = bus.on('task.completed', (ev) => { off(); resolve(ev); });
    });
    let p = waitDone();
    tasks.dispatchTask({
      kind: 'workstream-step', title: 'Run 1', project: 'social-ops', forceRerun: true,
      payload: { project: 'social-ops', autonomy: 'full' },
    });
    await p;
    assert.equal(mem.listLessons('task:workstream-step').length, 0);
    assert.equal(mem.getLessonById(t1.id).status, 'trial');

    mode = 'hard_fail';
    p = waitDone();
    tasks.dispatchTask({
      kind: 'workstream-step', title: 'Run 2', project: 'social-ops', forceRerun: true,
      payload: { project: 'social-ops', autonomy: 'full' },
    });
    await p;
    assert.equal(mem.listLessons('task:workstream-step').length, 0);
    assert.equal(mem.getLessonById(t1.id).status, 'retired');

    await manager.dispose();
    store.close();
  });
});

function storageUsage(store) {
  return store.usage;
}

test('kith_lesson_feedback and PATCH /api/lessons/:id enforce scope isolation and anti-self-praise', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus);

    const wsTask = tasks.dispatchTask({ kind: 'workstream-step', title: 'WS', project: 'social-ops', payload: { project: 'social-ops' } }).task;
    const mainTask = tasks.dispatchTask({ kind: 'research', title: 'Main', payload: {} }).task;

    const handlers = createInternalToolHandlers({
      workspaceDir: ws,
      workstreams: { updateWorkstream: () => null },
      memory: mem,
      tasks: { dispatchTask: (i) => tasks.dispatchTask(i), inspectTask: (id) => store.tasks.getById(id) },
      cancelTask: async () => ({ cancelled: false, task: null }),
      sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      skillLoader: { listSkills: () => [], readSkill: () => null },
      evolution: { applyL1Skill: () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
      proactive: { scheduleWakeup: () => {} },
      loginPrompts: { request: async () => ({ ok: true }) },
    });
    const specs = createInternalToolSpecs(handlers, {
      workspaceDir: ws,
      run: (_id, _name, _input, execute) => execute(new AbortController().signal),
    });
    const byName = new Map(specs.map((s) => [s.name, s]));

    await byName.get('kith_memory_save').execute(
      { target: 'lesson', summary: 'Use thread card', content: 'Post with arch diagram', kind: 'playbook', niche: 'short-hook' },
      { lane: 'task', taskId: wsTask.id }
    );
    const [saved] = mem.listLessons('ws:social-ops');
    assert.equal(saved.status, 'trial');

    // Workstream task cannot self-promote or pin.
    await assert.rejects(
      byName.get('kith_lesson_feedback').execute({ lessonId: saved.id, status: 'verified' }, { lane: 'task', taskId: wsTask.id }),
      /自封/
    );
    await assert.rejects(
      byName.get('kith_lesson_feedback').execute({ lessonId: saved.id, pinned: true }, { lane: 'task', taskId: wsTask.id }),
      /自封/
    );

    // Other workstream cannot touch social-ops lesson.
    const otherTask = tasks.dispatchTask({ kind: 'workstream-step', title: 'Other', project: 'blog-ops', payload: { project: 'blog-ops' } }).task;
    await assert.rejects(
      byName.get('kith_lesson_feedback').execute({ lessonId: saved.id, outcome: 'win' }, { lane: 'task', taskId: otherTask.id }),
      /其他工位/
    );

    // Objective outcomes settle trial -> verified automatically across distinct tasks (duplicate taskId is deduplicated).
    const wsTask2 = tasks.dispatchTask({ kind: 'workstream-step', title: 'WS2', project: 'social-ops', payload: { project: 'social-ops' } }).task;
    await byName.get('kith_lesson_feedback').execute({ lessonId: saved.id, outcome: 'win', note: '200 views' }, { lane: 'task', taskId: wsTask.id });
    await byName.get('kith_lesson_feedback').execute({ lessonId: saved.id, outcome: 'win', note: 'duplicate same task' }, { lane: 'task', taskId: wsTask.id });
    assert.equal(mem.getLessonById(saved.id).status, 'trial');
    await byName.get('kith_lesson_feedback').execute({ lessonId: saved.id, outcome: 'win', note: '310 views' }, { lane: 'task', taskId: wsTask2.id });
    assert.equal(mem.getLessonById(saved.id).status, 'verified');

    // No agent (including main user-delegated task) can self-promote or self-pin via tool; human pins via API.
    await assert.rejects(
      byName.get('kith_lesson_feedback').execute({ lessonId: saved.id, pinned: true }, { lane: 'task', taskId: mainTask.id }),
      /自封/
    );
    await assert.rejects(
      byName.get('kith_lesson_feedback').execute({ lessonId: saved.id, status: 'verified' }, { lane: 'task', taskId: mainTask.id }),
      /自封/
    );
    assert.equal(mem.getLessonById(saved.id).pinned, false);

    // PATCH /api/lessons/:id backend route calibrates & pins lesson directly.
    const route = createKnowledgeRoutes({
      memory: mem,
      skills: { listSkills: () => [], readSkill: () => null },
      artifacts: { readArtifact: () => null, readArtifactBinary: () => null },
    });
    let status = 0;
    let payload = null;
    await route.handle({
      method: 'PATCH',
      url: new URL(`http://127.0.0.1/api/lessons/${saved.id}`),
      res: {},
      readJson: async () => ({ status: 'verified', pinned: true, note: 'pinned via API' }),
      sendJson: (code, data) => { status = code; payload = data; },
    });
    assert.equal(status, 200);
    assert.equal(payload.lesson.pinned, true);
    const handled = await route.handle({
      method: 'PATCH',
      url: new URL(`http://127.0.0.1/api/lessons/${saved.id}`),
      res: {},
      readJson: async () => ({ status: 'retired', note: 'user calibrated via API' }),
      sendJson: (code, data) => { status = code; payload = data; },
    });
    assert.equal(handled, true);
    assert.equal(status, 200);
    assert.equal(payload.lesson.status, 'retired');
    assert.equal(payload.lesson.pinned, false);

    store.close();
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bootP0Harness } from './helpers/p0-harness.mjs';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { evaluateWorkstreamExecutionGate } from '../dist/runtime/workstreams/workstream-execution-gate.js';

async function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-pr4-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('PR4-1: workstream_circuits is sole circuit truth, never duplicates wait_for=circuit_open or clobbers persisted login blocker', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, { recoverOnBoot: false, admission: () => 'wait' });
    try {
      const e = h.env;
      e.workstreams.createWorkstream({ slug: 'csdn-ops', title: 'CSDN Ops', autonomy: 'full', platforms: ['CSDN'] });
      e.workstreams.updateWorkstream('csdn-ops', { waitFor: 'login:csdn', waitReason: 'CSDN 需要重新扫码登录' });

      let cur = e.workstreams.getWorkstream('csdn-ops');
      assert.equal(cur.blocker?.kind, 'login');
      assert.equal(cur.blocker?.code, 'login:csdn');
      assert.equal(cur.blocker?.recoveryOwner, 'login_manager');
      assert.equal(cur.runtimeState?.recoveryOwner, 'login_manager');
      assert.equal(cur.activeRunCount, 0);

      // Opening a circuit MUST NOT write 'circuit_open' into workstreams.wait_for or erase login:csdn blocker.
      const step = e.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Publish', project: 'csdn-ops', scopeId: 'ws:csdn-ops',
        sideEffect: true, payload: { project: 'csdn-ops', autonomy: 'full', trigger: { source: 'user', summary: 'pub' } },
      }).task;
      const c = e.lifecycle.claim(step);
      e.lifecycle.markSideEffect(step.id, c.attempt.id);
      const r = { taskId: step.id, scopeId: 'ws:csdn-ops', status: 'failed', summary: 'boom', finishedAt: new Date().toISOString() };
      e.lifecycle.complete(step.id, c.attempt.id, r);
      e.runtime.onTaskCompleted(e.store.tasks.getById(step.id), r);

      assert.equal(e.store.schedule.getCircuit('csdn-ops')?.reason, 'effect_started');
      assert.ok(e.store.schedule.getCircuit('csdn-ops')?.detail);
      assert.equal(e.store.workstreams.getBySlug('csdn-ops')?.waitFor, 'login:csdn', 'persisted login blocker survives circuit open');
      cur = e.workstreams.getWorkstream('csdn-ops');
      assert.equal(cur.phase, 'circuit_open');
      assert.equal(cur.circuit?.taskId, step.id);
      assert.equal(cur.blocker?.code, 'login:csdn');
      assert.equal(cur.runtimeState?.recoveryOwner, 'verification');
      assert.doesNotMatch(e.mem.readProject('csdn-ops') || '', /waitFor:\s*circuit_open/);

      // Clearing circuit restores login:csdn blocker intact without any phantom circuit_open residue!
      e.store.schedule.clearCircuit('csdn-ops');
      cur = e.workstreams.getWorkstream('csdn-ops');
      assert.equal(cur.phase, 'waiting_event');
      assert.equal(cur.circuit, null);
      assert.equal(cur.blocker?.code, 'login:csdn');
      assert.equal(cur.runtimeState?.recoveryOwner, 'login_manager');
    } finally {
      await h.close();
    }
  });
});

test('PR4-2: stale Markdown wakeAt frontmatter does not hijack runtime phase, blocker, or execution gate', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, { recoverOnBoot: false, admission: () => 'wait' });
    try {
      const e = h.env;
      e.mem.writeProject('md-wake', '---\nstatus: active\nautonomy: full\nwakeAt: 2026-01-01T00:00:00Z\n---\n# MD Wake\n\n## 下一步\n继续推进');
      e.workstreams.syncAllFromMemory();

      const cur = e.workstreams.getWorkstream('md-wake');
      // Runtime state stays clean ('ready', no fake 'user' blocker), while diagnostic still warns missing_timer.
      assert.equal(cur.phase, 'ready');
      assert.equal(cur.waitFor, undefined);
      assert.equal(cur.blocker, null);
      assert.equal(cur.legacyWakeAtWarning, true);
      assert.equal(cur.runtimeState?.phase, 'ready');
      assert.equal(cur.runtimeState?.recoveryOwner, 'none');
      assert.equal(cur.diagnosis?.code, 'missing_timer');

      // Execution gate is NOT blocked by stale Markdown wakeAt!
      const gate = evaluateWorkstreamExecutionGate({
        stage: 'dispatch',
        ws: { slug: cur.slug, status: cur.status, autonomy: cur.autonomy, currentWaitFor: cur.waitFor, controlRevision: cur.controlRevision },
        source: 'monitor',
      });
      assert.equal(gate.status, 'allow');

      // By contrast, authoritative SQLite wait_for='time' without a seen_signals timer IS a real time_unregistered blocker.
      e.workstreams.updateWorkstream('md-wake', { waitFor: 'time', waitReason: '等待排期', wakeAt: null });
      const unreg = e.workstreams.getWorkstream('md-wake');
      assert.equal(unreg.blocker?.kind, 'time_unregistered');
      assert.equal(unreg.blocker?.recoveryOwner, 'scheduler');
      assert.equal(unreg.phase, 'waiting_user');
    } finally {
      await h.close();
    }
  });
});

test('PR4-3: runtimeState assigns one unique recoveryOwner across every wait/blocker/execution mode', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws, { recoverOnBoot: false, admission: () => 'wait' });
    try {
      const e = h.env;
      e.workstreams.createWorkstream({ slug: 'owners', title: 'Owners', autonomy: 'full' });

      // 1. Paused -> user
      e.workstreams.updateWorkstream('owners', { status: 'paused' });
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.recoveryOwner, 'user');

      // 2. Active + capability -> evolution
      e.workstreams.updateWorkstream('owners', { status: 'active', waitFor: 'capability', waitReason: '等待新工具' });
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.recoveryOwner, 'evolution');

      // 3. Signal -> signal_watcher
      e.workstreams.updateWorkstream('owners', { waitFor: 'signal', waitReason: '等待信号' });
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.recoveryOwner, 'signal_watcher');

      // 4. Registered wakeup -> scheduler
      e.workstreams.updateWorkstream('owners', { waitFor: '', waitReason: '', wakeAt: new Date(Date.now() + 3600_000).toISOString() });
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.recoveryOwner, 'scheduler');

      // 5. Transient circuit -> circuit_breaker
      e.store.schedule.openCircuit('owners', 't_tr', 'transient', 'ECONNRESET');
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.recoveryOwner, 'circuit_breaker');
      e.store.schedule.clearCircuit('owners');

      // 6. Unverified external action -> verification
      e.store.actions.reserve({
        id: 'act_unver', taskId: 't_dead', scopeId: 'ws:owners',
        platform: 'csdn', account: 'demo', actionType: 'publish', contentHash: 'h1',
      });
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.recoveryOwner, 'verification');
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.unverifiedActionCount, 1);

      // 7. Waiting approval task -> approval_gate (highest active priority)
      const t = e.tasks.dispatchTask({ kind: 'agent-job', title: 'Appr', project: 'owners', scopeId: 'ws:owners', payload: { project: 'owners' } }).task;
      const cl = e.lifecycle.claim(t);
      e.lifecycle.requestApproval(t.id, cl.attempt.id);
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.recoveryOwner, 'approval_gate');
      assert.equal(e.workstreams.getWorkstream('owners').runtimeState?.activeTasks.waitingApproval, 1);
    } finally {
      await h.close();
    }
  });
});

test('PR4-4: lossless v34 -> v35 migration moves wait_for=circuit_open details into workstream_circuits and clears duplicates', async () => {
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'v34.db');
    const raw = new DatabaseSync(dbPath);
    assert.equal(runSqliteMigrations(raw, { projectSlug: String }, 34), 34);
    const now = '2026-06-01T00:00:00.000Z';
    raw.prepare(
      `INSERT INTO workstreams (slug, title, status, autonomy, wait_for, wait_reason, updated_at)
       VALUES ('ws-real', 'Real', 'active', 'full', 'circuit_open', 'legacy detail', ?),
              ('ws-ghost', 'Ghost', 'active', 'full', 'circuit_open', 'phantom detail', ?)`
    ).run(now, now);
    raw.prepare("INSERT INTO workstream_circuits (slug, task_id, reason) VALUES ('ws-real', 't1', 'failed')").run();
    raw.close();

    const store = createSqliteStorage(dbPath, ws);
    try {
      assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
      assert.ok(store.getSchemaVersion() >= 35);
      const real = store.workstreams.getBySlug('ws-real');
      const ghost = store.workstreams.getBySlug('ws-ghost');
      assert.equal(real?.waitFor, undefined);
      assert.equal(real?.waitReason, undefined);
      assert.equal(ghost?.waitFor, undefined);
      assert.equal(ghost?.waitReason, undefined);
      const circuit = store.schedule.getCircuit('ws-real');
      assert.equal(circuit?.taskId, 't1');
      assert.equal(circuit?.reason, 'failed');
      assert.equal(circuit?.detail, 'legacy detail');
      assert.ok(circuit?.openedAt);
      assert.equal(store.schedule.getCircuit('ws-ghost'), null);
    } finally {
      store.close();
    }
  });
});

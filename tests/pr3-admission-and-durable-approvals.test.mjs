import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bootP0Harness } from './helpers/p0-harness.mjs';
import { until } from './wait-for.mjs';
import { modelAdmission } from '../dist/runtime/model-routing.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';

async function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-pr3-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const API_CONN = { id: 'api-one', name: 'API One', kind: 'api', models: ['gpt-test'], maxTasks: 1, version: 1 };
const API_PIN = { connectionId: API_CONN.id, version: 1, name: API_CONN.name, model: 'gpt-test', source: 'default' };
const ALLOW_OPTS = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
];
const PUSH_REQ = (taskId) => ({
  sessionId: taskId,
  toolName: 'git_push',
  kind: 'execute',
  title: 'Push commit',
  rawInput: { remote: 'origin', branch: 'pr3-fixture' },
  options: ALLOW_OPTS,
});

test('PR3-1: heavy=1 & API maxTasks=1 release capacity on waiting_approval and enforce Unified Re-Admission without concurrency breach', async () => {
  for (const sameLock of [false, true]) {
    await withTempWs(async (ws) => {
      let runningNow = 0;
      let peakRunning = 0;
      const events = [];
      const bStarted = Promise.withResolvers();
      const releaseB = Promise.withResolvers();

      const h = bootP0Harness(ws, {
        pinModel: () => API_PIN,
        admission: (task, active) => modelAdmission({ connections: [API_CONN] }, task, active),
        engine: {
          name: 'api:fake',
          async createSession(opts) {
            return {
              sessionId: opts.taskId,
              async cancel() {},
              async close() {},
              async prompt(text) {
                runningNow++;
                peakRunning = Math.max(peakRunning, runningNow);
                try {
                  if (text.includes('TASK_A')) {
                    events.push('A:start');
                    // Pausing releases execution capacity; decrement simulated active execution while awaiting permission.
                    runningNow--;
                    let dec;
                    try {
                      dec = await opts.onPermission(PUSH_REQ(opts.taskId));
                    } finally {
                      runningNow++;
                      peakRunning = Math.max(peakRunning, runningNow);
                    }
                    assert.equal(dec.optionId, 'allow');
                    events.push('A:resumed');
                    return { text: 'A done', stopReason: 'end_turn', toolCalls: 1, durationMs: 1 };
                  }
                  events.push('B:start');
                  bStarted.resolve();
                  await releaseB.promise;
                  events.push('B:end');
                  return { text: 'B done', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
                } finally {
                  runningNow--;
                }
              },
            };
          },
        },
      });
      try {
        const e = h.env;
        const d = e.store.workers.get('default');
        e.store.workers.update('default', d.revision, { maxConcurrency: 2 });

        const a = e.tasks.dispatchTask({
          kind: 'agent-job', title: 'TASK_A', queueProfile: 'heavy',
          resourceKeys: [sameLock ? 'shared-lock' : 'lock-a'], sideEffect: true, payload: {},
        }).task;
        await until(() => e.store.approvals.listPending().length === 1);
        assert.equal(e.store.tasks.getById(a.id).status, 'waiting_approval');
        assert.equal(e.taskLane.executingRunCount(), 0);
        assert.equal(e.taskLane.pausedSessionCount(), 1);
        assert.equal(e.store.locks.listActive().length, 0);

        const b = e.tasks.dispatchTask({
          kind: 'agent-job', title: 'TASK_B', queueProfile: 'heavy',
          resourceKeys: [sameLock ? 'shared-lock' : 'lock-b'], sideEffect: false, payload: {},
        }).task;
        await bStarted.promise;
        assert.equal(e.store.tasks.getById(b.id).status, 'running');
        assert.equal(e.taskLane.executingRunCount(), 1);

        // Approve A WHILE B is running -> A MUST WAIT in unified re-admission (never breach heavy=1 or maxTasks=1).
        const apprId = e.store.approvals.listPending()[0].id;
        await e.taskLane.resolveApproval(apprId, 'approved');
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(e.store.tasks.getById(a.id).status, 'waiting_approval');
        assert.equal(e.taskLane.executingRunCount(), 1);
        assert.equal(events.includes('A:resumed'), false);

        // Release B -> A is admitted through unified admission and completes.
        releaseB.resolve();
        await until(() => e.store.tasks.getById(a.id).status === 'done' && e.taskLane.activeRunCount() === 0);
        assert.equal(e.store.tasks.getById(b.id).status, 'done');
        assert.equal(peakRunning, 1, `sameLock=${sameLock}: heavy=1/maxTasks=1 must never exceed 1 concurrent execution`);
        assert.deepEqual(events, ['A:start', 'B:start', 'B:end', 'A:resumed']);
        const consumed = e.store.approvals.getById(apprId);
        assert.equal(consumed.status, 'approved');
        assert.ok(consumed.consumedAt, 'approved record must record consumedAt');
        assert.equal(consumed.consumedAttemptId, e.lifecycle.listAttempts(a.id)[0].id);
      } finally {
        releaseB.resolve();
        await h.close();
      }
    });
  }
});

test('PR3-2: maxPausedSessions independently caps hot-paused approval sessions', async () => {
  await withTempWs(async (ws) => {
    const started = [];
    const h = bootP0Harness(ws, {
      pinModel: () => API_PIN,
      maxPausedSessions: 1,
      engine: {
        name: 'api:fake',
        async createSession(opts) {
          return {
            sessionId: opts.taskId,
            async cancel() {},
            async close() {},
            async prompt(text) {
              started.push(text.includes('TASK_A') ? 'A' : 'B');
              if (text.includes('TASK_A')) await opts.onPermission(PUSH_REQ(opts.taskId));
              return { text: 'ok', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
            },
          };
        },
      },
    });
    try {
      const e = h.env;
      const a = e.tasks.dispatchTask({ kind: 'agent-job', title: 'TASK_A', queueProfile: 'fast', sideEffect: true, payload: {} }).task;
      await until(() => e.store.approvals.listPending().length === 1);
      assert.equal(e.taskLane.pausedSessionCount(), 1);

      const b = e.tasks.dispatchTask({ kind: 'agent-job', title: 'TASK_B', queueProfile: 'fast', sideEffect: false, payload: {} }).task;
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(e.store.tasks.getById(b.id).status, 'queued');
      assert.deepEqual(started, ['A']);

      await e.taskLane.resolveApproval(e.store.approvals.listPending()[0].id, 'approved');
      await until(() => e.store.tasks.getById(a.id).status === 'done' && e.store.tasks.getById(b.id).status === 'done');
      assert.deepEqual(started, ['A', 'B']);
    } finally {
      await h.close();
    }
  });
});

test('PR3-3: approved decision made while waiting for re-admission survives restart, auto-requeues, and is consumed strictly once', async () => {
  await withTempWs(async (ws) => {
    const bStarted = Promise.withResolvers();
    const holdB = Promise.withResolvers();
    let aRuns = 0;
    let secondCallPrompted = false;

    const makeEngine = (afterRestart) => ({
      name: 'api:fake',
      async createSession(opts) {
        return {
          sessionId: opts.taskId,
          async cancel() {},
          async close() {},
          async prompt(text) {
            if (text.includes('TASK_A')) {
              aRuns++;
              const first = await opts.onPermission(PUSH_REQ(opts.taskId));
              assert.equal(first.optionId, 'allow');
              if (afterRestart) {
                // Attempt #2 calls the exact same tool a SECOND time -> MUST NOT reuse consumed approval!
                const second = await opts.onPermission(PUSH_REQ(opts.taskId));
                secondCallPrompted = true;
                assert.equal(second.optionId, 'deny');
              }
              return { text: 'A finished', stopReason: 'end_turn', toolCalls: 1, durationMs: 1 };
            }
            if (!afterRestart) {
              bStarted.resolve();
              await holdB.promise;
            }
            return { text: 'B finished', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
          },
        };
      },
    });

    let afterRestart = false;
    const h = bootP0Harness(ws, {
      pinModel: () => API_PIN,
      admission: (task, active) => modelAdmission({ connections: [API_CONN] }, task, active),
      engine: {
        name: 'api:fake',
        createSession: (opts) => makeEngine(afterRestart).createSession(opts),
      },
    });
    try {
      let e = h.env;
      const d = e.store.workers.get('default');
      e.store.workers.update('default', d.revision, { maxConcurrency: 2 });

      const a = e.tasks.dispatchTask({
        kind: 'agent-job', title: 'TASK_A', queueProfile: 'heavy', resourceKeys: ['shared-res'], sideEffect: true, payload: {},
      }).task;
      await until(() => e.store.approvals.listPending().length === 1);
      const apprId = e.store.approvals.listPending()[0].id;

      // B acquires shared resource and blocks heavy=1.
      const b = e.tasks.dispatchTask({
        kind: 'agent-job', title: 'TASK_B', queueProfile: 'heavy', resourceKeys: ['shared-res'], sideEffect: false, payload: {},
      }).task;
      await bStarted.promise;

      // User approves A while B is running -> A waits in resuming_approval with unconsumed approval & effect_started=0.
      await e.taskLane.resolveApproval(apprId, 'approved');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(e.store.tasks.getById(a.id).status, 'waiting_approval');
      assert.equal(e.store.tasks.getById(a.id).effectStarted, false);
      assert.equal(e.store.approvals.getById(apprId).status, 'approved');
      assert.equal(e.store.approvals.getById(apprId).consumedAt, undefined);

      // Restart BEFORE A reacquires the lock!
      afterRestart = true;
      const reopening = h.reopen();
      holdB.resolve();
      await reopening;
      e = h.env;

      // A must NOT be approval_interrupted! Attempt #2 consumes apprId ONCE, then prompts a brand-new approval for the 2nd call.
      await until(() => e.store.approvals.listPending().length === 1);
      const secondAppr = e.store.approvals.listPending()[0];
      assert.notEqual(secondAppr.id, apprId, 'second identical call must require fresh approval');
      const firstAppr = e.store.approvals.getById(apprId);
      assert.ok(firstAppr.consumedAt, 'original approval must be marked consumed');
      const attempts = e.lifecycle.listAttempts(a.id);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].status, 'interrupted');
      assert.equal(firstAppr.consumedAttemptId, attempts[1].id);

      await e.taskLane.resolveApproval(secondAppr.id, 'denied');
      await until(() => Boolean(e.store.tasks.getById(a.id).receipt) && e.store.tasks.getById(b.id).status === 'done');
      assert.equal(e.store.tasks.getById(a.id).status, 'failed');
      assert.match(e.store.tasks.getById(a.id).receipt.summary, /拒绝/);
      assert.equal(secondCallPrompted, true);
      assert.equal(aRuns, 2);
    } finally {
      holdB.resolve();
      await h.close();
    }
  });
});

test('PR3-4: denied decision made while waiting for re-admission cancels cleanly on restart instead of approval_interrupted', async () => {
  await withTempWs(async (ws) => {
    const bStarted = Promise.withResolvers();
    const holdB = Promise.withResolvers();
    let restarted = false;

    const h = bootP0Harness(ws, {
      pinModel: () => API_PIN,
      admission: (task, active) => modelAdmission({ connections: [API_CONN] }, task, active),
      engine: {
        name: 'api:fake',
        async createSession(opts) {
          return {
            sessionId: opts.taskId,
            async cancel() {},
            async close() {},
            async prompt(text) {
              if (text.includes('TASK_A')) {
                await opts.onPermission(PUSH_REQ(opts.taskId));
                return { text: 'A done', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
              }
              if (!restarted) { bStarted.resolve(); await holdB.promise; }
              return { text: 'B done', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
            },
          };
        },
      },
    });
    try {
      let e = h.env;
      const d = e.store.workers.get('default');
      e.store.workers.update('default', d.revision, { maxConcurrency: 2 });

      const a = e.tasks.dispatchTask({
        kind: 'agent-job', title: 'TASK_A', queueProfile: 'heavy', resourceKeys: ['shared-deny'], sideEffect: true, payload: {},
      }).task;
      await until(() => e.store.approvals.listPending().length === 1);
      const apprId = e.store.approvals.listPending()[0].id;

      e.tasks.dispatchTask({
        kind: 'agent-job', title: 'TASK_B', queueProfile: 'heavy', resourceKeys: ['shared-deny'], sideEffect: false, payload: {},
      });
      await bStarted.promise;

      await e.taskLane.resolveApproval(apprId, 'denied', 'No push');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(e.store.tasks.getById(a.id).status, 'waiting_approval');

      restarted = true;
      const reopening = h.reopen();
      holdB.resolve();
      await reopening;
      e = h.env;

      const settledA = e.store.tasks.getById(a.id);
      assert.equal(settledA.status, 'cancelled');
      assert.equal(settledA.humanCheckReason, undefined);
      assert.equal(settledA.receipt?.status, 'cancelled');
      assert.ok(e.store.approvals.getById(apprId).consumedAt);
    } finally {
      holdB.resolve();
      await h.close();
    }
  });
});

test('PR3-5: pending approval survives restart with full explanation, frees worker slot, and resumes/cancels when resolved post-restart', async () => {
  for (const decision of ['approved', 'denied']) {
    await withTempWs(async (ws) => {
      let runs = 0;
      const h = bootP0Harness(ws, {
        pinModel: () => API_PIN,
        engine: {
          name: 'api:fake',
          async createSession(opts) {
            return {
              sessionId: opts.taskId,
              async cancel() {},
              async close() {},
              async prompt() {
                runs++;
                const ans = await opts.onPermission(PUSH_REQ(opts.taskId));
                assert.equal(ans.optionId, 'allow');
                return { text: 'pushed', stopReason: 'end_turn', toolCalls: 1, durationMs: 1 };
              },
            };
          },
        },
      });
      try {
        let e = h.env;
        const a = e.tasks.dispatchTask({ kind: 'agent-job', title: 'Cold Approval Task', queueProfile: 'workspace', sideEffect: true, payload: {} }).task;
        await until(() => e.store.approvals.listPending().length === 1);
        const apprId = e.store.approvals.listPending()[0].id;

        // Restart BEFORE user clicks Approve or Deny!
        await h.reopen();
        e = h.env;

        // Pending approval survives with hydrated explanation; dead attempt closed & worker slot freed.
        assert.equal(e.store.tasks.getById(a.id).status, 'waiting_approval');
        assert.equal(e.store.tasks.getById(a.id).activeAttemptId, undefined);
        assert.deepEqual(e.store.workers.openRuns('default'), []);
        const pendingAfter = e.gate.listPending();
        assert.equal(pendingAfter.length, 1);
        assert.equal(pendingAfter[0].id, apprId);
        assert.ok(pendingAfter[0].explanation?.label, 'explanation must survive restart');

        await e.gate.resolve(apprId, decision);
        if (decision === 'approved') {
          await until(() => e.store.tasks.getById(a.id).status === 'done' && e.taskLane.activeRunCount() === 0);
          assert.equal(runs, 2);
          assert.ok(e.store.approvals.getById(apprId).consumedAt);
        } else {
          assert.equal(e.store.tasks.getById(a.id).status, 'cancelled');
          assert.equal(e.store.tasks.getById(a.id).receipt?.status, 'cancelled');
          assert.equal(runs, 1);
        }
      } finally {
        await h.close();
      }
    });
  }
});

test('PR3-6: fail-closed startup guards block auto-requeue when effectStarted, external_actions, consumedAt, or paused workstream exist', async () => {
  const cases = ['effect_started', 'external_action', 'already_consumed', 'workstream_paused'];
  for (const mode of cases) {
    await withTempWs(async (ws) => {
      const h = bootP0Harness(ws, {
        pinModel: () => API_PIN,
        recoverOnBoot: false,
        engine: {
          name: 'api:fake',
          async createSession(opts) {
            return {
              sessionId: opts.taskId,
              async cancel() {},
              async close() {},
              async prompt() {
                await opts.onPermission(PUSH_REQ(opts.taskId));
                return { text: 'ok', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
              },
            };
          },
        },
      });
      try {
        let e = h.env;
        e.workstreams.createWorkstream({ slug: 'guard-ws', title: 'Guard WS', autonomy: 'full' });
        const task = e.tasks.dispatchTask({
          kind: 'agent-job', title: `Guard ${mode}`, project: 'guard-ws', scopeId: 'ws:guard-ws',
          queueProfile: 'workspace', sideEffect: true, payload: { project: 'guard-ws' },
        }, undefined, { origin: 'user_chat' }).task;
        await until(() => e.store.approvals.listPending().length === 1);
        const apprId = e.store.approvals.listPending()[0].id;
        const attId = e.store.tasks.getById(task.id).activeAttemptId;

        // Pause lane via shutdown first so approval doesn't execute live before we inject the hazard.
        await e.taskLane.dispose();
        // Approve directly in DB (simulating decision recorded before crash) and inject the specific hazard.
        e.store.approvals.resolve(apprId, 'approved');
        if (mode === 'effect_started') {
          e.lifecycle.markSideEffect(task.id, attId);
        } else if (mode === 'external_action') {
          e.store.actions.reserve({
            id: `act_${mode}`, taskId: task.id, attemptId: attId, scopeId: 'ws:guard-ws',
            platform: 'csdn', account: 'demo', actionType: 'publish', contentHash: 'h1',
          });
        } else if (mode === 'already_consumed') {
          e.store.approvals.consumeApproved(apprId, task.id, attId);
        } else if (mode === 'workstream_paused') {
          e.workstreams.updateWorkstream('guard-ws', { status: 'paused' });
        }

        await h.reopen();
        e = h.env;
        const after = e.store.tasks.getById(task.id);
        assert.equal(after.status, 'needs_human_check', `mode=${mode} must fail closed to needs_human_check`);
        assert.equal(after.humanCheckReason, 'approval_interrupted');
      } finally {
        await h.close();
      }
    });
  }
});

test('PR3-7: lossless v33 -> v34 migration preserves historical approvals and enables durable indexes', async () => {
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'v33.db');
    const raw = new DatabaseSync(dbPath);
    assert.equal(runSqliteMigrations(raw, { projectSlug: String }, 33), 33);
    raw.prepare(
      `INSERT INTO approvals (id, task_id, tool_name, title, raw_input_json, status, created_at)
       VALUES ('appr_legacy', 't1', 'git_push', 'Legacy push', '{}', 'approved', '2026-06-01T00:00:00.000Z')`
    ).run();
    raw.close();

    const store = createSqliteStorage(dbPath, ws);
    try {
      assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
      assert.ok(store.getSchemaVersion() >= 34);
      const legacy = store.approvals.getById('appr_legacy');
      assert.equal(legacy?.id, 'appr_legacy');
      assert.equal(legacy?.status, 'approved');
      assert.equal(legacy?.consumedAt, undefined);
    } finally {
      store.close();
    }
  });
});

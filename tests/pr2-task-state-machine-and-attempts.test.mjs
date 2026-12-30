import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createWorkerRoutes } from '../dist/adapters/channels/web-routes-workers.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { buildModelProviderTools } from '../dist/adapters/engines/llm/model-provider-engine.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { TaskTransitionError } from '../dist/contracts/task-lifecycle.js';
import { workerTaskModelPin } from '../dist/contracts/worker-types.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import {
  decideTaskTransition,
  isTerminalTaskStatus,
  TERMINAL_TASK_STATUSES,
} from '../dist/domain/tasks/task-state-machine.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { until } from './wait-for.mjs';

const TEST_PIN = {
  connectionId: 'conn_synth',
  name: 'Synthetic Model',
  version: 1,
  source: 'default',
  model: 'synth-1',
};

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-pr2-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      } catch {}
    });
}

function makeTask(id, over = {}) {
  const now = '2026-06-01T00:00:00.000Z';
  return {
    id,
    scopeId: 'main',
    kind: 'agent-job',
    title: `Task ${id}`,
    queueProfile: 'workspace',
    status: 'queued',
    stateVersion: 1,
    attemptSeq: 0,
    idempotencyKey: `idem_${id}`,
    sideEffect: false,
    effectStarted: false,
    payloadJson: '{}',
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function makeReceipt(taskId, status = 'done', over = {}) {
  return {
    taskId,
    scopeId: 'main',
    status,
    summary: `Summary for ${taskId} (${status})`,
    finishedAt: '2026-06-01T00:05:00.000Z',
    ...over,
  };
}

function buildAllEightEvents(taskId, attemptId = 'run_attempt_x') {
  return [
    { type: 'CLAIM', attemptId, mode: 'normal' },
    { type: 'REQUEST_APPROVAL', attemptId },
    { type: 'RESUME_FROM_APPROVAL', attemptId },
    { type: 'PAUSE_FOR_REVIEW', reason: 'crash_interrupted', recovery: true },
    { type: 'REQUEUE_AFTER_CRASH', recovery: true },
    { type: 'COMPLETE', attemptId, receipt: makeReceipt(taskId, 'done') },
    { type: 'CANCEL', reason: 'cancel attempt' },
    { type: 'SETTLE_HUMAN_CHECK', reason: 'settle attempt', receipt: makeReceipt(taskId, 'cancelled') },
  ];
}

function assertTransitionError(fn, expectedCode, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof TaskTransitionError, `${label}: expected TaskTransitionError, got ${caught}`);
  assert.equal(caught.code, expectedCode, `${label}: expected code ${expectedCode}, got ${caught.code} (${caught.message})`);
}

function makeWorkerAssignment(worker, task, slot = 0) {
  return {
    workerId: worker.id,
    workerName: worker.name,
    workerRole: worker.role,
    workerRevision: worker.revision,
    slot,
    assignedAt: new Date().toISOString(),
    model: workerTaskModelPin(task),
  };
}

test('Invariant 1: zero bypass APIs on SqliteTaskStore and full 7x8 state-machine transition guard', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      // 1. Physical removal of legacy bypass methods on SqliteTaskStore
      assert.equal(store.tasks.updateStatus, undefined);
      assert.equal(store.tasks.claim, undefined);
      assert.equal(store.tasks.finish, undefined);
      assert.equal('updateStatus' in store.tasks, false);
      assert.equal('claim' in store.tasks, false);
      assert.equal('finish' in store.tasks, false);
      assert.equal(typeof store.tasks.runTransitionTx, 'function');
      assert.equal(typeof store.tasks.listAttempts, 'function');
      assert.equal(typeof store.tasks.getActiveAttempt, 'function');

      // 2. Pure state machine matrix across all 7 statuses x all 8 events
      assert.deepEqual([...TERMINAL_TASK_STATUSES].sort(), ['cancelled', 'done', 'failed']);
      for (const s of ['done', 'failed', 'cancelled']) assert.equal(isTerminalTaskStatus(s), true);
      for (const s of ['queued', 'running', 'waiting_approval', 'needs_human_check']) assert.equal(isTerminalTaskStatus(s), false);

      const now = '2026-06-01T00:01:00.000Z';
      const activeAtt = {
        id: 'run_1',
        taskId: 't_mat',
        scopeId: 'main',
        title: 'Task t_mat',
        attemptNo: 1,
        mode: 'normal',
        status: 'running',
        assignedAt: now,
      };

      const states = [
        { status: 'queued', task: makeTask('t_mat', { status: 'queued' }), attempt: null, allowed: new Set(['CLAIM', 'PAUSE_FOR_REVIEW', 'CANCEL']) },
        { status: 'running', task: makeTask('t_mat', { status: 'running', stateVersion: 2, activeAttemptId: 'run_1', attemptSeq: 1 }), attempt: activeAtt, allowed: new Set(['REQUEST_APPROVAL', 'PAUSE_FOR_REVIEW', 'REQUEUE_AFTER_CRASH', 'COMPLETE', 'CANCEL']) },
        { status: 'waiting_approval', task: makeTask('t_mat', { status: 'waiting_approval', stateVersion: 3, activeAttemptId: 'run_1', attemptSeq: 1 }), attempt: { ...activeAtt, status: 'waiting_approval' }, allowed: new Set(['RESUME_FROM_APPROVAL', 'PAUSE_FOR_REVIEW', 'CANCEL']) },
        { status: 'needs_human_check', task: makeTask('t_mat', { status: 'needs_human_check', stateVersion: 4, humanCheckReason: 'crash_interrupted' }), attempt: null, allowed: new Set(['CANCEL', 'SETTLE_HUMAN_CHECK']) },
        { status: 'done', task: makeTask('t_mat', { status: 'done', stateVersion: 5, receipt: makeReceipt('t_mat', 'done') }), attempt: null, allowed: new Set() },
        { status: 'failed', task: makeTask('t_mat', { status: 'failed', stateVersion: 5, receipt: makeReceipt('t_mat', 'failed') }), attempt: null, allowed: new Set() },
        { status: 'cancelled', task: makeTask('t_mat', { status: 'cancelled', stateVersion: 5 }), attempt: null, allowed: new Set() },
      ];

      for (const row of states) {
        const events = buildAllEightEvents('t_mat', 'run_1');
        for (const ev of events) {
          if (row.allowed.has(ev.type)) {
            const plan = decideTaskTransition(row.task, row.attempt, ev, now);
            assert.equal(plan.expectedStatus, row.status);
            assert.equal(plan.expectedVersion, row.task.stateVersion);
          } else {
            const expectedCode = isTerminalTaskStatus(row.status) ? 'TERMINAL_STATE' : 'INVALID_TRANSITION';
            assertTransitionError(
              () => decideTaskTransition(row.task, row.attempt, ev, now),
              expectedCode,
              `${row.status} + ${ev.type}`,
            );
          }
        }
      }

      // 3. Additional strict domain guards
      const runningSideEffect = makeTask('t_se', { status: 'running', sideEffect: true, activeAttemptId: 'run_1', stateVersion: 2 });
      assertTransitionError(
        () => decideTaskTransition(runningSideEffect, { ...activeAtt, taskId: 't_se' }, { type: 'REQUEUE_AFTER_CRASH', recovery: true }, now),
        'INVALID_TRANSITION',
        'REQUEUE_AFTER_CRASH rejects sideEffect=true',
      );
      const runningEffectStarted = makeTask('t_es', { status: 'running', effectStarted: true, activeAttemptId: 'run_1', stateVersion: 2 });
      assertTransitionError(
        () => decideTaskTransition(runningEffectStarted, { ...activeAtt, taskId: 't_es' }, { type: 'REQUEUE_AFTER_CRASH', recovery: true }, now),
        'INVALID_TRANSITION',
        'REQUEUE_AFTER_CRASH rejects effectStarted=true',
      );
      const runningWithReceipt = makeTask('t_rc', { status: 'running', activeAttemptId: 'run_1', stateVersion: 2, receipt: makeReceipt('t_rc', 'done') });
      assertTransitionError(
        () => decideTaskTransition(runningWithReceipt, { ...activeAtt, taskId: 't_rc' }, { type: 'COMPLETE', attemptId: 'run_1', receipt: makeReceipt('t_rc', 'done') }, now),
        'RECEIPT_EXISTS',
        'COMPLETE rejects when receipt already exists',
      );
      assertTransitionError(
        () => decideTaskTransition(makeTask('t_c', { status: 'running', activeAttemptId: 'run_1', stateVersion: 2 }), { ...activeAtt, taskId: 't_c' }, { type: 'CANCEL', fromStatuses: ['queued'] }, now),
        'INVALID_TRANSITION',
        'CANCEL honors fromStatuses guard',
      );
    } finally {
      store.close();
    }
  });
});

test('Invariant 2: terminal states (done, failed, cancelled) reject all 8 events with TERMINAL_STATE and zero DB mutation', async () => {
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const store = createSqliteStorage(dbPath, ws);
    const lifecycle = new TaskLifecycleService(store.tasks);
    try {
      // Construct done, failed, and cancelled tasks through legal lifecycle transitions
      const doneTask = makeTask('t_done');
      store.tasks.create(doneTask);
      const c1 = lifecycle.claim(doneTask);
      assert.equal(c1.claimed, true);
      lifecycle.complete(doneTask.id, c1.attempt.id, makeReceipt(doneTask.id, 'done', { summary: 'immutable done' }));

      const failedTask = makeTask('t_failed');
      store.tasks.create(failedTask);
      const c2 = lifecycle.claim(failedTask);
      assert.equal(c2.claimed, true);
      lifecycle.complete(failedTask.id, c2.attempt.id, makeReceipt(failedTask.id, 'failed', { summary: 'immutable fail' }));

      const cancelledTask = makeTask('t_cancelled');
      store.tasks.create(cancelledTask);
      lifecycle.cancel(cancelledTask.id, {
        reason: 'user stop',
        receipt: makeReceipt(cancelledTask.id, 'cancelled', { summary: 'immutable cancel' }),
      });

      for (const taskId of [doneTask.id, failedTask.id, cancelledTask.id]) {
        const before = store.tasks.getById(taskId);
        const attemptsBefore = lifecycle.listAttempts(taskId);
        assert.ok(before);
        const events = buildAllEightEvents(taskId, attemptsBefore[0]?.id ?? 'run_none');

        for (const ev of events) {
          assertTransitionError(
            () => store.tasks.runTransitionTx(taskId, (cur, att, now) => decideTaskTransition(cur, att, ev, now)),
            'TERMINAL_STATE',
            `DB terminal ${before.status} + ${ev.type}`,
          );
        }

        // Lifecycle service wrappers also throw TERMINAL_STATE (except cancel with ignoreTerminal: true)
        assertTransitionError(() => lifecycle.claim(before), 'TERMINAL_STATE', `${before.status} lifecycle.claim`);
        assertTransitionError(() => lifecycle.requestApproval(taskId, 'run_x'), 'TERMINAL_STATE', `${before.status} lifecycle.requestApproval`);
        assertTransitionError(() => lifecycle.resumeFromApproval(taskId, 'run_x'), 'TERMINAL_STATE', `${before.status} lifecycle.resumeFromApproval`);
        assertTransitionError(() => lifecycle.pauseForReview(taskId, 'crash_interrupted', { recovery: true }), 'TERMINAL_STATE', `${before.status} lifecycle.pauseForReview`);
        assertTransitionError(() => lifecycle.requeueAfterCrash(taskId), 'TERMINAL_STATE', `${before.status} lifecycle.requeueAfterCrash`);
        assertTransitionError(() => lifecycle.complete(taskId, 'run_x', makeReceipt(taskId, 'done')), 'TERMINAL_STATE', `${before.status} lifecycle.complete`);
        assertTransitionError(() => lifecycle.cancel(taskId, { reason: 'again' }), 'TERMINAL_STATE', `${before.status} lifecycle.cancel`);
        assertTransitionError(() => lifecycle.settleHumanCheck(taskId, 'settle'), 'TERMINAL_STATE', `${before.status} lifecycle.settleHumanCheck`);
        const ignored = lifecycle.cancel(taskId, { reason: 'ignored', ignoreTerminal: true });
        assert.equal(ignored.changed, false);

        // Zero mutation in DB
        const after = store.tasks.getById(taskId);
        assert.deepEqual(after, before, `terminal ${before.status} must remain byte-for-byte unchanged`);
        assert.deepEqual(lifecycle.listAttempts(taskId), attemptsBefore);
      }
    } finally {
      store.close();
    }
  });
});

test('Invariant 3: optimistic CAS version conflict, concurrent double claim, and full transaction rollback on WORKER_CLAIM_REJECTED', async () => {
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const store = createSqliteStorage(dbPath, ws);
    const lifecycle = new TaskLifecycleService(store.tasks);
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // 1. Stale expectedVersion rejected with VERSION_CONFLICT
      const tCas = makeTask('t_cas');
      store.tasks.create(tCas);
      assert.deepEqual(lifecycle.claim(tCas, { expectedVersion: 99 }), { claimed: false, code: 'VERSION_CONFLICT' });
      assert.equal(store.tasks.getById(tCas.id).stateVersion, 1);

      // 2. Concurrent double claim with same expectedVersion=1 -> exactly 1 succeeds
      const [r1, r2] = [
        lifecycle.claim(tCas, { expectedVersion: 1 }),
        lifecycle.claim(tCas, { expectedVersion: 1 }),
      ];
      assert.equal(r1.claimed, true);
      assert.equal(r2.claimed, false);
      assert.equal(r2.code, 'VERSION_CONFLICT');
      assert.equal(lifecycle.listAttempts(tCas.id).length, 1);

      // Stale expectedVersion on subsequent transitions throws VERSION_CONFLICT
      assertTransitionError(
        () => lifecycle.requestApproval(tCas.id, r1.attempt.id, 1),
        'VERSION_CONFLICT',
        'requestApproval stale version',
      );
      const waiting = lifecycle.requestApproval(tCas.id, r1.attempt.id, 2);
      assert.equal(waiting.task.stateVersion, 3);
      assertTransitionError(
        () => lifecycle.resumeFromApproval(tCas.id, r1.attempt.id, 2),
        'VERSION_CONFLICT',
        'resumeFromApproval stale version',
      );
      lifecycle.resumeFromApproval(tCas.id, r1.attempt.id, 3);
      assertTransitionError(
        () => lifecycle.complete(tCas.id, r1.attempt.id, makeReceipt(tCas.id, 'done'), undefined, 3),
        'VERSION_CONFLICT',
        'complete stale version',
      );
      lifecycle.complete(tCas.id, r1.attempt.id, makeReceipt(tCas.id, 'done'), undefined, 4);
      assert.equal(store.tasks.getById(tCas.id).stateVersion, 5);

      // 3. WORKER_CLAIM_REJECTED rolls back tasks, worker_runs, and memory_outbox atomically
      const worker = store.workers.create({
        name: 'Strict Worker',
        role: 'general',
        enabled: true,
        maxConcurrency: 1,
        mode: 'general',
        model: { connectionId: TEST_PIN.connectionId, model: TEST_PIN.model },
      });
      const tWorker = makeTask('t_worker_reject', {
        payloadJson: JSON.stringify({ _model: TEST_PIN }),
      });
      store.tasks.create(tWorker);
      const outboxCountBefore = Number(
        raw.prepare("SELECT COUNT(*) AS n FROM memory_outbox WHERE entity_id = ?").get(tWorker.id).n,
      );
      assert.equal(outboxCountBefore, 1); // created event only

      // Case 3a: model-pinned task without worker assignment -> WORKER_CLAIM_REJECTED
      const noAssign = lifecycle.claim(tWorker);
      assert.deepEqual(noAssign, { claimed: false, code: 'WORKER_CLAIM_REJECTED' });

      // Case 3b: assignment without holding resource_locks slot lease -> WORKER_CLAIM_REJECTED
      const noLock = lifecycle.claim(tWorker, { assignment: makeWorkerAssignment(worker, tWorker, 0) });
      assert.deepEqual(noLock, { claimed: false, code: 'WORKER_CLAIM_REJECTED' });

      // Case 3c: slot lock held, but stale workerRevision -> WORKER_CLAIM_REJECTED
      assert.equal(store.locks.acquireBatch(tWorker.id, [`worker:${worker.id}:0`], 60_000).acquired, true);
      const badRev = lifecycle.claim(tWorker, {
        assignment: { ...makeWorkerAssignment(worker, tWorker, 0), workerRevision: worker.revision + 5 },
      });
      assert.deepEqual(badRev, { claimed: false, code: 'WORKER_CLAIM_REJECTED' });

      // Verify zero dirty rows across tasks, worker_runs, memory_outbox
      const afterReject = store.tasks.getById(tWorker.id);
      assert.equal(afterReject.status, 'queued');
      assert.equal(afterReject.stateVersion, 1);
      assert.equal(afterReject.activeAttemptId, undefined);
      assert.equal(afterReject.attemptSeq, 0);
      assert.equal(afterReject.workerAssignment, undefined);
      assert.equal(lifecycle.listAttempts(tWorker.id).length, 0);
      assert.equal(
        Number(raw.prepare('SELECT COUNT(*) AS n FROM memory_outbox WHERE entity_id = ?').get(tWorker.id).n),
        outboxCountBefore,
      );
    } finally {
      raw.close();
      store.close();
    }
  });
});

test('Invariant 4: stale Attempt #1 is blocked across Lifecycle, ApprovalGate, KithMcpServer (HTTP 401), and direct ModelProviderEngine/spec.execute', async () => {
  await withTempWs(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const lifecycle = new TaskLifecycleService(store.tasks);
    const locks = new ResourceLockManager(store.locks);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, { locks, lifecycle }, lifecycle);
    const actionGuard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });
    const approvalGate = new TaskApprovalGate(
      store.tasks,
      store.approvals,
      locks,
      { async notify() {} },
      bus,
      ws,
      undefined,
      { checkMemoryConstraint: (i) => new MemoryConstraintGuard({ localConstraints: store.localConstraints }).checkAction(i) },
      lifecycle,
    );

    let sandboxCalls = 0;
    const stubSandbox = {
      name: 'stub-sbx',
      async exec() {
        sandboxCalls += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
    };
    const handlers = createInternalToolHandlers({
      workspaceDir: ws,
      workstreams: { createWorkstream: () => { throw new Error('unused'); }, updateWorkstream: () => null },
      memory: mem,
      tasks,
      cancelTask: async () => ({ cancelled: false, task: null }),
      sandbox: stubSandbox,
      skillLoader: { listSkills: () => [], readSkill: () => null },
      evolution: { applyL1Skill: () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
      proactive,
      loginPrompts: { request: async () => { throw new Error('unused'); } },
      actionGuard,
      authorizeToolCall: (id, name, input, attemptId) => approvalGate.authorizeToolCall(id, name, input, attemptId),
      getTaskSignal: (id, attemptId) => approvalGate.getTaskSignal(id, attemptId),
    });
    const specs = createInternalToolSpecs(handlers, {
      workspaceDir: ws,
      localTools: { listTools: () => [], formatSummary: () => '' },
      browser: { cdpUrl: 'http://127.0.0.1:0', ensureRunning: async () => false },
      notifier: { async notify() {} },
      run: (id, tool, input, fn, attemptId) => approvalGate.runTaskTool(id, tool, input, fn, attemptId),
    });
    const mcp = new KithMcpServer(specs);
    await mcp.start();

    try {
      // 1. Dispatch idempotent task & claim Attempt #1
      const { task } = tasks.dispatchTask({
        kind: 'research',
        title: 'Two-attempt fence check',
        sideEffect: false,
        payload: { query: 'test' },
      });
      const claim1 = lifecycle.claim(task);
      assert.equal(claim1.claimed, true);
      const att1 = claim1.attempt;
      assert.equal(att1.attemptNo, 1);
      assert.equal(claim1.task.activeAttemptId, att1.id);

      // Issue Attempt #1 MCP Bearer Token
      const mcpCfg1 = mcp.getMcpServerConfig('task', { taskId: task.id, attemptId: att1.id });
      const auth1 = mcpCfg1.headers[0].value;

      // 2. Simulate crash + startup safe requeue (Attempt #1 closes as 'interrupted', activeAttemptId cleared)
      const rec = tasks.reconcileOnStartup();
      assert.deepEqual(rec.recoveredIds, [task.id]);
      const afterCrash = store.tasks.getById(task.id);
      assert.equal(afterCrash.status, 'queued');
      assert.equal(afterCrash.activeAttemptId, undefined);
      assert.equal(lifecycle.getActiveAttempt(task.id), null);
      const att1AfterCrash = lifecycle.listAttempts(task.id)[0];
      assert.equal(att1AfterCrash.id, att1.id);
      assert.equal(att1AfterCrash.status, 'interrupted');
      assert.ok(att1AfterCrash.finishedAt);

      // 3. Claim Attempt #2 -> becomes activeAttemptId, revokes Attempt #1 MCP token
      const claim2 = lifecycle.claim(afterCrash);
      assert.equal(claim2.claimed, true);
      const att2 = claim2.attempt;
      assert.equal(att2.attemptNo, 2);
      assert.notEqual(att2.id, att1.id);
      assert.equal(claim2.task.activeAttemptId, att2.id);

      const att2Controller = new AbortController();
      approvalGate.bindActiveTaskLookup((id) => (
        id === task.id
          ? {
              task: store.tasks.getById(task.id),
              attemptId: att2.id,
              resourceKeys: [],
              traceEvents: [],
              signal: att2Controller.signal,
              acceptingTools: true,
              onLocksReleased: () => {},
            }
          : undefined
      ));
      const mcpCfg2 = mcp.getMcpServerConfig('task', { taskId: task.id, attemptId: att2.id });
      const auth2 = mcpCfg2.headers[0].value;
      assert.notEqual(auth2, auth1);

      // Snapshot Attempt #2 clean state before all stale Attempt #1 attacks
      const snapVersion = store.tasks.getById(task.id).stateVersion;
      assert.equal(store.tasks.getById(task.id).effectStarted, false);
      assert.equal(store.tasks.getById(task.id).checkpointJson, undefined);
      assert.equal(store.tasks.getById(task.id).receipt, undefined);

      // 4. All stale Attempt #1 mutations must be rejected
      assertTransitionError(
        () => lifecycle.complete(task.id, att1.id, makeReceipt(task.id, 'done', { summary: 'stale complete' })),
        'STALE_ATTEMPT',
        'stale complete',
      );
      assertTransitionError(
        () => lifecycle.requestApproval(task.id, att1.id),
        'STALE_ATTEMPT',
        'stale requestApproval',
      );
      assertTransitionError(
        () => lifecycle.resumeFromApproval(task.id, att1.id),
        'STALE_ATTEMPT',
        'stale resumeFromApproval',
      );
      assertTransitionError(
        () => lifecycle.pauseForReview(task.id, 'receipt_unavailable', { attemptId: att1.id }),
        'STALE_ATTEMPT',
        'stale pauseForReview',
      );
      assert.equal(lifecycle.markSideEffect(task.id, att1.id), false);
      assert.equal(lifecycle.updateCheckpoint(task.id, JSON.stringify({ stale: true }), att1.id), false);

      // TaskApprovalGate rejects Attempt #1
      assert.equal(approvalGate.getTaskSignal(task.id, att1.id), undefined);
      assert.ok(approvalGate.getTaskSignal(task.id, att2.id));
      const staleAuth = await approvalGate.authorizeToolCall(
        task.id,
        'kith_sandbox_exec',
        { workDir: 'sandbox/stale', command: 'echo stale' },
        att1.id,
      );
      assert.equal(staleAuth.approved, false);
      const stalePerm = await approvalGate.requestPermission(
        claim1.task,
        [],
        {
          sessionId: 's1',
          toolName: 'run_shell',
          title: 'stale shell',
          kind: 'execute',
          rawInput: { CommandLine: 'echo stale' },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
        },
        [],
        () => {},
        [ws],
        undefined,
        ws,
        { attemptId: att1.id },
      );
      assert.equal(stalePerm.outcome, 'cancelled');

      // KithMcpServer returns HTTP 401 for Attempt #1's Bearer Token
      const staleHttp = await fetch(mcpCfg1.url, {
        method: 'POST',
        headers: { Authorization: auth1, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(staleHttp.status, 401);

      // Late releaseTaskToken(task.id, att1.id) must NOT revoke Attempt #2's token
      mcp.releaseTaskToken(task.id, att1.id);
      const client2 = new Client({ name: 'att2-client', version: '1.0.0' });
      await client2.connect(new StreamableHTTPClientTransport(new URL(mcpCfg2.url), {
        requestInit: { headers: { Authorization: auth2 } },
      }));
      const listed = await client2.listTools();
      assert.ok(listed.tools.some((t) => t.name === 'kith_inspect_task'));
      await client2.close();

      // Direct in-process API engine path (ModelProviderEngine + spec.execute) also blocks stale Attempt #1
      const staleTools = buildModelProviderTools(specs, 'api_sess_1', {
        lane: 'task',
        taskId: task.id,
        attemptId: att1.id,
        cwd: ws,
        mcpServers: [],
        onPermission: async () => ({ outcome: 'selected', optionId: 'allow' }),
      });
      await assert.rejects(
        () => staleTools.kith_sandbox_exec.execute({ workDir: 'sandbox/stale', command: 'echo stale' }, {}),
        /Stale|active task/i,
      );
      await assert.rejects(
        () => staleTools.kith_action_reserve.execute(
          { platform: 'x', account: 'acc', actionType: 'post', content: 'stale post' },
          {},
        ),
        /Requires an active task/i,
      );
      const reserveSpec = specs.find((s) => s.name === 'kith_action_reserve');
      await assert.rejects(
        () => reserveSpec.execute(
          { platform: 'x', account: 'acc', actionType: 'post', content: 'direct stale' },
          { lane: 'task', taskId: task.id, attemptId: att1.id },
        ),
        /Requires an active task/i,
      );
      assert.equal(sandboxCalls, 0);
      assert.equal(store.actions.listByTask(task.id).length, 0);

      // Verify zero pollution on Attempt #2's task row
      const stillClean = store.tasks.getById(task.id);
      assert.equal(stillClean.stateVersion, snapVersion);
      assert.equal(stillClean.effectStarted, false);
      assert.equal(stillClean.checkpointJson, undefined);
      assert.equal(stillClean.receipt, undefined);
      assert.equal(stillClean.activeAttemptId, att2.id);

      // 5. Attempt #2 updates checkpoint and completes cleanly
      assert.equal(lifecycle.updateCheckpoint(task.id, JSON.stringify({ stage: 'att2_ok' }), att2.id), true);
      const finalReceipt = makeReceipt(task.id, 'done', { summary: 'Attempt 2 succeeded' });
      const doneRes = lifecycle.complete(task.id, att2.id, finalReceipt, 'raw output from att2');
      assert.equal(doneRes.task.status, 'done');
      assert.equal(doneRes.task.activeAttemptId, undefined);
      assert.equal(doneRes.task.receipt?.attemptId, att2.id);

      // listAttempts accurately reflects Attempt #1 (interrupted) and Attempt #2 (done + receipt)
      const attempts = lifecycle.listAttempts(task.id);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].id, att1.id);
      assert.equal(attempts[0].attemptNo, 1);
      assert.equal(attempts[0].status, 'interrupted');
      assert.ok(attempts[0].finishedAt);
      assert.equal(attempts[1].id, att2.id);
      assert.equal(attempts[1].attemptNo, 2);
      assert.equal(attempts[1].status, 'done');
      assert.equal(attempts[1].receipt?.attemptId, att2.id);
      assert.equal(attempts[1].receipt?.summary, 'Attempt 2 succeeded');
    } finally {
      proactive.dispose();
      approvalGate.dispose();
      await mcp.stop();
      store.close();
    }
  });
});

test('Invariant 5: model-less sandbox tasks create unassigned attempts without polluting WorkerProfile, TaskTimeline, or /api/workers, and prune cleanly', async () => {
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const bus = new EventBus();
    const store = createSqliteStorage(dbPath, ws);
    const lifecycle = new TaskLifecycleService(store.tasks);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const locks = new ResourceLockManager(store.locks);
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, { locks, lifecycle }, lifecycle);

    const manager = new TaskLaneManager({
      workspaceDir: ws,
      taskRepo: store.tasks,
      lifecycle,
      workerProfiles: store.workers,
      approvalRepo: store.approvals,
      locks,
      engine: { name: 'unused', async createSession() { throw new Error('unused'); }, async dispose() {} },
      sandbox: {
        name: 'stub-sbx',
        async exec(req) {
          return { exitCode: 0, stdout: `ran:${req.command}`, stderr: '', timedOut: false };
        },
      },
      capabilityServer: {
        async start() {},
        async stop() {},
        getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0', headers: [] }; },
      },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
      permissionServices: {
        checkMemoryConstraint: (i) => new MemoryConstraintGuard({ localConstraints: store.localConstraints }).checkAction(i),
      },
    });

    const sessions = new WebSessions(ws, path.join(ws, 'worker-sessions'));
    const web = new WebChannel(
      fileURLToPath(new URL('../web/', import.meta.url)),
      [
        createWorkerRoutes({
          workers: store.workers,
          connections: () => [{ id: TEST_PIN.connectionId, name: 'Synth', kind: 'api', models: [TEST_PIN.model], maxTasks: 2 }],
          activeTaskIds: () => manager.activeTaskIds(),
          schedulerStopped: () => manager.isStopped(),
        }),
      ],
      bus,
      { port: 0, sessions, getHealthStatus: () => ({ online: true }) },
    );
    await web.start();

    try {
      // 1. Run system-sandbox via TaskLaneManager (with human approval)
      const sysApprP = new Promise((resolve) => {
        const off = bus.on('task.approval_needed', (ev) => { off(); resolve(ev); });
      });
      const sysRunP = manager.runSystemSandbox(
        { workDir: path.join(ws, 'sandbox', 'sys'), command: 'echo sys-ok', allowNetwork: false },
        'monitor',
      );
      const sysApprEv = await sysApprP;
      await manager.resolveApproval(sysApprEv.approvalId, 'approved');
      const sysRes = await sysRunP;
      assert.equal(sysRes.exitCode, 0);
      const sysTask = store.tasks.list(50).find((t) => t.kind === 'system-sandbox');
      assert.ok(sysTask);
      assert.equal(sysTask.status, 'done');

      // 2. Run payload.sandboxCommand task via TaskLaneManager (with human approval)
      const apprP = new Promise((resolve) => {
        const off = bus.on('task.approval_needed', (ev) => { off(); resolve(ev); });
      });
      const { task: cmdTask } = tasks.dispatchTask({
        kind: 'sandbox',
        title: 'User sandbox command',
        payload: { sandboxCommand: 'echo cmd-ok' },
      });
      const apprEv = await apprP;
      await manager.resolveApproval(apprEv.approvalId, 'approved');
      await until(() => store.tasks.getById(cmdTask.id)?.status === 'done' && manager.activeRunCount() === 0);

      // 3. Verify both created attemptNo=1, worker_id=NULL attempts in worker_runs and closed cleanly
      const sysAttempts = lifecycle.listAttempts(sysTask.id);
      assert.equal(sysAttempts.length, 1);
      assert.equal(sysAttempts[0].attemptNo, 1);
      assert.equal(sysAttempts[0].mode, 'system_sandbox');
      assert.equal(sysAttempts[0].workerId, undefined);
      assert.equal(sysAttempts[0].slot, undefined);
      assert.equal(sysAttempts[0].status, 'done');
      assert.ok(sysAttempts[0].finishedAt);

      const cmdAttempts = lifecycle.listAttempts(cmdTask.id);
      assert.equal(cmdAttempts.length, 1);
      assert.equal(cmdAttempts[0].attemptNo, 1);
      assert.equal(cmdAttempts[0].mode, 'normal');
      assert.equal(cmdAttempts[0].workerId, undefined);
      assert.equal(cmdAttempts[0].slot, undefined);
      assert.equal(cmdAttempts[0].status, 'done');
      assert.ok(cmdAttempts[0].finishedAt);

      // 4. WorkerProfile history/openRuns and /api/workers remain completely unpolluted
      assert.deepEqual(store.workers.history('default'), []);
      assert.deepEqual(store.workers.openRuns('default'), []);

      const origin = `http://127.0.0.1:${web.getPort()}`;
      const pairRes = await fetch(`${origin}/api/session/pair`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: sessions.issue() }),
      });
      assert.equal(pairRes.status, 200);
      const cookie = pairRes.headers.get('set-cookie').split(';')[0];
      const workersResp = await (await fetch(`${origin}/api/workers`, { headers: { Cookie: cookie } })).json();
      const defWorker = workersResp.workers.find((w) => w.id === 'default');
      assert.equal(defWorker.occupiedCount, 0);
      assert.equal(defWorker.activeCount, 0);
      assert.equal(defWorker.unreconciledRuns.length, 0);
      assert.equal(defWorker.recentRuns.length, 0);

      // 5. TaskTimeline projects both sandbox tasks cleanly without error
      const sysTimeline = store.taskTimeline.read(sysTask.id);
      const cmdTimeline = store.taskTimeline.read(cmdTask.id);
      assert.ok(sysTimeline);
      assert.ok(cmdTimeline);
      assert.deepEqual(sysTimeline.runs, []);
      assert.deepEqual(cmdTimeline.runs, []);

      // 6. pruneOldSystemSandboxTasks deletes eligible old system-sandbox tasks AND their worker_runs rows
      const prunableSys = makeTask('system_old_prune', { kind: 'system-sandbox', title: 'Old system sandbox' });
      store.tasks.create(prunableSys);
      const prunableClaim = lifecycle.claim(prunableSys);
      assert.equal(prunableClaim.claimed, true);
      assert.equal(prunableClaim.attempt.mode, 'system_sandbox');
      lifecycle.complete(prunableSys.id, prunableClaim.attempt.id, makeReceipt(prunableSys.id, 'done'));
      assert.equal(lifecycle.listAttempts(prunableSys.id).length, 1);

      const raw = new DatabaseSync(dbPath);
      try {
        const oldIso = new Date(Date.now() - 48 * 3600_000).toISOString();
        raw.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(oldIso, prunableSys.id);
      } finally {
        raw.close();
      }
      const maint = store.maintenance.runMaintenance();
      assert.equal(maint.prunedSystemTasks, 1);
      assert.equal(store.tasks.getById(prunableSys.id), null);
      assert.deepEqual(lifecycle.listAttempts(prunableSys.id), []);
      // User sandboxCommand task & approval-linked system-sandbox task are NOT pruned
      assert.equal(store.tasks.getById(sysTask.id)?.status, 'done');
      assert.equal(store.tasks.getById(cmdTask.id)?.status, 'done');
      assert.equal(lifecycle.listAttempts(cmdTask.id).length, 1);
    } finally {
      await web.stop();
      await manager.dispose();
      store.close();
    }
  });
});

test('Invariant 6: single-delivery pending_task_deliveries, versioned memory_outbox + backfill reconstruction, and external_actions.attempt_id binding', async () => {
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const bus = new EventBus();
    const store = createSqliteStorage(dbPath, ws);
    const lifecycle = new TaskLifecycleService(store.tasks);
    const actionGuard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });
    const raw = new DatabaseSync(dbPath, { readOnly: true });

    try {
      const task = makeTask('t_flow', { title: 'Multi-step delivery check' });
      store.tasks.create(task);

      // queued (v1) -> running (v2)
      const c1 = lifecycle.claim(task);
      assert.equal(c1.claimed, true);
      assert.equal(c1.task.stateVersion, 2);
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM pending_task_deliveries WHERE task_id = ?').get(task.id).n, 0);

      // Bind an external_action to Attempt #1
      const resv = actionGuard.reserve({
        platform: 'csdn',
        account: 'acct1',
        actionType: 'post',
        content: 'PR2 unique external action',
        taskId: task.id,
        attemptId: c1.attempt.id,
        scopeId: 'main',
      });
      assert.equal(resv.allowed, true);
      const savedAction = store.actions.getById(resv.actionId);
      assert.equal(savedAction.attemptId, c1.attempt.id);
      assert.equal(store.actions.listByTask(task.id)[0].attemptId, c1.attempt.id);

      // running (v2) -> waiting_approval (v3) -> running (v4)
      lifecycle.requestApproval(task.id, c1.attempt.id);
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM pending_task_deliveries WHERE task_id = ?').get(task.id).n, 0);
      lifecycle.resumeFromApproval(task.id, c1.attempt.id);
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM pending_task_deliveries WHERE task_id = ?').get(task.id).n, 0);

      // Non-terminal crash requeue & needs_human_check on a sibling task also write 0 pending_task_deliveries
      const sibling = makeTask('t_mid');
      store.tasks.create(sibling);
      const sc1 = lifecycle.claim(sibling);
      assert.equal(sc1.claimed, true);
      lifecycle.requeueAfterCrash(sibling.id);
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM pending_task_deliveries WHERE task_id = ?').get(sibling.id).n, 0);
      const sc2 = lifecycle.claim(store.tasks.getById(sibling.id));
      assert.equal(sc2.claimed, true);
      lifecycle.pauseForReview(sibling.id, 'crash_interrupted', { recovery: true });
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM pending_task_deliveries WHERE task_id = ?').get(sibling.id).n, 0);

      // running (v4) -> done (v5): atomically enqueues 1 pending_task_deliveries row with attempt_id
      const receipt = makeReceipt(task.id, 'done', { summary: 'Final verified output' });
      lifecycle.complete(task.id, c1.attempt.id, receipt, 'Final verified output');

      const pendingRow = raw
        .prepare('SELECT task_id, attempt_id, raw_output FROM pending_task_deliveries WHERE task_id = ?')
        .get(task.id);
      assert.equal(pendingRow.task_id, task.id);
      assert.equal(pendingRow.attempt_id, c1.attempt.id);
      assert.equal(pendingRow.raw_output, 'Final verified output');

      // memory_outbox captured every distinct versioned status transition + created + receipt
      const outboxIds = raw
        .prepare('SELECT source_event_id FROM memory_outbox WHERE entity_id = ? ORDER BY id ASC')
        .all(task.id)
        .map((r) => String(r.source_event_id));
      assert.deepEqual(outboxIds, [
        `task:${task.id}:created`,
        `task:${task.id}:v2:status:running`,
        `task:${task.id}:v3:status:waiting_approval`,
        `task:${task.id}:v4:status:running`,
        `task:${task.id}:receipt`,
      ]);

      // Ack (scrub) outbox rows and verify backfill reconstruction preserves historical v2/v3 statuses
      const outboxRows = raw
        .prepare('SELECT id, source_event_id FROM memory_outbox WHERE entity_id = ?')
        .all(task.id);
      store.outbox.markAcked(outboxRows.map((r) => Number(r.id)));
      const requeued = store.outbox.requeueBackfillEvents([
        `task:${task.id}:v2:status:running`,
        `task:${task.id}:v3:status:waiting_approval`,
      ]);
      assert.deepEqual(requeued.unrecoverable, []);
      const rebuilt = store.outbox.claimBySourceIds([
        `task:${task.id}:v2:status:running`,
        `task:${task.id}:v3:status:waiting_approval`,
      ]);
      const byId = new Map(rebuilt.map((item) => [item.sourceEventId, item]));
      assert.equal(byId.get(`task:${task.id}:v2:status:running`)?.payload.metadata?.status, 'running');
      assert.match(byId.get(`task:${task.id}:v2:status:running`)?.payload.body ?? '', /-> running/);
      assert.equal(byId.get(`task:${task.id}:v3:status:waiting_approval`)?.payload.metadata?.status, 'waiting_approval');
      assert.match(byId.get(`task:${task.id}:v3:status:waiting_approval`)?.payload.body ?? '', /-> waiting_approval/);

      // TaskCompletionCoordinator delivers t_flow's receipt exactly once even across multiple restarts
      const deliveredForFlow = [];
      let followupCalls = 0;
      const makeCoordinator = () => new TaskCompletionCoordinator({
        eventBus: bus,
        outbox: store.tasks,
        deliverWorkerReceipt: () => {},
        sendSystemFollowup: async () => {
          followupCalls += 1;
          return { reply: 'ok' };
        },
        deliverFallback: (rec, rawOut) => {
          if (rec.taskId === task.id) deliveredForFlow.push(rec);
          deliverTaskFallback({ messageRepo: store.messages, eventBus: bus }, rec, rawOut);
        },
      });

      const coord1 = makeCoordinator();
      coord1.start();
      assert.equal(deliveredForFlow.length, 1);
      assert.equal(deliveredForFlow[0].attemptId, c1.attempt.id);
      assert.equal(store.tasks.listPendingDeliveries().length, 0);
      coord1.dispose();

      // Simulate restart #2 and #3: drained queue produces zero duplicate deliveries
      const coord2 = makeCoordinator();
      coord2.start();
      assert.equal(deliveredForFlow.length, 1);
      assert.equal(followupCalls, 0);
      coord2.dispose();

      const coord3 = makeCoordinator();
      coord3.start();
      assert.equal(deliveredForFlow.length, 1);
      assert.equal(store.messages.listRecent(20, 'main').filter((m) => m.id === `task-result-${task.id}`).length, 1);
      coord3.dispose();
    } finally {
      raw.close();
      store.close();
    }
  });
});

test('Invariant 7: lossless v31 -> v33 and production 7a74fe9 v32 (without external_action_locks) -> v33 migration + cold archive retention', async () => {
  // Part A: clean v31 -> v33 upgrade
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'v31.db');
    const raw = new DatabaseSync(dbPath);
    assert.equal(runSqliteMigrations(raw, { projectSlug: String }, 31), 31);
    raw.close();

    const store = createSqliteStorage(dbPath, ws);
    try {
      assert.ok(store.getSchemaVersion() >= 33);
      assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    } finally {
      store.close();
    }
  });

  // Part B: simulate production 7a74fe9 v32 DB (user_version=32, NO external_action_locks, legacy worker_run_task_status trigger, orphan running task)
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'prod-v32.db');
    const raw = new DatabaseSync(dbPath);
    assert.equal(runSqliteMigrations(raw, { projectSlug: String }, 31), 31);

    // Simulate 7a74fe9 v32: partial unique indexes on external_actions, NO external_action_locks table, PRAGMA user_version = 32
    raw.exec(`
      DROP INDEX IF EXISTS idx_external_actions_active;
      DROP INDEX IF EXISTS idx_external_actions_target_key;
      DROP INDEX IF EXISTS idx_external_actions_publish_intent;
      CREATE UNIQUE INDEX idx_external_actions_active
        ON external_actions(platform, account, action_type, content_hash)
        WHERE status IN ('reserved', 'uncertain', 'confirmed')
           OR (status = 'failed_safe' AND (evidence_source IS NULL OR evidence_source NOT IN ('adapter', 'verified_readonly', 'user_reconcile')));
      PRAGMA user_version = 32;
    `);
    assert.equal(
      raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_action_locks'").get(),
      undefined,
    );
    assert.ok(
      raw.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='worker_run_task_status'").get(),
    );

    const assignJson = JSON.stringify({
      workerId: 'default',
      workerName: '默认执行者',
      workerRole: '通用执行',
      workerRevision: 1,
      slot: 0,
      assignedAt: '2026-01-01T00:00:00.000Z',
      model: TEST_PIN,
    });

    // Existing external_actions (confirmed + untrusted failed_safe)
    raw.prepare(
      `INSERT INTO external_actions (id, task_id, scope_id, platform, account, action_type, content_hash, target_key, status, evidence_source, created_at, updated_at)
       VALUES (?, ?, 'main', 'csdn', 'acc', 'post', ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run('act_conf', 't_hist', 'hash_conf', 'key_conf', 'confirmed', 'adapter');
    raw.prepare(
      `INSERT INTO external_actions (id, task_id, scope_id, platform, account, action_type, content_hash, target_key, status, evidence_source, created_at, updated_at)
       VALUES (?, ?, 'main', 'csdn', 'acc', 'post', ?, ?, ?, ?, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
    ).run('act_untrusted', 't_hist', 'hash_untrusted', 'key_untrusted', 'failed_safe', 'model_reported');

    // Historical completed task with 2 worker_runs rows (old timestamps for cold archive check too)
    raw.prepare(
      `INSERT INTO tasks (id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, worker_assignment_json, receipt_json, created_at, updated_at, scope_id)
       VALUES (?, 'agent-job', 'Historic Done', 'workspace', 'done', 'idem_hist', 0, '{}', ?, ?, '2025-01-01T00:00:00.000Z', '2025-01-01T01:00:00.000Z', 'main')`,
    ).run('t_hist', assignJson, JSON.stringify(makeReceipt('t_hist', 'done')));
    raw.prepare(
      `INSERT INTO worker_runs (id, worker_id, task_id, scope_id, title, status, slot, assignment_json, assigned_at, finished_at)
       VALUES (?, 'default', 't_hist', 'main', 'Historic Done', ?, 0, ?, ?, ?)`,
    ).run('run_hist_1', 'interrupted', assignJson, '2025-01-01T00:05:00.000Z', '2025-01-01T00:10:00.000Z');
    raw.prepare(
      `INSERT INTO worker_runs (id, worker_id, task_id, scope_id, title, status, slot, assignment_json, assigned_at, finished_at)
       VALUES (?, 'default', 't_hist', 'main', 'Historic Done', ?, 0, ?, ?, ?)`,
    ).run('run_hist_2', 'done', assignJson, '2025-01-01T00:20:00.000Z', '2025-01-01T01:00:00.000Z');

    // Running task with existing open worker_runs row on worker 'default'
    raw.prepare(
      `INSERT INTO tasks (id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, worker_assignment_json, created_at, updated_at, scope_id)
       VALUES (?, 'agent-job', 'Running With Run', 'workspace', 'running', 'idem_run_w', 1, ?, ?, '2026-06-01T00:00:00.000Z', '2026-06-01T00:01:00.000Z', 'main')`,
    ).run('t_run_with_wr', JSON.stringify({ _model: TEST_PIN }), assignJson);
    raw.prepare(
      `INSERT INTO worker_runs (id, worker_id, task_id, scope_id, title, status, slot, assignment_json, assigned_at, finished_at)
       VALUES ('run_open_w', 'default', 't_run_with_wr', 'main', 'Running With Run', 'running', 0, ?, '2026-06-01T00:01:00.000Z', NULL)`,
    ).run(assignJson);

    // Orphan running task (no worker_runs row) + orphan waiting_approval task (no worker_runs row)
    raw.prepare(
      `INSERT INTO tasks (id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, created_at, updated_at, scope_id)
       VALUES ('t_orphan_run', 'research', 'Orphan Running', 'workspace', 'running', 'idem_or', 0, '{}', '2026-06-01T00:00:00.000Z', '2026-06-01T00:02:00.000Z', 'main')`,
    ).run();
    raw.prepare(
      `INSERT INTO tasks (id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, created_at, updated_at, scope_id)
       VALUES ('t_orphan_wait', 'sandbox', 'Orphan Waiting', 'workspace', 'waiting_approval', 'idem_ow', 1, '{}', '2026-06-01T00:00:00.000Z', '2026-06-01T00:03:00.000Z', 'main')`,
    ).run();
    raw.close();

    // Open with createSqliteStorage -> triggers v32 -> v33 migration
    const store = createSqliteStorage(dbPath, ws);
    const lifecycle = new TaskLifecycleService(store.tasks);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, { lifecycle }, lifecycle);
    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.ok(store.getSchemaVersion() >= 33);
      assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);

      // 1. external_action_locks built & backfilled, 0 deleted external_actions
      assert.ok(inspect.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_action_locks'").get());
      assert.equal(Number(inspect.prepare('SELECT COUNT(*) AS n FROM external_actions').get().n), 2);
      const lockActionIds = inspect
        .prepare('SELECT DISTINCT action_id FROM external_action_locks ORDER BY action_id')
        .all()
        .map((r) => String(r.action_id));
      assert.deepEqual(lockActionIds, ['act_conf', 'act_untrusted']);

      // 2. worker_run_task_status trigger physically dropped
      assert.equal(
        inspect.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='worker_run_task_status'").get(),
        undefined,
      );

      // 3. Historical worker_runs 100% preserved with monotonic attempt_no
      const histAttempts = lifecycle.listAttempts('t_hist');
      assert.equal(histAttempts.length, 2);
      assert.equal(histAttempts[0].id, 'run_hist_1');
      assert.equal(histAttempts[0].attemptNo, 1);
      assert.equal(histAttempts[1].id, 'run_hist_2');
      assert.equal(histAttempts[1].attemptNo, 2);
      assert.equal(store.tasks.getById('t_hist').attemptSeq, 2);
      assert.equal(store.tasks.getById('t_hist').activeAttemptId, undefined);

      // 4. Existing open worker_run preserved & backfilled onto task
      const runWithWr = store.tasks.getById('t_run_with_wr');
      assert.equal(runWithWr.activeAttemptId, 'run_open_w');
      assert.equal(runWithWr.attemptSeq, 1);

      // 5. Orphan running & waiting_approval tasks got synthesized unassigned open attempts without polluting default worker
      const orphanRun = store.tasks.getById('t_orphan_run');
      assert.ok(orphanRun.activeAttemptId);
      assert.equal(orphanRun.attemptSeq, 1);
      const orphanRunAtt = lifecycle.getActiveAttempt('t_orphan_run');
      assert.equal(orphanRunAtt.id, orphanRun.activeAttemptId);
      assert.equal(orphanRunAtt.workerId, undefined);
      assert.equal(orphanRunAtt.attemptNo, 1);

      const orphanWait = store.tasks.getById('t_orphan_wait');
      assert.ok(orphanWait.activeAttemptId);
      assert.equal(orphanWait.attemptSeq, 1);
      assert.deepEqual(store.workers.openRuns('default').map((r) => r.runId), ['run_open_w']);

      // 6. Startup reconciliation completes cleanly across migrated tasks & releases worker occupancy
      const rec = tasks.reconcileOnStartup();
      assert.deepEqual(rec.recoveredIds, ['t_orphan_run']);
      assert.deepEqual(rec.needsCheckIds.sort(), ['t_orphan_wait', 't_run_with_wr']);
      assert.equal(store.tasks.getById('t_orphan_run').status, 'queued');
      assert.equal(store.tasks.getById('t_orphan_run').activeAttemptId, undefined);
      assert.equal(lifecycle.listAttempts('t_orphan_run')[0].status, 'interrupted');
      assert.equal(store.tasks.getById('t_orphan_wait').humanCheckReason, 'approval_interrupted');
      assert.equal(store.tasks.getById('t_run_with_wr').humanCheckReason, 'crash_interrupted');
      assert.deepEqual(store.workers.openRuns('default'), []);

      // 7. Cold archiving old done task never cascades into deleting worker_runs history
      // Resolve act_untrusted so t_hist is eligible for cold archiving
      store.actions.finish(
        { actionId: 'act_untrusted', status: 'failed_safe', note: 'verified safe' },
        { taskId: 't_hist', scopeId: 'main' },
        'uncertain',
        'user_reconcile',
      );
      const arch = store.archive.archiveOlderThan(90, new Date('2026-06-01T00:00:00.000Z'));
      assert.equal(arch.archivedTasks, 1);
      assert.equal(store.tasks.getById('t_hist'), null);
      assert.equal(lifecycle.listAttempts('t_hist').length, 2);
      assert.equal(store.workers.history('default').filter((r) => r.taskId === 't_hist').length, 2);
    } finally {
      inspect.close();
      store.close();
    }
  });
});

test('Invariant 8: WorkstreamRuntime.onTaskCompleted -> commitStepSettlement -> settleHumanCheckTasksInTx uses CAS engine, closes attempts, and preserves terminal guards', async () => {
  await withTempWs(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const bus = new EventBus();
    const store = createSqliteStorage(dbPath, ws);
    const lifecycle = new TaskLifecycleService(store.tasks);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const tasks = new TaskStoreService(
      store.tasks,
      bus,
      undefined,
      store.approvals,
      undefined,
      { workstreams: store.workstreams, lifecycle },
      lifecycle,
    );
    const workstreams = new WorkstreamService({
      memory: mem,
      artifacts: store.artifacts,
      tasks,
      proactive,
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: store.workstreams,
      actionRepo: store.actions,
      monitorRepo: store.monitors,
      subscriptionRepo: store.subscriptions,
      eventRepo: store.events,
      messageRepo: store.messages,
      eventBus: bus,
    });
    const runtime = new WorkstreamRuntime({
      workspaceDir: ws,
      workstreams,
      tasks,
      taskRepo: store.tasks,
      taskLifecycle: lifecycle,
      actionRepo: store.actions,
      verifications: store.verifications,
      monitors: store.monitors,
      subscriptions: store.subscriptions,
      events: store.events,
      proactive,
      proactiveRepo: store.proactive,
      schedule: store.schedule,
      sandbox: { name: 'unused', async exec() { throw new Error('unused'); } },
      messageRepo: store.messages,
      eventBus: bus,
    });
    const raw = new DatabaseSync(dbPath);

    try {
      workstreams.createWorkstream({
        slug: 'ops-alpha',
        title: 'Ops Alpha',
        goal: 'Publish safely',
        nextStep: 'Verify previous step',
        autonomy: 'full',
      });

      // 1. Create a real needs_human_check workstream-step task via legal lifecycle transitions
      const origTrig = runtime.triggerStep('ops-alpha', {
        source: 'user',
        actor: 'user',
        summary: 'Initial risky step',
      });
      assert.equal(origTrig.accepted, true);
      const origTask = origTrig.task;
      const origClaim = lifecycle.claim(origTask);
      assert.equal(origClaim.claimed, true);
      assert.equal(lifecycle.markSideEffect(origTask.id, origClaim.attempt.id), true);
      lifecycle.pauseForReview(origTask.id, 'crash_interrupted', { recovery: true });
      store.schedule.openCircuit('ops-alpha', origTask.id, 'effect_started');

      // Also inject a synthetic lingering open attempt row to verify settleHumanCheckTasksInTx closes open worker_runs via CAS engine
      raw.prepare(
        `INSERT INTO worker_runs (id, worker_id, task_id, scope_id, title, attempt_no, mode, status, slot, assignment_json, assigned_at, finished_at)
         VALUES ('run_orphan_hc', NULL, ?, 'ws:ops-alpha', 'Initial risky step', 2, 'normal', 'running', NULL, NULL, '2026-06-01T00:00:00.000Z', NULL)`,
      ).run(origTask.id);

      const origBefore = store.tasks.getById(origTask.id);
      assert.equal(origBefore.status, 'needs_human_check');
      const versionBefore = origBefore.stateVersion;

      // Record trusted verification evidence so the read-only reconcile step can settle origTask
      store.verifications.upsert({
        taskId: origTask.id,
        operationKey: '__task__',
        scopeId: 'ws:ops-alpha',
        status: 'confirmed',
        evidenceSource: 'verified_readonly',
        verifiedBy: 'adapter',
        note: 'Verified published online',
      });

      // 2. Dispatch & complete read-only reconcile replacement task
      const roTrig = runtime.triggerStep('ops-alpha', {
        source: 'user',
        actor: 'user',
        summary: 'Read-only verify step',
      });
      assert.equal(roTrig.accepted, true);
      const roTask = roTrig.task;
      const roClaim = lifecycle.claim(roTask);
      assert.equal(roClaim.claimed, true);
      assert.equal(roClaim.attempt.mode, 'reconcile_readonly');
      const roRawOutput = 'Verified live.\n```kith-result\n{"status":"completed","summary":"Verified live"}\n```';
      const roReceipt = makeReceipt(roTask.id, 'done', {
        scopeId: 'ws:ops-alpha',
        summary: 'Verified live',
      });
      const roDone = lifecycle.complete(roTask.id, roClaim.attempt.id, roReceipt, roRawOutput);

      // 3. Trigger WorkstreamRuntime.onTaskCompleted -> commitStepSettlement -> settleHumanCheckTasksInTx
      runtime.onTaskCompleted(roDone.task, roDone.task.receipt, roRawOutput);

      const origAfter = store.tasks.getById(origTask.id);
      assert.equal(origAfter.status, 'cancelled');
      assert.equal(origAfter.stateVersion, versionBefore + 1);
      assert.equal(origAfter.activeAttemptId, undefined);
      assert.equal(origAfter.receipt?.status, 'cancelled');
      assert.equal(store.schedule.getCircuit('ops-alpha'), null);

      // Verify lingering open attempt row was closed to 'cancelled' with receipt
      const hcAttempts = lifecycle.listAttempts(origTask.id);
      const orphanClosed = hcAttempts.find((a) => a.id === 'run_orphan_hc');
      assert.ok(orphanClosed);
      assert.equal(orphanClosed.status, 'cancelled');
      assert.ok(orphanClosed.finishedAt);
      assert.equal(orphanClosed.receipt?.status, 'cancelled');

      // Verify outbox captured versioned cancelled status event
      const cancelOutbox = raw
        .prepare('SELECT source_event_id FROM memory_outbox WHERE entity_id = ? AND source_event_id = ?')
        .get(origTask.id, `task:${origTask.id}:v${versionBefore + 1}:status:cancelled`);
      assert.ok(cancelOutbox);

      // 4. Terminal guard: commitStepSettlement cannot overwrite an already-terminal task
      const terminalBefore = store.tasks.getById(roTask.id);
      assert.equal(terminalBefore.status, 'done');
      const dummyStep = tasks.dispatchTask({
        kind: 'workstream-step',
        title: 'Dummy step for terminal settlement guard',
        project: 'ops-alpha',
        payload: { project: 'ops-alpha' },
      }).task;
      store.schedule.commitStepSettlement({
        taskId: dummyStep.id,
        settleHumanCheckTasks: {
          slug: 'ops-alpha',
          taskIds: [roTask.id, origTask.id],
          reason: 'Should never overwrite terminal tasks',
        },
      });
      const terminalAfter = store.tasks.getById(roTask.id);
      assert.deepEqual(terminalAfter, terminalBefore);
      assert.deepEqual(store.tasks.getById(origTask.id), origAfter);
    } finally {
      raw.close();
      runtime.dispose();
      proactive.dispose();
      workstreams.dispose();
      store.close();
    }
  });
});

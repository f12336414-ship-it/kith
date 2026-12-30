import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  applyAttemptMutationInTx,
  getActiveAttemptInTx,
  getAttemptByIdInTx,
  listTaskAttemptsInTx,
} from './sqlite-worker-store.js';
import { sanitizeMemoryDelegationLineage, type MemoryDelegationLineage } from '../../contracts/memory-delegation-types.js';
import type { TaskRepo } from '../../contracts/ports.js';
import {
  TaskTransitionError,
  type TaskAttemptRecord,
  type TaskTransitionPlan,
  type TaskTransitionResult,
} from '../../contracts/task-lifecycle.js';
import type { TaskRecord, TaskStatus, TaskReceipt } from '../../contracts/types.js';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import { mapTaskRow } from './sqlite-schema.js';
import { sliceMailGrantInTx } from './sqlite-mail-mandates.js';
import { sliceCsdnGrantInTx } from './sqlite-csdn-mandates.js';
import { enqueueTaskOutboxInTx } from './sqlite-memory-outbox.js';

export const SELECT_TASKS = `SELECT *, EXISTS (
  SELECT 1 FROM pending_task_deliveries WHERE task_id = tasks.id
) AS pending FROM tasks`;

const TERMINAL_STATUSES = new Set<TaskStatus>(['done', 'failed', 'cancelled']);

function insertTaskRowInTx(db: DatabaseSync, task: TaskRecord): void {
  const execLineage = sanitizeMemoryDelegationLineage(task.executionLineage);
  db.prepare(
    `INSERT INTO tasks (id, kind, title, queue_profile, status, human_check_reason, idempotency_key, side_effect, payload_json, resource_keys_json, checkpoint_json, receipt_json, origin_kind, origin_message_id, parent_task_id, stop_generation, capability_json, execution_lineage_json, created_at, updated_at, scope_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    task.id, task.kind, task.title, task.queueProfile, task.status, task.humanCheckReason ?? null,
    task.idempotencyKey, task.sideEffect ? 1 : 0, task.payloadJson,
    task.resourceKeys ? JSON.stringify(task.resourceKeys) : null,
    task.checkpointJson ?? null, task.receipt ? JSON.stringify(task.receipt) : null,
    task.originKind ?? null, task.originMessageId ?? null, task.parentTaskId ?? null, task.stopGeneration ?? 0,
    task.capabilityCeiling ? JSON.stringify(task.capabilityCeiling) : null,
    execLineage ? JSON.stringify(execLineage) : null,
    task.createdAt, task.updatedAt, task.scopeId ?? 'main',
  );
}

export function createTaskInTx(db: DatabaseSync, task: TaskRecord, workspaceDir?: string): void {
  const cleanSlug = parseWorkstreamScopeSlug(task.scopeId);
  let stepPayload: Record<string, unknown> | undefined;
  if (cleanSlug && task.kind === 'workstream-step') {
    stepPayload = JSON.parse(task.payloadJson) as Record<string, unknown>;
    if (!(typeof stepPayload.runIndex === 'number' && stepPayload.runIndex > 0)) {
      db.prepare('UPDATE workstreams SET run_seq = run_seq + 1 WHERE lower(slug) = lower(?)').run(cleanSlug);
      const seqRow = db.prepare('SELECT run_seq FROM workstreams WHERE lower(slug) = lower(?)').get(cleanSlug) as { run_seq?: unknown } | undefined;
      stepPayload.runIndex = Math.max(1, Number(seqRow?.run_seq ?? 1));
      task.payloadJson = JSON.stringify(stepPayload);
    }
  }
  insertTaskRowInTx(db, task);
  sliceMailGrantInTx(db, task);
  sliceCsdnGrantInTx(db, task);
  enqueueTaskOutboxInTx(db, task, 'created', { workspaceDir, occurredAt: task.createdAt });
  if (cleanSlug) {
    db.prepare('INSERT INTO workstream_runs (workstream_slug, task_id, created_at) VALUES (?, ?, ?)').run(cleanSlug, task.id, task.createdAt);
    if (task.kind === 'workstream-step') {
      db.prepare('UPDATE workstream_actions SET payload_json=NULL WHERE slug=? AND action_key=?').run(cleanSlug, task.idempotencyKey);
      const trigger = stepPayload?.trigger as { data?: { eventIds?: unknown } } | undefined;
      const evIds = trigger?.data?.eventIds;
      if (Array.isArray(evIds) && evIds.length > 0) {
        const disp = db.prepare(
          stepPayload?.recoveryMode
            ? `UPDATE event_inbox SET status = 'dispatched', task_id = ?, attempt_version = attempt_version + 1, dispatched_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'dispatched')`
            : `UPDATE event_inbox SET status = 'dispatched', task_id = ?, attempts = attempts + 1, attempt_version = attempt_version + 1, dispatched_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'`
        );
        for (const eid of evIds) {
          if (typeof eid === 'string' && eid) disp.run(task.id, task.createdAt, task.createdAt, eid);
        }
      }
    }
  }
}

export function applyTaskTransitionInTx(
  db: DatabaseSync,
  taskId: string,
  plan: TaskTransitionPlan,
  now: string,
  workspaceDir?: string,
): TaskTransitionResult {
  const currentRow = db.prepare(SELECT_TASKS + ' WHERE id = ?').get(taskId) as Record<string, unknown> | undefined;
  if (!currentRow) throw new TaskTransitionError('TASK_NOT_FOUND', `Task ${taskId} not found`);
  const current = mapTaskRow(currentRow);
  if ((current.stateVersion ?? 1) !== plan.expectedVersion) {
    throw new TaskTransitionError('VERSION_CONFLICT', `Task ${taskId} stateVersion mismatch`);
  }
  if (TERMINAL_STATUSES.has(current.status)) {
    throw new TaskTransitionError('TERMINAL_STATE', `Task ${taskId} is already terminal (${current.status})`);
  }
  if (current.status !== plan.expectedStatus) {
    throw new TaskTransitionError('VERSION_CONFLICT', `Task ${taskId} status mismatch (${current.status} != ${plan.expectedStatus})`);
  }
  if (plan.expectedActiveAttemptId !== undefined && (current.activeAttemptId ?? null) !== plan.expectedActiveAttemptId) {
    throw new TaskTransitionError('STALE_ATTEMPT', `Task ${taskId} active attempt mismatch`);
  }
  if (plan.receipt && current.receipt) {
    throw new TaskTransitionError('RECEIPT_EXISTS', `Task ${taskId} already has a receipt`);
  }

  const { resolvedAssignment, touchedAttemptId } = applyAttemptMutationInTx(db, current, plan, now);
  const setClauses = [
    'status = ?',
    'state_version = state_version + 1',
    'active_attempt_id = ?',
    'attempt_seq = COALESCE(?, attempt_seq)',
    'human_check_reason = ?',
    'payload_json = COALESCE(?, payload_json)',
    'side_effect = COALESCE(?, side_effect)',
    'receipt_json = COALESCE(?, receipt_json)',
    'updated_at = ?',
  ];
  const params: SQLInputValue[] = [
    plan.nextStatus,
    plan.nextActiveAttemptId,
    plan.nextAttemptSeq ?? null,
    plan.humanCheckReason,
    plan.payloadJson ?? null,
    plan.sideEffect !== undefined ? (plan.sideEffect ? 1 : 0) : null,
    plan.receipt ? JSON.stringify(plan.receipt) : null,
    now,
  ];
  if (plan.clearWorkerAssignment) {
    setClauses.push('worker_assignment_json = ?');
    params.push(null);
  } else if (resolvedAssignment !== undefined) {
    setClauses.push('worker_assignment_json = ?');
    params.push(resolvedAssignment ? JSON.stringify(resolvedAssignment) : null);
  } else if (plan.workerAssignment !== undefined) {
    setClauses.push('worker_assignment_json = ?');
    params.push(plan.workerAssignment ? JSON.stringify(plan.workerAssignment) : null);
  }

  const whereClauses = ['id = ?', 'status = ?', 'state_version = ?'];
  params.push(taskId, plan.expectedStatus, plan.expectedVersion);
  if (plan.expectedActiveAttemptId !== undefined) {
    whereClauses.push('active_attempt_id IS ?');
    params.push(plan.expectedActiveAttemptId);
  }
  if (plan.receipt) whereClauses.push('receipt_json IS NULL');

  const updRes = db.prepare(`UPDATE tasks SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')}`).run(...params);
  if (Number(updRes.changes) !== 1) {
    throw new TaskTransitionError('VERSION_CONFLICT', `Task ${taskId} CAS transition rejected`);
  }

  if (plan.enqueueDelivery && plan.receipt) {
    db.prepare('INSERT INTO pending_task_deliveries (task_id, raw_output, attempt_id) VALUES (?, ?, ?)').run(
      taskId,
      plan.receipt.artifactPath ? null : plan.rawOutput ?? null,
      plan.receipt.attemptId ?? touchedAttemptId ?? null,
    );
  }

  const updatedTask = mapTaskRow(db.prepare(SELECT_TASKS + ' WHERE id = ?').get(taskId) as Record<string, unknown>);
  if (plan.outboxKind !== 'none') {
    enqueueTaskOutboxInTx(db, updatedTask, plan.outboxKind, {
      workspaceDir,
      rawOutput: plan.rawOutput,
      occurredAt: plan.outboxKind === 'receipt' ? (plan.receipt?.finishedAt || now) : now,
    });
  }
  const attempt = touchedAttemptId ? getAttemptByIdInTx(db, touchedAttemptId) : getActiveAttemptInTx(db, taskId);
  return { task: updatedTask, attempt, changed: true };
}

export class SqliteTaskStore implements TaskRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly archived?: (scope: string, key: string) => TaskRecord | null,
    private readonly workspaceDir?: string,
  ) {}

  create(task: TaskRecord): void {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      createTaskInTx(this.db, task, this.workspaceDir);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  getById(id: string): TaskRecord | null {
    const row = this.db.prepare(SELECT_TASKS + ' WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapTaskRow(row) : null;
  }

  findByActiveIdempotencyKey(key: string, scopeId = 'main'): TaskRecord | null {
    const row = this.db.prepare(
      `${SELECT_TASKS} WHERE scope_id = ? AND idempotency_key = ? AND status IN ('queued', 'running', 'waiting_approval', 'needs_human_check', 'done') LIMIT 1`
    ).get(scopeId, key) as Record<string, unknown> | undefined;
    return row ? mapTaskRow(row) : this.archived?.(scopeId, key) ?? null;
  }

  runTransitionTx(
    taskId: string,
    decide: (current: TaskRecord, activeAttempt: TaskAttemptRecord | null, now: string) => TaskTransitionPlan | null,
  ): TaskTransitionResult {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const current = this.getById(taskId);
      if (!current) throw new TaskTransitionError('TASK_NOT_FOUND', `Task ${taskId} not found`);
      const activeAttempt = getActiveAttemptInTx(this.db, taskId);
      const now = new Date().toISOString();
      const plan = decide(current, activeAttempt, now);
      if (!plan) {
        this.db.exec('COMMIT;');
        return { task: current, attempt: activeAttempt, changed: false };
      }
      const result = applyTaskTransitionInTx(this.db, taskId, plan, now, this.workspaceDir);
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  markSideEffect(id: string, attemptId?: string): boolean {
    const res = attemptId !== undefined
      ? this.db
          .prepare("UPDATE tasks SET side_effect = 1, effect_started = 1 WHERE id = ? AND active_attempt_id = ? AND status IN ('running', 'waiting_approval')")
          .run(id, attemptId)
      : this.db.prepare('UPDATE tasks SET side_effect = 1, effect_started = 1 WHERE id = ?').run(id);
    return Number(res.changes) === 1;
  }

  listPendingDeliveries(): Array<{ receipt: TaskReceipt; rawOutput?: string }> {
    return this.db
      .prepare('SELECT task_id, status, receipt_json, raw_output, updated_at FROM pending_task_deliveries JOIN tasks ON id = task_id ORDER BY updated_at')
      .all()
      .map((r) => ({
        receipt: typeof r.receipt_json === 'string' && r.receipt_json
          ? (JSON.parse(r.receipt_json) as TaskReceipt)
          : { taskId: String(r.task_id), status: String(r.status) as TaskStatus, summary: '', finishedAt: String(r.updated_at ?? '') },
        rawOutput: typeof r.raw_output === 'string' ? r.raw_output : undefined,
      }));
  }

  ackDelivery(taskId: string): void {
    this.db.prepare('DELETE FROM pending_task_deliveries WHERE task_id = ?').run(taskId);
  }

  list(limit = 50): TaskRecord[] {
    return (this.db.prepare(SELECT_TASKS + ' ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>).map(mapTaskRow);
  }

  listProgressTasks(): TaskRecord[] {
    return (this.db.prepare(`${SELECT_TASKS} WHERE status IN ('queued','running','waiting_approval','needs_human_check') OR pending ORDER BY updated_at DESC`).all() as Array<Record<string, unknown>>).map(mapTaskRow);
  }

  listActive(): TaskRecord[] {
    return (this.db.prepare(`${SELECT_TASKS} WHERE status IN ('queued', 'running', 'waiting_approval', 'needs_human_check') ORDER BY updated_at DESC`).all() as Array<Record<string, unknown>>).map(mapTaskRow);
  }

  updateCheckpoint(id: string, checkpointJson: string, attemptId?: string): boolean {
    const now = new Date().toISOString();
    const res = attemptId !== undefined
      ? this.db
          .prepare("UPDATE tasks SET checkpoint_json = ?, updated_at = ? WHERE id = ? AND active_attempt_id = ? AND status IN ('running', 'waiting_approval')")
          .run(checkpointJson, now, id, attemptId)
      : this.db.prepare('UPDATE tasks SET checkpoint_json = ?, updated_at = ? WHERE id = ?').run(checkpointJson, now, id);
    return Number(res.changes) === 1;
  }

  updateExecutionLineage(id: string, lineage: MemoryDelegationLineage | null): void {
    const clean = sanitizeMemoryDelegationLineage(lineage);
    this.db.prepare('UPDATE tasks SET execution_lineage_json = ?, updated_at = ? WHERE id = ?')
      .run(clean ? JSON.stringify(clean) : null, new Date().toISOString(), id);
  }

  listAttempts(taskId: string): TaskAttemptRecord[] {
    return listTaskAttemptsInTx(this.db, taskId);
  }

  getActiveAttempt(taskId: string): TaskAttemptRecord | null {
    return getActiveAttemptInTx(this.db, taskId);
  }
}

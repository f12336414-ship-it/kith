import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  hasWorkerModelRequest,
  normalizeWorkerInput,
  workerMatchesTask,
  workerTaskModelPin,
  type WorkerAssignment,
  type WorkerProfile,
  type WorkerProfileInput,
  type WorkerRepo,
  type WorkerRun,
} from '../../contracts/worker-types.js';
import type { ModelPin } from '../../contracts/model-types.js';
import {
  TaskTransitionError,
  type TaskAttemptMode,
  type TaskAttemptRecord,
  type TaskAttemptStatus,
  type TaskTransitionPlan,
} from '../../contracts/task-lifecycle.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';

function mapProfile(row: Record<string, unknown>): WorkerProfile {
  const { model, ...rest } = normalizeWorkerInput(JSON.parse(String(row.profile_json)));
  return {
    ...rest,
    ...(model ? { model } : {}),
    id: String(row.id),
    revision: Number(row.revision),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRun(r: Record<string, unknown>): WorkerRun {
  return {
    runId: String(r.id),
    taskId: String(r.task_id),
    scopeId: String(r.scope_id),
    title: String(r.title),
    status: String(r.status) as WorkerRun['status'],
    assignedAt: String(r.assigned_at),
    ...(r.finished_at ? { finishedAt: String(r.finished_at) } : {}),
    workerAssignment: JSON.parse(String(r.assignment_json)) as WorkerAssignment,
  };
}

export function mapAttemptRow(r: Record<string, unknown>): TaskAttemptRecord {
  let workerAssignment: WorkerAssignment | undefined;
  if (typeof r.assignment_json === 'string' && r.assignment_json) {
    try { workerAssignment = JSON.parse(r.assignment_json) as WorkerAssignment; } catch {}
  }
  let receipt: TaskReceipt | undefined;
  if (typeof r.receipt_json === 'string' && r.receipt_json) {
    try { receipt = JSON.parse(r.receipt_json) as TaskReceipt; } catch {}
  }
  const rawMode = String(r.mode ?? 'normal');
  const mode: TaskAttemptMode =
    rawMode === 'reconcile_readonly' || rawMode === 'system_sandbox' ? rawMode : 'normal';
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    scopeId: String(r.scope_id ?? 'main'),
    title: String(r.title),
    attemptNo: Number(r.attempt_no ?? 1),
    mode,
    status: String(r.status) as TaskAttemptStatus,
    ...(typeof r.worker_id === 'string' && r.worker_id ? { workerId: r.worker_id } : {}),
    ...(r.slot !== null && r.slot !== undefined ? { slot: Number(r.slot) } : {}),
    ...(workerAssignment ? { workerAssignment } : {}),
    assignedAt: String(r.assigned_at),
    ...(typeof r.finished_at === 'string' && r.finished_at ? { finishedAt: r.finished_at } : {}),
    ...(receipt ? { receipt } : {}),
    ...(typeof r.error_message === 'string' && r.error_message ? { errorMessage: r.error_message } : {}),
  };
}

export function getActiveAttemptInTx(db: DatabaseSync, taskId: string): TaskAttemptRecord | null {
  const row = db
    .prepare('SELECT * FROM worker_runs WHERE task_id = ? AND finished_at IS NULL ORDER BY attempt_no DESC, rowid DESC LIMIT 1')
    .get(taskId) as Record<string, unknown> | undefined;
  return row ? mapAttemptRow(row) : null;
}

export function getAttemptByIdInTx(db: DatabaseSync, attemptId: string): TaskAttemptRecord | null {
  const row = db.prepare('SELECT * FROM worker_runs WHERE id = ?').get(attemptId) as Record<string, unknown> | undefined;
  return row ? mapAttemptRow(row) : null;
}

export function listTaskAttemptsInTx(db: DatabaseSync, taskId: string): TaskAttemptRecord[] {
  return (db.prepare('SELECT * FROM worker_runs WHERE task_id = ? ORDER BY attempt_no ASC, rowid ASC').all(taskId) as Array<Record<string, unknown>>).map(mapAttemptRow);
}

export class SqliteWorkerStore implements WorkerRepo {
  constructor(private readonly db: DatabaseSync) {}

  list(): WorkerProfile[] {
    return this.db.prepare('SELECT * FROM worker_profiles ORDER BY created_at, id').all().map(mapProfile);
  }

  get(id: string): WorkerProfile | null {
    const row = this.db.prepare('SELECT * FROM worker_profiles WHERE id = ?').get(id);
    return row ? mapProfile(row) : null;
  }

  create(input: WorkerProfileInput): WorkerProfile {
    const spec = normalizeWorkerInput(input);
    const now = new Date().toISOString();
    const id = 'worker_' + randomUUID();
    this.db.prepare('INSERT INTO worker_profiles VALUES (?, ?, ?, ?, ?)').run(id, JSON.stringify(spec), 1, now, now);
    return this.get(id)!;
  }

  update(id: string, expectedRevision: number, input: Partial<WorkerProfileInput>): WorkerProfile | null {
    const current = this.get(id);
    if (!current || current.revision !== expectedRevision) return null;
    const spec = normalizeWorkerInput({ ...current, ...input });
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE worker_profiles SET profile_json = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?')
      .run(JSON.stringify(spec), now, id, expectedRevision);
    return Number(res.changes) === 1 ? this.get(id) : null;
  }

  history(workerId: string, limit = 30): WorkerRun[] {
    const take = Math.max(1, Math.min(200, Number.isFinite(limit) ? Math.trunc(limit) : 30));
    return this.db
      .prepare('SELECT * FROM worker_runs WHERE worker_id = ? AND assignment_json IS NOT NULL ORDER BY assigned_at DESC, rowid DESC LIMIT ?')
      .all(workerId, take)
      .map(mapRun);
  }

  openRuns(workerId: string): WorkerRun[] {
    return this.db
      .prepare('SELECT * FROM worker_runs WHERE worker_id = ? AND assignment_json IS NOT NULL AND finished_at IS NULL ORDER BY assigned_at')
      .all(workerId)
      .map(mapRun);
  }
}

function samePin(a: ModelPin | undefined, b: ModelPin): boolean {
  return !!a && a.connectionId === b.connectionId && a.model === b.model && a.version === b.version &&
    a.source === b.source && a.name === b.name && !!a.requiresBrowser === !!b.requiresBrowser &&
    !!a.builtInOnly === !!b.builtInOnly && a.browserProfile === b.browserProfile;
}

/** Called inside task's claim transaction; it can never mint a broader task permission. */
export function reserveWorkerAttemptInTx(
  db: DatabaseSync,
  durable: TaskRecord,
  prepared: TaskRecord,
  requested: WorkerAssignment,
  attempt: { attemptId: string; attemptNo: number; mode: TaskAttemptMode },
  now: string,
): WorkerAssignment | null {
  const profile = new SqliteWorkerStore(db).get(requested.workerId);
  const pin = workerTaskModelPin(durable);
  const preparedPin = workerTaskModelPin(prepared);
  if (
    !profile || !pin || !preparedPin || !workerMatchesTask(profile, durable) || !workerMatchesTask(profile, prepared) ||
    requested.workerRevision !== profile.revision || requested.workerName !== profile.name || requested.workerRole !== profile.role ||
    !Number.isInteger(requested.slot) || requested.slot < 0 || requested.slot >= profile.maxConcurrency ||
    !samePin(preparedPin, pin) || !samePin(requested.model, pin)
  ) {
    return null;
  }
  const key = `worker:${profile.id}:${requested.slot}`;
  if (!db.prepare('SELECT 1 FROM resource_locks WHERE resource_key = ? AND owner_task_id = ? AND lease_expires_at > ?').get(key, durable.id, now)) {
    return null;
  }
  const active = db.prepare('SELECT COUNT(*) AS count FROM worker_runs WHERE worker_id = ? AND finished_at IS NULL').get(profile.id);
  const slotBusy = db.prepare('SELECT 1 FROM worker_runs WHERE worker_id = ? AND slot = ? AND finished_at IS NULL').get(profile.id, requested.slot);
  if (Number(active?.count ?? 0) >= profile.maxConcurrency || slotBusy) return null;
  const assignment: WorkerAssignment = {
    workerId: profile.id,
    workerName: profile.name,
    workerRole: profile.role,
    workerRevision: profile.revision,
    slot: requested.slot,
    assignedAt: now,
    model: pin,
  };
  db.prepare(
    `INSERT INTO worker_runs
       (id, worker_id, task_id, scope_id, title, attempt_no, mode, status, slot, assignment_json, assigned_at, finished_at, receipt_json, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, NULL, NULL, NULL)`
  ).run(attempt.attemptId, profile.id, durable.id, durable.scopeId ?? 'main', durable.title, attempt.attemptNo, attempt.mode, requested.slot, JSON.stringify(assignment), now);
  return assignment;
}

/** Opens an unassigned attempt row (e.g. system-sandbox / sandboxCommand) protected by idx_worker_runs_open_task. */
export function openUnassignedAttemptInTx(
  db: DatabaseSync,
  task: TaskRecord,
  attempt: { attemptId: string; attemptNo: number; mode: TaskAttemptMode },
  now: string,
): void {
  db.prepare(
    `INSERT INTO worker_runs
       (id, worker_id, task_id, scope_id, title, attempt_no, mode, status, slot, assignment_json, assigned_at, finished_at, receipt_json, error_message)
     VALUES (?, NULL, ?, ?, ?, ?, ?, 'running', NULL, NULL, ?, NULL, NULL, NULL)`
  ).run(attempt.attemptId, task.id, task.scopeId ?? 'main', task.title, attempt.attemptNo, attempt.mode, now);
}

export function applyAttemptMutationInTx(
  db: DatabaseSync,
  current: TaskRecord,
  plan: TaskTransitionPlan,
  now: string,
): { resolvedAssignment?: WorkerAssignment | null; touchedAttemptId: string | null } {
  const m = plan.attemptMutation;
  if (m.kind === 'none') return { touchedAttemptId: null };
  if (m.kind === 'open') {
    const prepared: TaskRecord = {
      ...current,
      payloadJson: plan.payloadJson ?? current.payloadJson,
      sideEffect: plan.sideEffect ?? current.sideEffect,
    };
    if (m.assignment) {
      const actual = reserveWorkerAttemptInTx(db, current, prepared, m.assignment, {
        attemptId: m.attemptId,
        attemptNo: m.attemptNo,
        mode: m.mode,
      }, now);
      if (!actual) {
        throw new TaskTransitionError('WORKER_CLAIM_REJECTED', `Worker assignment rejected for task ${current.id}`);
      }
      return { resolvedAssignment: actual, touchedAttemptId: m.attemptId };
    }
    if (hasWorkerModelRequest(current) || hasWorkerModelRequest(prepared)) {
      throw new TaskTransitionError('WORKER_CLAIM_REJECTED', `Task ${current.id} requires a validated worker assignment`);
    }
    openUnassignedAttemptInTx(db, current, { attemptId: m.attemptId, attemptNo: m.attemptNo, mode: m.mode }, now);
    return { resolvedAssignment: null, touchedAttemptId: m.attemptId };
  }
  if (m.kind === 'update') {
    const res = db
      .prepare('UPDATE worker_runs SET status = ? WHERE id = ? AND task_id = ? AND finished_at IS NULL')
      .run(m.status, m.attemptId, current.id);
    if (Number(res.changes) !== 1) {
      throw new TaskTransitionError('STALE_ATTEMPT', `Attempt ${m.attemptId} is no longer open for task ${current.id}`);
    }
    return { touchedAttemptId: m.attemptId };
  }
  const receiptJson = m.receipt ? JSON.stringify(m.receipt) : null;
  const errorMessage = m.errorMessage ?? null;
  if (m.attemptId) {
    const res = db
      .prepare(
        `UPDATE worker_runs
         SET status = ?, finished_at = ?, receipt_json = COALESCE(?, receipt_json), error_message = COALESCE(?, error_message)
         WHERE task_id = ? AND id = ? AND finished_at IS NULL`
      )
      .run(m.status, now, receiptJson, errorMessage, current.id, m.attemptId);
    if (Number(res.changes) !== 1) {
      throw new TaskTransitionError('STALE_ATTEMPT', `Attempt ${m.attemptId} is no longer open for task ${current.id}`);
    }
    return { touchedAttemptId: m.attemptId };
  }
  const openBefore = getActiveAttemptInTx(db, current.id);
  db.prepare(
    `UPDATE worker_runs
     SET status = ?, finished_at = ?, receipt_json = COALESCE(?, receipt_json), error_message = COALESCE(?, error_message)
     WHERE task_id = ? AND finished_at IS NULL`
  ).run(m.status, now, receiptJson, errorMessage, current.id);
  return { touchedAttemptId: openBefore?.id ?? null };
}

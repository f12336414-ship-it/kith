import type { DatabaseSync } from 'node:sqlite';
import { hasWorkerModelRequest, type WorkerAssignment } from '../../contracts/worker-types.js';
import { reserveWorkerAttemptInTx } from './sqlite-worker-store.js';
import { sanitizeMemoryDelegationLineage, type MemoryDelegationLineage } from '../../contracts/memory-delegation-types.js';
import type { TaskRepo } from '../../contracts/ports.js';
import type { TaskRecord, TaskStatus, TaskReceipt, TaskHumanCheckReason } from '../../contracts/types.js';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import { mapTaskRow } from './sqlite-schema.js';
import { sliceMailGrantInTx } from './sqlite-mail-mandates.js';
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

export class SqliteTaskStore implements TaskRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly archived?: (scope: string, key: string) => TaskRecord | null,
    private readonly workspaceDir?: string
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
    const row = this.db
      .prepare(
        `${SELECT_TASKS}
         WHERE scope_id = ? AND idempotency_key = ?
           AND status IN ('queued', 'running', 'waiting_approval', 'needs_human_check', 'done')
         LIMIT 1`
      )
      .get(scopeId, key) as Record<string, unknown> | undefined;
    return row ? mapTaskRow(row) : this.archived?.(scopeId, key) ?? null;
  }

  claim(task: TaskRecord, assignment?: WorkerAssignment): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const durable=this.getById(task.id), now=new Date().toISOString();
      if (!durable || durable.status!=='queued' || durable.scopeId!==(task.scopeId??'main') || durable.kind!==task.kind) {this.db.exec('ROLLBACK');return false;}
      let actual: WorkerAssignment | null = null;
      if (assignment) {
        actual=reserveWorkerAttemptInTx(this.db,durable,task,assignment,now);
        if (!actual) {this.db.exec('ROLLBACK');return false;}
      } else if (hasWorkerModelRequest(durable)||hasWorkerModelRequest(task)) {this.db.exec('ROLLBACK');return false;}
      const changed=this.db.prepare(`UPDATE tasks SET status='running', human_check_reason=NULL, payload_json=?, side_effect=?, updated_at=?, worker_assignment_json=?
        WHERE id=? AND status='queued'`).run(task.payloadJson, task.sideEffect?1:0,now,actual?JSON.stringify(actual):null,task.id).changes===1;
      this.db.exec(changed?'COMMIT':'ROLLBACK');
      if(changed)task.workerAssignment=actual??undefined;
      return changed;
    }catch(err){this.db.exec('ROLLBACK');throw err;}
  }

  markSideEffect(id: string): void {
    this.db.prepare('UPDATE tasks SET side_effect = 1, effect_started = 1 WHERE id = ?').run(id);
  }

  finish(receipt: TaskReceipt, rawOutput?: string): void {
    if (!TERMINAL_STATUSES.has(receipt.status)) {
      throw new Error(`Invalid terminal receipt status: ${receipt.status}`);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task = this.getById(receipt.taskId);
      if (!task || task.status !== 'running' || task.receipt) throw new Error('Task no longer running');
      const scopedReceipt: TaskReceipt = { ...receipt, scopeId: task.scopeId };
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE tasks SET status = ?, human_check_reason = NULL, receipt_json = ?, updated_at = ?
           WHERE id = ? AND status = 'running' AND receipt_json IS NULL`
        )
        .run(receipt.status, JSON.stringify(scopedReceipt), now, task.id);
      if (Number(res.changes) !== 1) throw new Error('Task no longer running');
      enqueueTaskOutboxInTx(
        this.db,
        { ...task, status: receipt.status, receipt: scopedReceipt, updatedAt: now },
        'receipt',
        { workspaceDir: this.workspaceDir, rawOutput, occurredAt: receipt.finishedAt || now }
      );
      if (receipt.status === 'done' || receipt.status === 'failed') {
        this.db.prepare('INSERT INTO pending_task_deliveries (task_id, raw_output) VALUES (?, ?)')
          .run(task.id, receipt.artifactPath ? null : rawOutput ?? null);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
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
    const rows = this.db.prepare(SELECT_TASKS + ' ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapTaskRow);
  }

  listProgressTasks(): TaskRecord[] {
    return this.db.prepare(`${SELECT_TASKS}
      WHERE status IN ('queued','running','waiting_approval','needs_human_check') OR pending
      ORDER BY updated_at DESC`).all().map(mapTaskRow);
  }

  listActive(): TaskRecord[] {
    const rows = this.db
      .prepare(
        `${SELECT_TASKS}
         WHERE status IN ('queued', 'running', 'waiting_approval', 'needs_human_check')
         ORDER BY updated_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapTaskRow);
  }

  updateStatus(id: string, status: TaskStatus, receiptJson?: string, humanCheckReason?: TaskHumanCheckReason): void {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const current = this.getById(id);
      if (!current) {
        this.db.exec('ROLLBACK;');
        return;
      }
      if (TERMINAL_STATUSES.has(current.status)) {
        throw new Error(`Cannot overwrite terminal task ${id} (${current.status} -> ${status})`);
      }
      const protectReceipt = receiptJson !== undefined || status === 'done' || status === 'failed';
      if (protectReceipt && current.receipt) {
        throw new Error(`Cannot overwrite existing receipt on task ${id}`);
      }
      const now = new Date().toISOString();
      const reason = status === 'needs_human_check' ? (humanCheckReason ?? null) : null;
      const receiptGuard = protectReceipt ? ' AND receipt_json IS NULL' : '';
      const res = receiptJson !== undefined
        ? this.db
          .prepare(
            `UPDATE tasks SET status = ?, human_check_reason = ?, receipt_json = ?, updated_at = ?
             WHERE id = ? AND status NOT IN ('done', 'failed', 'cancelled')${receiptGuard}`
          )
          .run(status, reason, receiptJson, now, id)
        : this.db
          .prepare(
            `UPDATE tasks SET status = ?, human_check_reason = ?, updated_at = ?
             WHERE id = ? AND status NOT IN ('done', 'failed', 'cancelled')${receiptGuard}`
          )
          .run(status, reason, now, id);
      if (Number(res.changes) !== 1) throw new Error(`Task ${id} status update rejected`);
      const updated = this.getById(id);
      if (updated) {
        enqueueTaskOutboxInTx(this.db, updated, 'status', { workspaceDir: this.workspaceDir, occurredAt: now });
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  updateCheckpoint(id: string, checkpointJson: string): void {
    this.db
      .prepare('UPDATE tasks SET checkpoint_json = ?, updated_at = ? WHERE id = ?')
      .run(checkpointJson, new Date().toISOString(), id);
  }

  updateExecutionLineage(id: string, lineage: MemoryDelegationLineage | null): void {
    const clean = sanitizeMemoryDelegationLineage(lineage);
    this.db
      .prepare('UPDATE tasks SET execution_lineage_json = ?, updated_at = ? WHERE id = ?')
      .run(clean ? JSON.stringify(clean) : null, new Date().toISOString(), id);
  }
}

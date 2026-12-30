import type { DatabaseSync } from 'node:sqlite';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type {
  TaskVerificationEvidenceSource,
  TaskVerificationRecord,
  TaskVerificationRepo,
  TaskVerificationStatus,
} from '../../contracts/external-action-types.js';
import type { TaskTransitionPlan } from '../../contracts/task-lifecycle.js';
import type { TaskReceipt } from '../../contracts/types.js';
import { applyTaskTransitionInTx } from './sqlite-task-store.js';

function mapVerificationRow(r: Record<string, unknown>): TaskVerificationRecord {
  return {
    taskId: String(r.task_id),
    operationKey: String(r.operation_key || '__task__'),
    scopeId: String(r.scope_id),
    status: String(r.status) as TaskVerificationStatus,
    evidenceSource: String(r.evidence_source) as TaskVerificationEvidenceSource,
    evidenceRef: typeof r.evidence_ref === 'string' && r.evidence_ref ? r.evidence_ref : undefined,
    verifiedBy: typeof r.verified_by === 'string' && r.verified_by ? r.verified_by : undefined,
    note: typeof r.note === 'string' && r.note ? r.note : undefined,
    verifiedAt: typeof r.verified_at === 'string' && r.verified_at ? r.verified_at : undefined,
    updatedAt: String(r.updated_at),
  };
}

export function upsertTaskVerificationInTx(
  db: DatabaseSync,
  record: Omit<TaskVerificationRecord, 'updatedAt'>,
  now = new Date().toISOString(),
): TaskVerificationRecord {
  const opKey = record.operationKey.trim() || '__task__';
  const verifiedAt = record.status === 'pending' ? null : (record.verifiedAt ?? now);
  db.prepare(
    `INSERT INTO task_verifications
       (task_id, operation_key, scope_id, status, evidence_source, evidence_ref, verified_by, note, verified_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(task_id, operation_key) DO UPDATE SET
       scope_id = excluded.scope_id,
       status = excluded.status,
       evidence_source = excluded.evidence_source,
       evidence_ref = excluded.evidence_ref,
       verified_by = excluded.verified_by,
       note = excluded.note,
       verified_at = excluded.verified_at,
       updated_at = excluded.updated_at`
  ).run(
    record.taskId,
    opKey,
    record.scopeId,
    record.status,
    record.evidenceSource,
    record.evidenceRef ?? null,
    record.verifiedBy ?? null,
    record.note ?? null,
    verifiedAt,
    now,
  );
  return { ...record, operationKey: opKey, verifiedAt: verifiedAt ?? undefined, updatedAt: now };
}

function readTaskSlugAndSupersedes(row: Record<string, unknown>): { slug: string; isReadOnlyReconcile: boolean; supersedesTaskId?: string } {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(String(row.payload_json ?? '{}')) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
  } catch {}
  const trigger = (parsed.trigger && typeof parsed.trigger === 'object' && !Array.isArray(parsed.trigger))
    ? parsed.trigger as Record<string, unknown>
    : undefined;
  const slug = typeof parsed.project === 'string' && parsed.project.trim()
    ? parsed.project.trim()
    : (parseWorkstreamScopeSlug(typeof row.scope_id === 'string' ? row.scope_id : undefined) ?? '');
  const recoveryMode = typeof parsed.recoveryMode === 'string' ? parsed.recoveryMode : (typeof trigger?.recoveryMode === 'string' ? trigger.recoveryMode : undefined);
  const rawSup = typeof parsed.supersedesTaskId === 'string' ? parsed.supersedesTaskId : (typeof trigger?.supersedesTaskId === 'string' ? trigger.supersedesTaskId : undefined);
  let ceilingReadOnly = false;
  try {
    const ceil = JSON.parse(String(row.capability_json ?? 'null')) as { readOnly?: unknown } | null;
    ceilingReadOnly = ceil?.readOnly === true;
  } catch {}
  const isReadOnlyReconcile = String(row.kind) === 'workstream-reconcile' || ceilingReadOnly || recoveryMode === 'reconcile_readonly' || parsed.readOnly === true;
  return { slug, isReadOnlyReconcile, supersedesTaskId: rawSup?.trim() || undefined };
}

export function settleHumanCheckTasksInTx(
  db: DatabaseSync,
  input: { slug: string; taskIds: string[]; reason: string; releaseEventTaskIds?: string[] },
  now = new Date().toISOString(),
): string[] {
  const allow = new Set(input.taskIds.filter(Boolean));
  if (allow.size === 0) return [];
  const releaseSet = new Set(input.releaseEventTaskIds ?? []);
  const rows = db.prepare(
    `SELECT id, kind, scope_id, payload_json, capability_json, state_version, active_attempt_id, receipt_json
     FROM tasks WHERE status = 'needs_human_check'`
  ).all() as Array<Record<string, unknown>>;
  const findOpenAttempt = db.prepare(
    'SELECT id FROM worker_runs WHERE task_id = ? AND finished_at IS NULL ORDER BY attempt_no DESC, rowid DESC LIMIT 1'
  );
  const releaseEv = db.prepare(
    `UPDATE event_inbox SET status = 'queued', last_error = ?, settlement_reason = NULL, task_id = NULL, updated_at = ?
     WHERE task_id = ? AND status IN ('processing', 'needs_check')`
  );
  const cancelledIds: string[] = [];
  for (const row of rows) {
    const id = String(row.id);
    if (typeof row.receipt_json === 'string' && row.receipt_json) continue;
    const meta = readTaskSlugAndSupersedes(row);
    if (meta.slug !== input.slug) continue;
    const isIntermediate = meta.isReadOnlyReconcile && Boolean(meta.supersedesTaskId && allow.has(meta.supersedesTaskId));
    if (!allow.has(id) && !isIntermediate) continue;
    const scopeId = typeof row.scope_id === 'string' && row.scope_id ? row.scope_id : 'main';
    const openAttempt = findOpenAttempt.get(id) as { id?: unknown } | undefined;
    const openAttemptId = typeof openAttempt?.id === 'string' && openAttempt.id ? openAttempt.id : undefined;
    const receipt: TaskReceipt = {
      taskId: id,
      scopeId,
      status: 'cancelled',
      summary: input.reason,
      finishedAt: now,
    };
    const plan: TaskTransitionPlan = {
      expectedStatus: 'needs_human_check',
      expectedVersion: Number(row.state_version ?? 1),
      expectedActiveAttemptId: typeof row.active_attempt_id === 'string' && row.active_attempt_id ? row.active_attempt_id : null,
      nextStatus: 'cancelled',
      nextActiveAttemptId: null,
      humanCheckReason: null,
      receipt,
      outboxKind: 'status',
      attemptMutation: openAttemptId
        ? { kind: 'close', attemptId: openAttemptId, status: 'cancelled', receipt, errorMessage: input.reason }
        : { kind: 'none' },
    };
    applyTaskTransitionInTx(db, id, plan, now);
    cancelledIds.push(id);
    if (releaseSet.has(id)) {
      releaseEv.run('核验确认未生效，释放事件占用', now, id);
    }
  }
  return cancelledIds;
}

export class SqliteVerificationStore implements TaskVerificationRepo {
  constructor(private readonly db: DatabaseSync) {}

  upsert(record: Omit<TaskVerificationRecord, 'updatedAt'>): TaskVerificationRecord {
    return upsertTaskVerificationInTx(this.db, record);
  }

  listByTask(taskId: string): TaskVerificationRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM task_verifications WHERE task_id = ? ORDER BY updated_at DESC, operation_key ASC'
    ).all(taskId) as Array<Record<string, unknown>>;
    return rows.map(mapVerificationRow);
  }

  listPendingByScope(scopeId: string): TaskVerificationRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM task_verifications WHERE scope_id = ? AND status = 'pending' ORDER BY updated_at DESC"
    ).all(scopeId) as Array<Record<string, unknown>>;
    return rows.map(mapVerificationRow);
  }
}

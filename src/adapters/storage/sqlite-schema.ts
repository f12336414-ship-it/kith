import { workstreamScopeId } from '../../contracts/context-types.js';
import { sanitizeMemoryDelegationLineage, type MemoryDelegationLineage } from '../../contracts/memory-delegation-types.js';
import type {
  LessonKind,
  LessonRecord,
  LessonStatus,
  TaskHumanCheckReason,
  TaskQueueProfile,
  TaskReceipt,
  TaskRecord,
  TaskStatus,
} from '../../contracts/types.js';
import type { TaskCapabilityCeiling, TaskTrustedOrigin } from '../../contracts/task-control-types.js';

const HUMAN_CHECK_REASONS = new Set<TaskHumanCheckReason>([
  'approval_interrupted',
  'crash_interrupted',
  'model_review',
  'receipt_unavailable',
]);

export function storedTaskScope(projectSlug: (name: string) => string, project: unknown, linkedSlug?: unknown): string {
  for (const value of [project, linkedSlug]) {
    if (typeof value !== 'string' || !value.trim() || /[\\/]/.test(value) || /^\.md$/i.test(value.trim())) continue;
    return workstreamScopeId(projectSlug(value));
  }
  return 'main';
}

export function mapTaskRow(row: Record<string, unknown>): TaskRecord {
  const receiptJson = typeof row.receipt_json === 'string' ? row.receipt_json : undefined;
  const rawReason = typeof row.human_check_reason === 'string' ? row.human_check_reason : undefined;
  const humanCheckReason = rawReason && HUMAN_CHECK_REASONS.has(rawReason as TaskHumanCheckReason)
    ? (rawReason as TaskHumanCheckReason)
    : undefined;
  let capabilityCeiling: TaskCapabilityCeiling | undefined;
  if (typeof row.capability_json === 'string' && row.capability_json) {
    try { capabilityCeiling = JSON.parse(row.capability_json) as TaskCapabilityCeiling; } catch {}
  }
  let executionLineage: MemoryDelegationLineage | undefined;
  if (typeof row.execution_lineage_json === 'string' && row.execution_lineage_json) {
    try {
      executionLineage = sanitizeMemoryDelegationLineage(JSON.parse(row.execution_lineage_json) as MemoryDelegationLineage);
    } catch {}
  }
  return {
    id: String(row.id),
    workerAssignment: typeof row.worker_assignment_json === 'string' ? JSON.parse(row.worker_assignment_json) : undefined,
    scopeId: String(row.scope_id ?? 'main'),
    deliveryStatus: receiptJson ? (row.pending ? 'pending' : 'delivered') : undefined,
    kind: String(row.kind),
    title: String(row.title),
    queueProfile: String(row.queue_profile) as TaskQueueProfile,
    status: String(row.status) as TaskStatus,
    stateVersion: row.state_version !== undefined && row.state_version !== null ? Number(row.state_version) : 1,
    activeAttemptId: typeof row.active_attempt_id === 'string' && row.active_attempt_id ? row.active_attempt_id : undefined,
    attemptSeq: row.attempt_seq !== undefined && row.attempt_seq !== null ? Number(row.attempt_seq) : 0,
    humanCheckReason,
    idempotencyKey: String(row.idempotency_key),
    effectStarted: Number(row.effect_started) === 1,
    sideEffect: Number(row.side_effect) === 1,
    payloadJson: String(row.payload_json),
    resourceKeys: typeof row.resource_keys_json === 'string'
      ? (JSON.parse(row.resource_keys_json) as string[])
      : undefined,
    checkpointJson: typeof row.checkpoint_json === 'string' ? row.checkpoint_json : undefined,
    receipt: receiptJson ? (JSON.parse(receiptJson) as TaskReceipt) : undefined,
    originKind: typeof row.origin_kind === 'string' && row.origin_kind ? (row.origin_kind as TaskTrustedOrigin) : undefined,
    originMessageId: typeof row.origin_message_id === 'string' && row.origin_message_id ? row.origin_message_id : undefined,
    parentTaskId: typeof row.parent_task_id === 'string' && row.parent_task_id ? row.parent_task_id : undefined,
    stopGeneration: row.stop_generation !== undefined && row.stop_generation !== null ? Number(row.stop_generation) : 0,
    capabilityCeiling,
    ...(executionLineage ? { executionLineage } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapLessonRow(row: Record<string, unknown>): LessonRecord {
  const kind: LessonKind = row.kind === 'invariant' || row.kind === 'antipattern' ? row.kind : 'playbook';
  const status: LessonStatus = row.status === 'trial' || row.status === 'retired' ? row.status : 'verified';
  return {
    id: String(row.id),
    scope: String(row.scope),
    kind,
    status,
    niche: typeof row.niche === 'string' && row.niche.trim() ? row.niche.trim() : 'default',
    avoidWhen: typeof row.avoid_when === 'string' && row.avoid_when ? row.avoid_when : undefined,
    summary: String(row.summary),
    detail: String(row.detail),
    sourceTaskId: typeof row.source_task_id === 'string' ? row.source_task_id : undefined,
    hitCount: Number(row.hit_count),
    trials: Number(row.trials ?? 0),
    wins: Number(row.wins ?? 0),
    fails: Number(row.fails ?? 0),
    pinned: Number(row.pinned ?? 0) === 1,
    lastOutcomeAt: typeof row.last_outcome_at === 'string' && row.last_outcome_at ? row.last_outcome_at : undefined,
    supersededBy: typeof row.superseded_by === 'string' ? row.superseded_by : undefined,
    version: row.version !== undefined && row.version !== null ? Number(row.version) : 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  artifact_path TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  queue_profile TEXT NOT NULL DEFAULT 'workspace',
  status TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  side_effect INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  resource_keys_json TEXT,
  checkpoint_json TEXT,
  receipt_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_active_idem
  ON tasks(idempotency_key)
  WHERE status IN ('queued', 'running', 'waiting_approval', 'needs_human_check', 'done');
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  title TEXT NOT NULL,
  raw_input_json TEXT,
  status TEXT NOT NULL,
  decision_reason TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS resource_locks (
  resource_key TEXT PRIMARY KEY,
  owner_task_id TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  acquired_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seen_signals (
  signal_key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  cursor_value TEXT,
  salience INTEGER NOT NULL DEFAULT 0,
  wake_when TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lessons (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail TEXT NOT NULL,
  source_task_id TEXT,
  hit_count INTEGER NOT NULL DEFAULT 1,
  superseded_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope, summary)
);
CREATE INDEX IF NOT EXISTS idx_lessons_scope ON lessons(scope, hit_count DESC);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY,
  lane TEXT NOT NULL,
  task_id TEXT,
  connection_id TEXT,
  engine TEXT NOT NULL,
  model TEXT,
  billing_mode TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 1,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_ledger(created_at DESC);

CREATE TABLE IF NOT EXISTS evolution_runs (
  id TEXT PRIMARY KEY,
  tier TEXT NOT NULL,
  branch_name TEXT,
  summary TEXT NOT NULL,
  diff_summary TEXT,
  checks_passed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  stable_commit TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workstreams (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  autonomy TEXT NOT NULL DEFAULT 'full',
  wait_for TEXT,
  wait_reason TEXT,
  monitor TEXT,
  monitor_interval_sec INTEGER NOT NULL DEFAULT 300,
  monitor_network INTEGER NOT NULL DEFAULT 0,
  max_turns_per_burst INTEGER NOT NULL DEFAULT 8,
  platforms_json TEXT NOT NULL DEFAULT '[]',
  cadence TEXT NOT NULL DEFAULT '',
  artifact_dir TEXT,
  skill_ids_json TEXT NOT NULL DEFAULT '[]',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workstream_runs (
  workstream_slug TEXT NOT NULL,
  task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workstream_slug, task_id)
);
CREATE INDEX IF NOT EXISTS idx_workstream_runs_slug
  ON workstream_runs(workstream_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workstream_runs_task
  ON workstream_runs(task_id);
`;

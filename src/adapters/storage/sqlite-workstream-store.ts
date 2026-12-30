import { randomUUID } from 'node:crypto';
import { SELECT_TASKS } from './sqlite-task-store.js';
import { mapTaskRow } from './sqlite-schema.js';
import { workstreamScopeId } from '../../contracts/context-types.js';
import type { DatabaseSync } from 'node:sqlite';
import type { CircuitReason, WorkstreamCircuitRecord, WorkstreamMetaRow, WorkstreamRepo } from '../../contracts/ports.js';

function cleanWaitFor(raw?: string | null): string | null {
  const s = (raw ?? '').trim().replace(/[\r\n]+/g, ' ');
  return !s || s === 'circuit_open' ? null : s;
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function mapWorkstreamRow(r: Record<string, unknown>): WorkstreamMetaRow {
  return {
    slug: String(r.slug),
    workId: typeof r.work_id === 'string' && r.work_id ? r.work_id : undefined,
    title: String(r.title),
    status: String(r.status),
    autonomy: String(r.autonomy),
    controlRevision: Number(r.control_revision ?? 1),
    bodyRevision: typeof r.body_revision === 'string' && r.body_revision ? r.body_revision : undefined,
    waitFor: cleanWaitFor(typeof r.wait_for === 'string' ? r.wait_for : undefined) ?? undefined,
    waitReason: typeof r.wait_reason === 'string' && r.wait_reason ? r.wait_reason : undefined,
    monitor: typeof r.monitor === 'string' && r.monitor ? r.monitor : undefined,
    monitorIntervalSec: Number(r.monitor_interval_sec ?? 300),
    monitorNetwork: Number(r.monitor_network ?? 0) === 1,
    maxTurnsPerBurst: Number(r.max_turns_per_burst ?? 8),
    platforms: parseStringArray(r.platforms_json),
    browserProfile: typeof r.browser_profile === 'string' ? r.browser_profile : undefined,
    cadence: String(r.cadence ?? ''),
    artifactDir: typeof r.artifact_dir === 'string' && r.artifact_dir ? r.artifact_dir : undefined,
    skillIds: parseStringArray(r.skill_ids_json),
    keywords: parseStringArray(r.keywords_json),
    updatedAt: String(r.updated_at),
  };
}

export function updateWorkstreamControlInTx(
  db: DatabaseSync,
  slug: string,
  patch: Partial<Pick<WorkstreamMetaRow, 'status' | 'autonomy' | 'waitFor' | 'waitReason' | 'browserProfile' | 'platforms' | 'bodyRevision'>>,
  now = new Date().toISOString()
): number {
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  let bumpsControl = false;
  const push = (col: string, val: string | number | null, bump = true) => {
    sets.push(`${col} = ?`);
    params.push(val);
    if (bump) bumpsControl = true;
  };
  if (patch.status !== undefined) push('status', patch.status);
  if (patch.autonomy !== undefined) push('autonomy', patch.autonomy);
  if (patch.waitFor !== undefined) {
    const cleaned = cleanWaitFor(patch.waitFor);
    push('wait_for', cleaned);
    if (patch.waitFor.trim() === 'circuit_open' && patch.waitReason === undefined) {
      push('wait_reason', null);
    }
  }
  if (patch.waitReason !== undefined) {
    const ignoreCircuitReason = patch.waitFor !== undefined && patch.waitFor.trim() === 'circuit_open';
    push('wait_reason', ignoreCircuitReason ? null : (patch.waitReason || null));
  }
  if (patch.browserProfile !== undefined) push('browser_profile', patch.browserProfile || null);
  if (patch.platforms !== undefined) push('platforms_json', JSON.stringify(patch.platforms));
  if (patch.bodyRevision !== undefined) push('body_revision', patch.bodyRevision || null, false);
  if (sets.length === 0) return 0;
  if (bumpsControl) sets.push('control_revision = control_revision + 1');
  sets.push('updated_at = ?');
  params.push(now, slug);
  const res = db.prepare(`UPDATE workstreams SET ${sets.join(', ')} WHERE lower(slug) = lower(?)`).run(...params);
  return Number(res.changes);
}

export class SqliteWorkstreamStore implements WorkstreamRepo {
  constructor(private readonly db: DatabaseSync) {}

  upsert(row: WorkstreamMetaRow): void {
    // Only initialize control fields when the workstream does not yet exist; content sync never overrides SQLite control fields.
    this.upsertRow(row, false);
  }

  upsertContent(row: WorkstreamMetaRow): void {
    this.upsertRow(row, true);
  }

  private upsertRow(row: WorkstreamMetaRow, contentOnly: boolean): void {
    const workId = row.workId?.trim() || `work_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO workstreams (
           slug, work_id, title, status, autonomy, wait_for, wait_reason, monitor,
           monitor_interval_sec, monitor_network, max_turns_per_burst,
           platforms_json, browser_profile, cadence, artifact_dir, skill_ids_json, keywords_json,
           control_revision, body_revision, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           title = excluded.title,
           ${contentOnly ? '' : ''}max_turns_per_burst = excluded.max_turns_per_burst,
           platforms_json = CASE WHEN workstreams.platforms_json = '[]' THEN excluded.platforms_json ELSE workstreams.platforms_json END,
           cadence = excluded.cadence,
           artifact_dir = excluded.artifact_dir,
           skill_ids_json = excluded.skill_ids_json,
           keywords_json = excluded.keywords_json,
           body_revision = COALESCE(excluded.body_revision, workstreams.body_revision),
           updated_at = excluded.updated_at`
      )
      .run(
        row.slug,
        workId,
        row.title,
        row.status,
        row.autonomy,
        cleanWaitFor(row.waitFor),
        row.waitFor === 'circuit_open' ? null : (row.waitReason ?? null),
        row.monitor ?? null,
        row.monitorIntervalSec,
        row.monitorNetwork ? 1 : 0,
        row.maxTurnsPerBurst,
        JSON.stringify(row.platforms),
        row.browserProfile ?? null,
        row.cadence,
        row.artifactDir ?? null,
        JSON.stringify(row.skillIds),
        JSON.stringify(row.keywords),
        row.bodyRevision ?? null,
        row.updatedAt
      );
  }

  updateControl(
    slug: string,
    patch: Partial<Pick<WorkstreamMetaRow, 'status' | 'autonomy' | 'waitFor' | 'waitReason' | 'browserProfile' | 'platforms' | 'bodyRevision'>>
  ): WorkstreamMetaRow | null {
    updateWorkstreamControlInTx(this.db, slug, patch);
    return this.getBySlug(slug);
  }

  getBySlug(slug: string): WorkstreamMetaRow | null {
    const row = this.db.prepare('SELECT * FROM workstreams WHERE lower(slug) = lower(?)').get(slug) as Record<string, unknown> | undefined;
    return row ? mapWorkstreamRow(row) : null;
  }

  list(): WorkstreamMetaRow[] {
    const rows = this.db.prepare('SELECT * FROM workstreams ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map(mapWorkstreamRow);
  }

  findSlugByTaskId(taskId: string): string | null {
    const row = this.db
      .prepare('SELECT workstream_slug FROM workstream_runs WHERE task_id = ? LIMIT 1')
      .get(taskId) as Record<string, unknown> | undefined;
    return typeof row?.workstream_slug === 'string' ? row.workstream_slug : null;
  }

  recentRuns(slug: string, limit: number) {
    return this.db.prepare(SELECT_TASKS + " WHERE scope_id = ? AND kind != 'system-sandbox' ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(workstreamScopeId(slug), limit).map(mapTaskRow);
  }

  runSummary(slug: string) {
    const scope = workstreamScopeId(slug);
    const counts = this.db.prepare(`SELECT count(*) AS total,
      count(*) FILTER (WHERE kind = 'workstream-step') AS goal_total,
      count(*) FILTER (WHERE kind = 'workstream-step' AND status = 'done' AND receipt_json IS NOT NULL
        AND json_extract(receipt_json, '$.status') = 'done'
        AND (json_extract(receipt_json, '$.reportedOutcome.status') = 'completed'
          OR (json_type(payload_json, '$.executionSlice') IS NULL AND json_type(receipt_json, '$.reportedOutcome') IS NULL))) AS goal_completed,
      count(*) FILTER (WHERE status IN ('queued','running','waiting_approval','needs_human_check')) AS active,
      count(*) FILTER (WHERE status IN ('queued','running')) AS running,
      count(*) FILTER (WHERE status = 'failed') AS failed FROM tasks WHERE scope_id = ? AND kind != 'system-sandbox'`).get(scope)!;
    const paths = this.db.prepare(`SELECT json_extract(receipt_json, '$.artifactPath') AS path FROM tasks
      WHERE scope_id = ? AND kind != 'system-sandbox' AND path IS NOT NULL ORDER BY updated_at DESC, rowid DESC LIMIT 30`).all(scope);
    return {
      total: Number(counts.total), goalTotal: Number(counts.goal_total), goalCompleted: Number(counts.goal_completed), failed: Number(counts.failed), active: Number(counts.active), running: Boolean(counts.running),
      recent: this.recentRuns(slug, 15), artifactPaths: paths.map(row => String(row.path)),
    };
  }

  nextRunIndex(slug: string): number {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.prepare('UPDATE workstreams SET run_seq = run_seq + 1 WHERE lower(slug) = lower(?)').run(slug);
      const row = this.db.prepare('SELECT run_seq FROM workstreams WHERE lower(slug) = lower(?)').get(slug) as { run_seq?: unknown } | undefined;
      this.db.exec('COMMIT;');
      return Math.max(1, Number(row?.run_seq ?? 1));
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  getRunSeq(slug: string): number {
    const row = this.db.prepare('SELECT run_seq FROM workstreams WHERE lower(slug) = lower(?)').get(slug) as { run_seq?: unknown } | undefined;
    return Number(row?.run_seq ?? 0);
  }

  getCircuit(slug: string): WorkstreamCircuitRecord | null {
    const row = this.db
      .prepare('SELECT task_id, reason, detail, opened_at FROM workstream_circuits WHERE lower(slug) = lower(?)')
      .get(slug) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      taskId: String(row.task_id),
      reason: String(row.reason) as CircuitReason,
      ...(typeof row.detail === 'string' && row.detail ? { detail: row.detail } : {}),
      ...(typeof row.opened_at === 'string' && row.opened_at ? { openedAt: row.opened_at } : {}),
    };
  }

  delete(slug: string): boolean {
    const res = this.db.prepare('DELETE FROM workstreams WHERE lower(slug) = lower(?)').run(slug);
    return Number(res.changes) > 0;
  }
}

import { SELECT_TASKS } from './sqlite-task-store.js';
import { mapTaskRow } from './sqlite-schema.js';
import { workstreamScopeId } from '../../contracts/context-types.js';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkstreamMetaRow, WorkstreamRepo } from '../../contracts/ports.js';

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
    title: String(r.title),
    status: String(r.status),
    autonomy: String(r.autonomy),
    waitFor: typeof r.wait_for === 'string' && r.wait_for ? r.wait_for : undefined,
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

export class SqliteWorkstreamStore implements WorkstreamRepo {
  constructor(private readonly db: DatabaseSync) {}

  upsert(row: WorkstreamMetaRow): void {
    this.db
      .prepare(
        `INSERT INTO workstreams (
           slug, title, status, autonomy, wait_for, wait_reason, monitor,
           monitor_interval_sec, monitor_network, max_turns_per_burst,
           platforms_json, browser_profile, cadence, artifact_dir, skill_ids_json, keywords_json, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           title = excluded.title,
           status = excluded.status,
           autonomy = excluded.autonomy,
           wait_for = excluded.wait_for,
           wait_reason = excluded.wait_reason,
           monitor = excluded.monitor,
           monitor_interval_sec = excluded.monitor_interval_sec,
           monitor_network = excluded.monitor_network,
           max_turns_per_burst = excluded.max_turns_per_burst,
           platforms_json = excluded.platforms_json,
           browser_profile = excluded.browser_profile,
           cadence = excluded.cadence,
           artifact_dir = excluded.artifact_dir,
           skill_ids_json = excluded.skill_ids_json,
           keywords_json = excluded.keywords_json,
           updated_at = excluded.updated_at`
      )
      .run(
        row.slug,
        row.title,
        row.status,
        row.autonomy,
        row.waitFor ?? null,
        row.waitReason ?? null,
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
        row.updatedAt
      );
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
    return this.db.prepare(SELECT_TASKS + " WHERE scope_id = ? AND kind != 'system-sandbox' ORDER BY updated_at DESC, rowid DESC LIMIT ?")
      .all(workstreamScopeId(slug), limit).map(mapTaskRow);
  }

  runSummary(slug: string) {
    const scope = workstreamScopeId(slug);
    const counts = this.db.prepare(`SELECT count(*) AS total,
      count(*) FILTER (WHERE status IN ('queued','running','waiting_approval','needs_human_check')) AS active,
      count(*) FILTER (WHERE status IN ('queued','running')) AS running,
      count(*) FILTER (WHERE status = 'failed') AS failed FROM tasks WHERE scope_id = ? AND kind != 'system-sandbox'`).get(scope)!;
    const paths = this.db.prepare(`SELECT json_extract(receipt_json, '$.artifactPath') AS path FROM tasks
      WHERE scope_id = ? AND kind != 'system-sandbox' AND path IS NOT NULL ORDER BY updated_at DESC, rowid DESC LIMIT 30`).all(scope);
    return {
      total: Number(counts.total), failed: Number(counts.failed), active: Number(counts.active), running: Boolean(counts.running),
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

  delete(slug: string): boolean {
    const res = this.db.prepare('DELETE FROM workstreams WHERE lower(slug) = lower(?)').run(slug);
    return Number(res.changes) > 0;
  }
}

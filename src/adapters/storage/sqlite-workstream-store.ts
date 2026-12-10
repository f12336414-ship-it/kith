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
           platforms_json, cadence, artifact_dir, skill_ids_json, keywords_json, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

  linkTask(slug: string, taskId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO workstream_runs (workstream_slug, task_id, created_at) VALUES (?, ?, ?)')
      .run(slug.trim().toLowerCase(), taskId, new Date().toISOString());
  }

  findSlugByTaskId(taskId: string): string | null {
    const row = this.db
      .prepare('SELECT workstream_slug FROM workstream_runs WHERE task_id = ? LIMIT 1')
      .get(taskId) as Record<string, unknown> | undefined;
    return typeof row?.workstream_slug === 'string' ? row.workstream_slug : null;
  }

  listTaskIds(slug: string, limit = 100): string[] {
    const rows = this.db
      .prepare('SELECT task_id FROM workstream_runs WHERE workstream_slug = ? ORDER BY created_at DESC LIMIT ?')
      .all(slug.trim().toLowerCase(), limit) as Array<Record<string, unknown>>;
    return rows.map((r) => String(r.task_id));
  }

  listTaskIdsBySlug(): Map<string, string[]> {
    const rows = this.db
      .prepare('SELECT workstream_slug, task_id FROM workstream_runs ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
    const map = new Map<string, string[]>();
    for (const r of rows) {
      const slug = String(r.workstream_slug).toLowerCase();
      const list = map.get(slug) ?? [];
      list.push(String(r.task_id));
      map.set(slug, list);
    }
    return map;
  }

  delete(slug: string): boolean {
    this.db.prepare('DELETE FROM workstream_runs WHERE lower(workstream_slug) = lower(?)').run(slug);
    const res = this.db.prepare('DELETE FROM workstreams WHERE lower(slug) = lower(?)').run(slug);
    return Number(res.changes) > 0;
  }
}

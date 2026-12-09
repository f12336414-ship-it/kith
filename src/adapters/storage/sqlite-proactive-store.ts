import type { DatabaseSync } from 'node:sqlite';
import type { EvolutionRepo, ProactiveRepo } from '../../contracts/ports.js';
import type {
  EvolutionRunRecord,
  EvolutionStatus,
  EvolutionTier,
  ProactiveStateRecord,
} from '../../contracts/runtime-types.js';

function mapEvolution(r: Record<string, unknown>): EvolutionRunRecord {
  return {
    id: String(r.id),
    tier: String(r.tier) as EvolutionTier,
    branchName: typeof r.branch_name === 'string' ? r.branch_name : undefined,
    summary: String(r.summary),
    checksPassed: Number(r.checks_passed) === 1,
    status: String(r.status) as EvolutionStatus,
    stableCommit: typeof r.stable_commit === 'string' ? r.stable_commit : undefined,
    diffSummary: typeof r.diff_summary === 'string' ? r.diff_summary : undefined,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export class SqliteProactiveStore implements ProactiveRepo, EvolutionRepo {
  constructor(private readonly db: DatabaseSync) {
    try {
      this.db.exec('ALTER TABLE evolution_runs ADD COLUMN diff_summary TEXT;');
    } catch {
      // Column already exists.
    }
  }

  recordSignalIfNew(signalKey: string, source: string, cursorValue?: string): boolean {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT cursor_value FROM seen_signals WHERE signal_key = ?')
      .get(signalKey) as Record<string, unknown> | undefined;
    if (existing) {
      if (cursorValue !== undefined && existing.cursor_value !== cursorValue) {
        this.db
          .prepare('UPDATE seen_signals SET cursor_value = ?, updated_at = ? WHERE signal_key = ?')
          .run(cursorValue, now, signalKey);
        return true;
      }
      return false;
    }
    this.db
      .prepare('INSERT INTO seen_signals (signal_key, source, cursor_value, salience, updated_at) VALUES (?, ?, ?, 0, ?)')
      .run(signalKey, source, cursorValue ?? null, now);
    return true;
  }

  addSalience(topicKey: string, delta: number): number {
    const now = new Date().toISOString();
    const key = `topic:${topicKey}`;
    const existing = this.db
      .prepare('SELECT salience FROM seen_signals WHERE signal_key = ?')
      .get(key) as Record<string, unknown> | undefined;
    const next = Math.max(0, (existing ? Number(existing.salience) : 0) + delta);
    this.db
      .prepare(
        `INSERT INTO seen_signals (signal_key, source, salience, updated_at)
         VALUES (?, 'topic', ?, ?)
         ON CONFLICT(signal_key) DO UPDATE SET salience = excluded.salience, updated_at = excluded.updated_at`
      )
      .run(key, next, now);
    return next;
  }

  getTopicState(topicKey: string): ProactiveStateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM seen_signals WHERE signal_key = ?')
      .get(`topic:${topicKey}`) as Record<string, unknown> | undefined;
    return row ? this.mapSignal(row) : null;
  }

  listTopics(): ProactiveStateRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM seen_signals WHERE signal_key LIKE 'topic:%' ORDER BY salience DESC, updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSignal(r));
  }

  setWakeWhen(topicKey: string, note: string, wakeAtIso: string): void {
    const now = new Date().toISOString();
    const key = `topic:${topicKey}`;
    const payload = JSON.stringify({ note, wakeAtIso });
    this.db
      .prepare(
        `INSERT INTO seen_signals (signal_key, source, salience, wake_when, updated_at)
         VALUES (?, 'topic', 0, ?, ?)
         ON CONFLICT(signal_key) DO UPDATE SET wake_when = excluded.wake_when, updated_at = excluded.updated_at`
      )
      .run(key, payload, now);
  }

  listDueWakeups(nowIso: string): Array<{ topicKey: string; note: string; wakeAtIso: string }> {
    const rows = this.db
      .prepare("SELECT signal_key, wake_when FROM seen_signals WHERE signal_key LIKE 'topic:%' AND wake_when IS NOT NULL")
      .all() as Array<Record<string, unknown>>;
    const due: Array<{ topicKey: string; note: string; wakeAtIso: string }> = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(String(r.wake_when)) as { note: string; wakeAtIso: string };
        if (parsed.wakeAtIso <= nowIso) {
          due.push({ topicKey: String(r.signal_key).replace(/^topic:/, ''), note: parsed.note, wakeAtIso: parsed.wakeAtIso });
        }
      } catch {
        // Ignore malformed wakeup JSON.
      }
    }
    return due;
  }

  clearWakeWhen(topicKey: string): void {
    this.db.prepare('UPDATE seen_signals SET wake_when = NULL WHERE signal_key = ?').run(`topic:${topicKey}`);
  }

  create(run: EvolutionRunRecord): void {
    this.db
      .prepare(
        `INSERT INTO evolution_runs (id, tier, branch_name, summary, checks_passed, status, stable_commit, diff_summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.tier,
        run.branchName ?? null,
        run.summary,
        run.checksPassed ? 1 : 0,
        run.status,
        run.stableCommit ?? null,
        run.diffSummary ?? null,
        run.createdAt,
        run.updatedAt
      );
  }

  getById(id: string): EvolutionRunRecord | null {
    const row = this.db.prepare('SELECT * FROM evolution_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapEvolution(row) : null;
  }

  list(limit = 50): EvolutionRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM evolution_runs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapEvolution);
  }

  update(
    id: string,
    patch: Partial<Pick<EvolutionRunRecord, 'status' | 'checksPassed' | 'stableCommit' | 'diffSummary'>>
  ): EvolutionRunRecord | null {
    const cur = this.getById(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE evolution_runs
         SET status = ?, checks_passed = ?, stable_commit = ?, diff_summary = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? cur.status,
        (patch.checksPassed ?? cur.checksPassed) ? 1 : 0,
        patch.stableCommit ?? cur.stableCommit ?? null,
        patch.diffSummary ?? cur.diffSummary ?? null,
        new Date().toISOString(),
        id
      );
    return this.getById(id);
  }

  private mapSignal(r: Record<string, unknown>): ProactiveStateRecord {
    return {
      signalKey: String(r.signal_key),
      source: String(r.source),
      cursorValue: typeof r.cursor_value === 'string' ? r.cursor_value : undefined,
      salience: Number(r.salience),
      wakeWhen: typeof r.wake_when === 'string' ? r.wake_when : undefined,
      updatedAt: String(r.updated_at),
    };
  }
}

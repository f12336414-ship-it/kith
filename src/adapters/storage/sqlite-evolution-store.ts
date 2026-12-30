import type { DatabaseSync } from 'node:sqlite';
import type { EvolutionRepo } from '../../contracts/ports.js';
import type { EvolutionRunRecord, EvolutionStatus, EvolutionTier } from '../../contracts/runtime-types.js';

function mapEvolution(r: Record<string, unknown>): EvolutionRunRecord {
  return {
    id: String(r.id),
    tier: String(r.tier) as EvolutionTier,
    branchName: typeof r.branch_name === 'string' ? r.branch_name : undefined,
    summary: String(r.summary),
    checksPassed: Number(r.checks_passed) === 1,
    status: String(r.status) as EvolutionStatus,
    verifiedCommit: typeof r.verified_commit === 'string' ? r.verified_commit : undefined,
    stableCommit: typeof r.stable_commit === 'string' ? r.stable_commit : undefined,
    diffSummary: typeof r.diff_summary === 'string' ? r.diff_summary : undefined,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export class SqliteEvolutionStore implements EvolutionRepo {
  constructor(private readonly db: DatabaseSync) {}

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
    patch: Partial<Pick<EvolutionRunRecord, 'status' | 'checksPassed' | 'stableCommit' | 'verifiedCommit' | 'diffSummary'>>
  ): EvolutionRunRecord | null {
    const cur = this.getById(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE evolution_runs
         SET status = ?, checks_passed = ?, stable_commit = ?, verified_commit = ?, diff_summary = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? cur.status,
        (patch.checksPassed ?? cur.checksPassed) ? 1 : 0,
        patch.stableCommit ?? cur.stableCommit ?? null,
        patch.verifiedCommit ?? cur.verifiedCommit ?? null,
        patch.diffSummary ?? cur.diffSummary ?? null,
        new Date().toISOString(),
        id
      );
    return this.getById(id);
  }
}

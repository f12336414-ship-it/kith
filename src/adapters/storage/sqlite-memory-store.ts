import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryIndexRepo } from '../../contracts/ports.js';
import type { LessonKind, LessonRecord, LessonStatus, LessonUpsertInput, MemorySearchHit } from '../../contracts/types.js';
import { mapLessonRow, toFtsQuery } from './sqlite-schema.js';

function normalizeKind(raw: unknown): LessonKind {
  return raw === 'invariant' || raw === 'antipattern' ? raw : 'playbook';
}

function normalizeStatus(raw: unknown): LessonStatus {
  return raw === 'trial' || raw === 'retired' ? raw : 'verified';
}

function normalizeNiche(raw?: string): string {
  const clean = (raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean ? clean.slice(0, 40) : 'default';
}

export class SqliteMemoryStore implements MemoryIndexRepo {
  constructor(private readonly db: DatabaseSync) {}

  rebuild(
    documents: Array<{ path: string; title: string; content: string }>,
    lessons: Array<LessonUpsertInput & { hitCount: number; trials?: number; wins?: number; fails?: number; lastOutcomeAt?: string }>
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM memory_docs; DELETE FROM memory_fts;');
      for (const doc of documents) this.upsertDocument(doc.path, doc.title, doc.content);
      const key = (l: LessonUpsertInput) => JSON.stringify([l.scope, l.summary]);
      const existing = new Map(this.listLessons().map((item) => [key(item), item]));
      const syncStats = this.db.prepare(
        `UPDATE lessons SET hit_count = ?, source_task_id = ?, kind = ?, status = ?, niche = ?, avoid_when = ?,
         trials = ?, wins = ?, fails = ?, pinned = ?, last_outcome_at = ? WHERE id = ?`
      );
      for (const lesson of lessons) {
        const prev = existing.get(key(lesson));
        existing.delete(key(lesson));
        const kind = normalizeKind(lesson.kind);
        const status = normalizeStatus(lesson.status ?? 'verified');
        const niche = normalizeNiche(lesson.niche);
        const avoidWhen = lesson.avoidWhen?.trim() || undefined;
        const trials = lesson.trials ?? 0;
        const wins = lesson.wins ?? 0;
        const fails = lesson.fails ?? 0;
        const pinned = Boolean(lesson.pinned);
        const lastOutcomeAt = lesson.lastOutcomeAt;
        if (prev && !prev.supersededBy && prev.hitCount === lesson.hitCount && prev.detail === lesson.detail &&
          prev.sourceTaskId === lesson.sourceTaskId && prev.kind === kind && prev.status === status &&
          prev.niche === niche && prev.avoidWhen === avoidWhen && prev.trials === trials &&
          prev.wins === wins && prev.fails === fails && prev.pinned === pinned && prev.lastOutcomeAt === lastOutcomeAt) {
          continue;
        }
        const row = this.upsertLesson(lesson);
        syncStats.run(
          lesson.hitCount, lesson.sourceTaskId ?? null, kind, status, niche, avoidWhen ?? null,
          trials, wins, fails, pinned ? 1 : 0, lastOutcomeAt ?? null, row.id
        );
      }
      for (const old of existing.values()) {
        if (!old.supersededBy) this.markLessonSuperseded(old.id, 'removed-from-memory');
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  upsertDocument(docPath: string, title: string, content: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO memory_docs (path, title, content, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET title = excluded.title, content = excluded.content, updated_at = excluded.updated_at`
      )
      .run(docPath, title, content, now);
    this.db.prepare('DELETE FROM memory_fts WHERE path = ?').run(docPath);
    this.db.prepare('INSERT INTO memory_fts (path, title, content) VALUES (?, ?, ?)').run(docPath, title, content);
  }

  removeDocument(docPath: string): void {
    this.db.prepare('DELETE FROM memory_docs WHERE path = ?').run(docPath);
    this.db.prepare('DELETE FROM memory_fts WHERE path = ?').run(docPath);
  }

  searchDocuments(query: string, limit: number): MemorySearchHit[] {
    const fts = toFtsQuery(query);
    if (!fts) return [];
    const rows = this.db
      .prepare(
        `SELECT path, title, snippet(memory_fts, 2, '[', ']', '...', 18) AS snippet, bm25(memory_fts) AS rank
         FROM memory_fts WHERE memory_fts MATCH ? ORDER BY rank LIMIT ?`
      )
      .all(fts, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      path: String(r.path),
      title: String(r.title),
      snippet: String(r.snippet),
      rank: Number(r.rank),
    }));
  }

  upsertLesson(input: LessonUpsertInput): LessonRecord {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT * FROM lessons WHERE scope = ? AND summary = ?')
      .get(input.scope, input.summary) as Record<string, unknown> | undefined;
    if (!existing) {
      const id = `lesson_${randomUUID().slice(0, 8)}`;
      const kind = normalizeKind(input.kind);
      const niche = normalizeNiche(input.niche);
      const avoidWhen = input.avoidWhen?.trim() || null;
      const pinned = input.pinned ? 1 : 0;
      const status = input.status ? normalizeStatus(input.status) : (pinned ? 'verified' : 'trial');
      this.db
        .prepare(
          `INSERT INTO lessons (id, scope, kind, status, niche, avoid_when, summary, detail, source_task_id,
             hit_count, trials, wins, fails, pinned, last_outcome_at, superseded_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 0, ?, NULL, NULL, ?, ?)`
        )
        .run(id, input.scope, kind, status, niche, avoidWhen, input.summary, input.detail,
          input.sourceTaskId ?? null, pinned, now, now);
      return this.getLessonById(id)!;
    }
    const id = String(existing.id);
    const kind = input.kind ? normalizeKind(input.kind) : normalizeKind(existing.kind);
    const niche = input.niche !== undefined ? normalizeNiche(input.niche) : normalizeNiche(String(existing.niche ?? ''));
    const avoidWhen = input.avoidWhen !== undefined
      ? (input.avoidWhen.trim() || null)
      : (typeof existing.avoid_when === 'string' && existing.avoid_when ? existing.avoid_when : null);
    const pinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : Number(existing.pinned ?? 0);
    const existingStatus = normalizeStatus(existing.status);
    const status = input.status
      ? normalizeStatus(input.status)
      : (existing.superseded_by || existingStatus === 'retired' ? 'trial' : existingStatus);
    this.db
      .prepare(
        `UPDATE lessons SET kind = ?, status = ?, niche = ?, avoid_when = ?, detail = ?,
           source_task_id = COALESCE(?, source_task_id), hit_count = hit_count + 1, pinned = ?,
           superseded_by = NULL, updated_at = ? WHERE id = ?`
      )
      .run(kind, status, niche, avoidWhen, input.detail, input.sourceTaskId ?? null, pinned, now, id);
    return this.getLessonById(id)!;
  }

  getLessonById(id: string): LessonRecord | null {
    const row = this.db.prepare('SELECT * FROM lessons WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapLessonRow(row) : null;
  }

  updateLessonGovernance(
    id: string,
    patch: { status: LessonStatus; trials: number; wins: number; fails: number; pinned: boolean; lastOutcomeAt?: string }
  ): LessonRecord | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE lessons SET status = ?, trials = ?, wins = ?, fails = ?, pinned = ?,
           last_outcome_at = COALESCE(?, last_outcome_at), updated_at = ? WHERE id = ?`
      )
      .run(patch.status, patch.trials, patch.wins, patch.fails, patch.pinned ? 1 : 0, patch.lastOutcomeAt ?? null, now, id);
    return Number(res.changes) > 0 ? this.getLessonById(id) : null;
  }

  applyLessonFeedbackAtomic(
    id: string,
    patch: { status: LessonStatus; trials: number; wins: number; fails: number; pinned: boolean; lastOutcomeAt?: string },
    dedupe?: { sourceTaskId: string; outcome: 'win' | 'fail' | 'neutral' }
  ): { applied: boolean; lesson: LessonRecord | null } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      if (dedupe?.sourceTaskId) {
        const res = this.db
          .prepare('INSERT OR IGNORE INTO lesson_feedback_events (lesson_id, source_task_id, outcome, created_at) VALUES (?, ?, ?, ?)')
          .run(id, dedupe.sourceTaskId, dedupe.outcome, new Date().toISOString());
        if (Number(res.changes) === 0) {
          this.db.exec('COMMIT;');
          return { applied: false, lesson: this.getLessonById(id) };
        }
      }
      const lesson = this.updateLessonGovernance(id, patch);
      this.db.exec('COMMIT;');
      return { applied: Boolean(lesson), lesson };
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  listLessons(scope?: string): LessonRecord[] {
    const rows = scope
      ? (this.db.prepare('SELECT * FROM lessons WHERE scope = ? ORDER BY hit_count DESC, updated_at DESC').all(scope) as Array<Record<string, unknown>>)
      : (this.db.prepare('SELECT * FROM lessons ORDER BY hit_count DESC, updated_at DESC').all() as Array<Record<string, unknown>>);
    return rows.map(mapLessonRow);
  }

  markLessonSuperseded(id: string, supersededBy: string): void {
    this.db
      .prepare('UPDATE lessons SET superseded_by = ?, updated_at = ? WHERE id = ?')
      .run(supersededBy, new Date().toISOString(), id);
  }

  deleteLesson(id: string): boolean {
    const res = this.db.prepare('DELETE FROM lessons WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }
}

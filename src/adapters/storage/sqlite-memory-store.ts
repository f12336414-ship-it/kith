import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryIndexRepo } from '../../contracts/ports.js';
import type { LessonRecord, LessonUpsertInput, MemorySearchHit } from '../../contracts/types.js';
import { mapLessonRow, toFtsQuery } from './sqlite-schema.js';

export class SqliteMemoryStore implements MemoryIndexRepo {
  constructor(private readonly db: DatabaseSync) {}

  rebuild(documents: Array<{ path: string; title: string; content: string }>, lessons: Array<LessonUpsertInput & { hitCount: number }>): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM memory_docs; DELETE FROM memory_fts;');
      for (const doc of documents) this.upsertDocument(doc.path, doc.title, doc.content);
      const key = (l: LessonUpsertInput) => JSON.stringify([l.scope, l.summary]);
      const existing = new Map(this.listLessons().map((item) => [key(item), item]));
      const setHits = this.db.prepare('UPDATE lessons SET hit_count = ?, source_task_id = ? WHERE id = ?');
      for (const lesson of lessons) {
        const prev = existing.get(key(lesson));
        existing.delete(key(lesson));
        if (prev && !prev.supersededBy && prev.hitCount === lesson.hitCount && prev.detail === lesson.detail &&
          prev.sourceTaskId === lesson.sourceTaskId) continue;
        const row = this.upsertLesson(lesson);
        setHits.run(lesson.hitCount, lesson.sourceTaskId ?? null, row.id);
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
    const id = `lesson_${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO lessons (id, scope, summary, detail, source_task_id, hit_count, superseded_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)
         ON CONFLICT(scope, summary) DO UPDATE SET
           detail = excluded.detail,
           source_task_id = COALESCE(excluded.source_task_id, lessons.source_task_id),
           hit_count = lessons.hit_count + 1,
           superseded_by = NULL,
           updated_at = excluded.updated_at`
      )
      .run(id, input.scope, input.summary, input.detail, input.sourceTaskId ?? null, now, now);
    const row = this.db
      .prepare('SELECT * FROM lessons WHERE scope = ? AND summary = ?')
      .get(input.scope, input.summary) as Record<string, unknown>;
    return mapLessonRow(row);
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

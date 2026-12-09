import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ArtifactListQuery, ArtifactStorePort, MaintenancePort, MemoryIndexRepo, MessageRepo, ScopedArtifactInfo, TaskRepo, UsageRepo } from '../../contracts/ports.js';
import type { ChatMessage, LessonRecord, LessonUpsertInput, MemorySearchHit, TaskRecord, TaskStatus, UsageRecord, UsageSummary } from '../../contracts/types.js';
import { listScopedArtifactFiles, offloadArtifactFile, readArtifactBinaryFile, readArtifactFile, readDbStats } from './sqlite-artifacts.js';
import { SCHEMA_SQL, mapLessonRow, mapTaskRow, toFtsQuery } from './sqlite-schema.js';

export class SqliteStore implements MessageRepo, TaskRepo, MemoryIndexRepo, UsageRepo, MaintenancePort, ArtifactStorePort {
  private readonly db: DatabaseSync;
  private readonly artifactsDir: string;

  constructor(private readonly dbPath: string, workspaceDir: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.artifactsDir = path.join(workspaceDir, 'artifacts');
    fs.mkdirSync(this.artifactsDir, { recursive: true });

    this.db = new DatabaseSync(dbPath, { timeout: 5000 });
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA_SQL);
  }

  getRawDb(): DatabaseSync {
    return this.db;
  }

  getPragma(name: string): unknown {
    const row = this.db.prepare(`PRAGMA ${name};`).get() as Record<string, unknown> | undefined;
    return row ? Object.values(row)[0] : undefined;
  }

  append(message: ChatMessage): void {
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, artifact_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        message.id,
        message.sessionId,
        message.role,
        message.content,
        message.artifactPath ?? null,
        message.createdAt
      );
  }

  listRecent(limit: number): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, role, content, artifact_path, created_at
         FROM messages ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      role: String(r.role) as ChatMessage['role'],
      content: String(r.content),
      artifactPath: typeof r.artifact_path === 'string' ? r.artifact_path : undefined,
      createdAt: String(r.created_at),
    }));
  }

  create(task: TaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, resource_keys_json, checkpoint_json, receipt_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.kind,
        task.title,
        task.queueProfile,
        task.status,
        task.idempotencyKey,
        task.sideEffect ? 1 : 0,
        task.payloadJson,
        task.resourceKeys ? JSON.stringify(task.resourceKeys) : null,
        task.checkpointJson ?? null,
        task.receipt ? JSON.stringify(task.receipt) : null,
        task.createdAt,
        task.updatedAt
      );
  }

  getById(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapTaskRow(row) : null;
  }

  findByActiveIdempotencyKey(key: string): TaskRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE idempotency_key = ?
           AND status IN ('queued', 'running', 'waiting_approval', 'needs_human_check', 'done')
         LIMIT 1`
      )
      .get(key) as Record<string, unknown> | undefined;
    return row ? mapTaskRow(row) : null;
  }

  list(limit = 50): TaskRecord[] {
    const rows = this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapTaskRow);
  }

  listActive(): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE status IN ('queued', 'running', 'waiting_approval', 'needs_human_check')
         ORDER BY updated_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapTaskRow);
  }

  updateStatus(id: string, status: TaskStatus, receiptJson?: string): void {
    const now = new Date().toISOString();
    if (receiptJson !== undefined) {
      this.db
        .prepare('UPDATE tasks SET status = ?, receipt_json = ?, updated_at = ? WHERE id = ?')
        .run(status, receiptJson, now, id);
    } else {
      this.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
    }
  }

  updateCheckpoint(id: string, checkpointJson: string): void {
    this.db
      .prepare('UPDATE tasks SET checkpoint_json = ?, updated_at = ? WHERE id = ?')
      .run(checkpointJson, new Date().toISOString(), id);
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

  record(entry: UsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO usage_ledger (id, lane, task_id, engine, model, billing_mode, input_tokens, output_tokens, turns, tool_calls, duration_ms, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(entry.id, entry.lane, entry.taskId ?? null, entry.engine, entry.model ?? null, entry.billingMode, entry.inputTokens, entry.outputTokens, entry.turns, entry.toolCalls, entry.durationMs, entry.costUsd, entry.createdAt);
  }

  summary(): UsageSummary {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS in_tok,
                COALESCE(SUM(output_tokens), 0) AS out_tok, COALESCE(SUM(turns), 0) AS turns,
                COALESCE(SUM(tool_calls), 0) AS tools, COALESCE(SUM(duration_ms), 0) AS dur,
                COALESCE(SUM(cost_usd), 0) AS cost
         FROM usage_ledger`
      )
      .get() as Record<string, unknown>;
    return {
      totalCalls: Number(row.calls),
      totalInputTokens: Number(row.in_tok),
      totalOutputTokens: Number(row.out_tok),
      totalTurns: Number(row.turns),
      totalToolCalls: Number(row.tools),
      totalDurationMs: Number(row.dur),
      totalCostUsd: Number(row.cost),
    };
  }

  runMaintenance(): { checkpointed: boolean; vacuumed: boolean; optimized: boolean } {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    this.db.exec('PRAGMA incremental_vacuum(200);');
    this.db.exec('PRAGMA optimize;');
    this.db.exec("INSERT INTO memory_fts(memory_fts) VALUES('optimize');");
    return { checkpointed: true, vacuumed: true, optimized: true };
  }

  offloadArtifact(taskOrSessionId: string, filename: string, content: string): string {
    return offloadArtifactFile(this.dbPath, this.artifactsDir, taskOrSessionId, filename, content);
  }

  readArtifact(relPath: string): string | null {
    return readArtifactFile(this.dbPath, this.artifactsDir, relPath);
  }

  readArtifactBinary(relPath: string): { contentType: string; data: Buffer } | null {
    return readArtifactBinaryFile(this.dbPath, this.artifactsDir, relPath);
  }

  listScopedArtifacts(query: ArtifactListQuery): ScopedArtifactInfo[] {
    return listScopedArtifactFiles(this.dbPath, this.artifactsDir, query);
  }

  getDbStats(): { dbSizeBytes: number; messageCount: number; taskCount: number; lessonCount: number } {
    return readDbStats(this.db, this.dbPath);
  }

  close(): void {
    this.db.close();
  }
}

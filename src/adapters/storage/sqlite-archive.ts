import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ArchivePort } from '../../contracts/ports.js';
import type { ArchiveResult } from '../../contracts/runtime-types.js';

const ARCHIVE_SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT 'main',
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  artifact_path TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  queue_profile TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  side_effect INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  resource_keys_json TEXT,
  checkpoint_json TEXT,
  receipt_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export class SqliteArchive implements ArchivePort {
  private readonly archiveDir: string;

  constructor(private readonly hotDb: DatabaseSync, workspaceDir: string) {
    this.archiveDir = path.join(workspaceDir, 'archive');
    fs.mkdirSync(this.archiveDir, { recursive: true });
  }

  archiveOlderThan(retentionDays = 90, now = new Date()): ArchiveResult {
    const cutoffIso = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
    const oldMessages = this.hotDb
      .prepare('SELECT * FROM messages WHERE created_at < ?')
      .all(cutoffIso) as Array<Record<string, unknown>>;
    const oldTasks = this.hotDb
      .prepare(
        `SELECT * FROM tasks
         WHERE updated_at < ? AND status IN ('done', 'failed', 'cancelled')`
      )
      .all(cutoffIso) as Array<Record<string, unknown>>;

    if (oldMessages.length === 0 && oldTasks.length === 0) {
      return { archivedMessages: 0, archivedTasks: 0, archivePaths: [] };
    }

    const byMonth = new Map<string, { messages: Array<Record<string, unknown>>; tasks: Array<Record<string, unknown>> }>();
    const ensureBucket = (ym: string) => {
      let b = byMonth.get(ym);
      if (!b) {
        b = { messages: [], tasks: [] };
        byMonth.set(ym, b);
      }
      return b;
    };

    for (const m of oldMessages) ensureBucket(String(m.created_at).slice(0, 7)).messages.push(m);
    for (const t of oldTasks) ensureBucket(String(t.updated_at).slice(0, 7)).tasks.push(t);

    const archivePaths: string[] = [];
    for (const [ym, bucket] of byMonth) {
      const dbPath = path.join(this.archiveDir, `${ym}.db`);
      const cold = new DatabaseSync(dbPath);
      try {
        cold.exec(ARCHIVE_SCHEMA);
        cold.exec('BEGIN IMMEDIATE;');
        const insMsg = cold.prepare(
          'INSERT OR IGNORE INTO messages (id, session_id, scope_id, role, content, artifact_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        for (const m of bucket.messages) {
          insMsg.run(
            String(m.id),
            String(m.session_id),
            typeof m.scope_id === 'string' && m.scope_id ? m.scope_id : 'main',
            String(m.role),
            String(m.content),
            typeof m.artifact_path === 'string' ? m.artifact_path : null,
            String(m.created_at)
          );
        }
        const insTask = cold.prepare(
          `INSERT OR IGNORE INTO tasks (id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, resource_keys_json, checkpoint_json, receipt_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const t of bucket.tasks) {
          insTask.run(
            String(t.id),
            String(t.kind),
            String(t.title),
            String(t.queue_profile),
            String(t.status),
            String(t.idempotency_key),
            Number(t.side_effect),
            String(t.payload_json),
            typeof t.resource_keys_json === 'string' ? t.resource_keys_json : null,
            typeof t.checkpoint_json === 'string' ? t.checkpoint_json : null,
            typeof t.receipt_json === 'string' ? t.receipt_json : null,
            String(t.created_at),
            String(t.updated_at)
          );
        }
        cold.exec('COMMIT;');
        archivePaths.push(dbPath);
      } finally {
        cold.close();
      }
    }

    this.hotDb.exec('BEGIN IMMEDIATE;');
    try {
      const delMsg = this.hotDb.prepare('DELETE FROM messages WHERE id = ?');
      const delFts = this.hotDb.prepare('DELETE FROM messages_fts WHERE message_id = ?');
      for (const m of oldMessages) {
        delMsg.run(String(m.id));
        try { delFts.run(String(m.id)); } catch {}
      }
      const delTask = this.hotDb.prepare('DELETE FROM tasks WHERE id = ?');
      for (const t of oldTasks) delTask.run(String(t.id));
      this.hotDb.exec('COMMIT;');
    } catch (err) {
      this.hotDb.exec('ROLLBACK;');
      throw err;
    }

    this.hotDb.exec('PRAGMA incremental_vacuum(200);');
    return {
      archivedMessages: oldMessages.length,
      archivedTasks: oldTasks.length,
      archivePaths,
    };
  }
}

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ArchivePort } from '../../contracts/ports.js';
import type { ArchiveResult } from '../../contracts/runtime-types.js';
import { scrubAckedPayloadJson } from './sqlite-memory-outbox.js';
import { mapTaskRow, storedTaskScope } from './sqlite-schema.js';
import { UNVERIFIED_EXTERNAL_ACTION_SQL } from './sqlite-v32-schema.js';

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
  scope_id TEXT NOT NULL DEFAULT 'main',
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  queue_profile TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  side_effect INTEGER NOT NULL,
  effect_started INTEGER NOT NULL DEFAULT 0,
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

  constructor(private readonly hotDb: DatabaseSync, workspaceDir: string, private readonly projectSlug: (name: string) => string) {
    this.archiveDir = path.join(workspaceDir, 'archive');
    fs.mkdirSync(this.archiveDir, { recursive: true });
    for (const file of fs.readdirSync(this.archiveDir).sort()) {
      if (!/^\d{4}-\d{2}\.db$/.test(file)) continue;
      const month = file.slice(0, 7);
      if (hotDb.prepare('SELECT 1 FROM indexed_archives WHERE month = ?').get(month)) continue;
      const cold = this.openMonth(month);
      try {
        hotDb.exec('BEGIN IMMEDIATE');
        for (const task of cold.prepare("SELECT * FROM tasks WHERE status = 'done'").iterate()) this.indexKey(task, month);
        hotDb.prepare('INSERT INTO indexed_archives VALUES (?)').run(month);
        hotDb.exec('COMMIT');
      } catch (err) {
        hotDb.exec('ROLLBACK');
        throw err;
      } finally { cold.close(); }
    }
  }

  private indexKey(t: Record<string, unknown>, month: string): void {
    this.hotDb.prepare('INSERT OR REPLACE INTO archived_task_keys VALUES (?, ?, ?, ?)')
      .run(String(t.scope_id), String(t.idempotency_key), month, String(t.id));
  }

  private openMonth(month: string): DatabaseSync {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('Invalid archive month');
    const db = new DatabaseSync(path.join(this.archiveDir, month + '.db'));
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(ARCHIVE_SCHEMA);
      for (const table of ['messages', 'tasks']) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
        if (table === 'tasks' && !columns.includes('effect_started')) db.exec('ALTER TABLE tasks ADD COLUMN effect_started INTEGER NOT NULL DEFAULT 0');
        if (columns.includes('scope_id')) continue;
        db.exec(`ALTER TABLE ${table} ADD COLUMN scope_id TEXT NOT NULL DEFAULT 'main'`);
        if (table === 'tasks') {
          const update = db.prepare('UPDATE tasks SET scope_id = ? WHERE id = ?');
          for (const row of db.prepare("SELECT id, json_extract(payload_json, '$.project') AS project FROM tasks WHERE json_valid(payload_json)").all()) {
            if (typeof row.project === 'string') update.run(storedTaskScope(this.projectSlug, row.project), row.id);
          }
        }
      }
      db.exec('COMMIT');
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  findCompleted(scope: string, key: string) {
    const link = this.hotDb.prepare('SELECT month, task_id FROM archived_task_keys WHERE scope_id = ? AND idempotency_key = ?').get(scope, key);
    if (!link) return null;
    if (!/^\d{4}-\d{2}$/.test(String(link.month))) throw new Error('Invalid archive month');
    const cold = new DatabaseSync(path.join(this.archiveDir, link.month + '.db'), { readOnly: true });
    try {
      const row = cold.prepare('SELECT * FROM tasks WHERE id = ? AND scope_id = ? AND idempotency_key = ?').get(link.task_id, scope, key);
      if (!row) throw new Error('Missing archived task, cannot safely repeat it');
      return mapTaskRow(row);
    } finally { cold.close(); }
  }

  archiveOlderThan(retentionDays = 90, now = new Date()): ArchiveResult {
    const cutoffIso = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
    const oldMessages = this.hotDb
      .prepare(
        `SELECT * FROM messages
         WHERE created_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM memory_outbox
             WHERE entity_kind = 'message' AND entity_id = messages.id AND status IN ('pending', 'sending', 'conflict', 'failed')
           )`
      )
      .all(cutoffIso) as Array<Record<string, unknown>>;
    const oldTasks = this.hotDb
      .prepare(
        `SELECT * FROM tasks
         WHERE updated_at < ?
           AND status IN ('done', 'failed', 'cancelled')
           AND NOT EXISTS (SELECT 1 FROM pending_task_deliveries WHERE task_id = tasks.id)
           AND NOT EXISTS (SELECT 1 FROM external_actions WHERE task_id = tasks.id AND ${UNVERIFIED_EXTERNAL_ACTION_SQL})
           AND NOT (tasks.kind = 'workstream-step' AND EXISTS (SELECT 1 FROM workstream_runs WHERE task_id = tasks.id AND applied = 0))
           AND NOT EXISTS (SELECT 1 FROM event_inbox WHERE task_id = tasks.id AND status IN ('queued', 'dispatched', 'needs_check'))
           AND NOT EXISTS (
             SELECT 1 FROM discovery_deliveries
             WHERE task_id = tasks.id AND (status IN ('reserved', 'pending') OR decision_status IN ('awaiting_review', 'script_ready'))
           )
           AND NOT EXISTS (
             SELECT 1 FROM mission_nodes mn
             JOIN missions m ON m.id = mn.mission_id
             WHERE mn.task_id = tasks.id AND m.status IN ('active', 'paused')
           )
           AND NOT EXISTS (
             SELECT 1 FROM memory_outbox
             WHERE entity_kind = 'task' AND entity_id = tasks.id AND status IN ('pending', 'sending', 'conflict', 'failed')
           )`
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
      const cold = this.openMonth(ym);
      try {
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
          `INSERT OR REPLACE INTO tasks (id, scope_id, kind, title, queue_profile, status, idempotency_key, side_effect, effect_started, payload_json, resource_keys_json, checkpoint_json, receipt_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const t of bucket.tasks) {
          insTask.run(
            String(t.id),
            String(t.scope_id),
            String(t.kind),
            String(t.title),
            String(t.queue_profile),
            String(t.status),
            String(t.idempotency_key),
            Number(t.side_effect),
            Number(t.effect_started),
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

    let archivedMessages = 0;
    let archivedTasks = 0;
    this.hotDb.exec('BEGIN IMMEDIATE;');
    try {
      const hasUnacked = this.hotDb.prepare(
        "SELECT 1 FROM memory_outbox WHERE entity_kind = ? AND entity_id = ? AND status IN ('pending', 'sending', 'conflict', 'failed') LIMIT 1"
      );
      const getAckedOutbox = this.hotDb.prepare("SELECT id, payload_json FROM memory_outbox WHERE entity_kind = ? AND entity_id = ? AND status = 'acked'");
      const scrubOutbox = this.hotDb.prepare("UPDATE memory_outbox SET payload_json = ?, attachments_json = '[]' WHERE id = ?");
      const scrubEntity = (kind: 'message' | 'task', id: string) => {
        for (const r of getAckedOutbox.all(kind, id) as Array<{ id: number; payload_json: string }>) {
          scrubOutbox.run(scrubAckedPayloadJson(r.payload_json), Number(r.id));
        }
      };
      const delMsg = this.hotDb.prepare('DELETE FROM messages WHERE id = ?');
      const delFts = this.hotDb.prepare('DELETE FROM messages_fts WHERE rowid = (SELECT rowid FROM messages WHERE id = ?)');
      for (const m of oldMessages) {
        const mid = String(m.id);
        if (hasUnacked.get('message', mid)) continue;
        delFts.run(mid);
        if (Number(delMsg.run(mid).changes) > 0) { archivedMessages += 1; scrubEntity('message', mid); }
      }
      const delTask = this.hotDb.prepare('DELETE FROM tasks WHERE id = ?');
      for (const t of oldTasks) {
        const tid = String(t.id);
        if (hasUnacked.get('task', tid)) continue;
        if (t.status === 'done') this.indexKey(t, String(t.updated_at).slice(0, 7));
        if (Number(delTask.run(tid).changes) > 0) { archivedTasks += 1; scrubEntity('task', tid); }
      }
      this.hotDb.exec('COMMIT;');
    } catch (err) {
      this.hotDb.exec('ROLLBACK;');
      throw err;
    }

    this.hotDb.exec('PRAGMA incremental_vacuum(200);');
    return {
      archivedMessages,
      archivedTasks,
      archivePaths,
    };
  }
}

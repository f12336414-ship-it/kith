import type { TimelineDecisionInput } from '../../contracts/task-timeline.js';
import { DatabaseSync } from 'node:sqlite';
import type { PermissionEntry, PermissionJournal } from '../../contracts/permissions.js';

// Append-only decision facts are independently disposable. Keeping this ledger
// separate also lets a code rollback reopen the primary workspace unchanged.
export class SqlitePermissionJournal implements PermissionJournal {
  private readonly db: DatabaseSync;
  private writes = 0;
  constructor(filename: string) {
    const db = this.db = new DatabaseSync(filename);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL;');
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
      if (version > 1) throw new Error('Unsupported permission journal version');
      if (!version) db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE decisions (
          id INTEGER PRIMARY KEY, time TEXT NOT NULL, approval_id TEXT UNIQUE, entry TEXT NOT NULL
        );
        CREATE INDEX decisions_time ON decisions(time);
        PRAGMA user_version=1;
        COMMIT;
      `);
      this.trim();
    } catch (err) {
      db.close();
      throw err;
    }
  }

  append(entry: PermissionEntry): void {
    this.db.prepare(`INSERT INTO decisions(time,approval_id,entry) VALUES (?,?,?)
      ON CONFLICT(approval_id) DO UPDATE SET entry=excluded.entry`)
      .run(entry.time, entry.approvalId ?? null, JSON.stringify(entry));
    if (++this.writes % 250 === 0) this.trim();
  }

  recent(limit: number): PermissionEntry[] {
    return this.db.prepare('SELECT entry FROM decisions ORDER BY id DESC LIMIT ?')
      .all(limit).map(row => JSON.parse(String(row.entry)) as PermissionEntry);
  }

  timelineForTask(taskId:string,limit:number):TimelineDecisionInput[] {
    return this.db.prepare(`SELECT id, json_extract(entry,'$.time') AS time,json_extract(entry,'$.decision') AS decision,
      json_extract(entry,'$.rule') AS rule,approval_id FROM decisions WHERE json_valid(entry) AND json_extract(entry,'$.taskId')=? ORDER BY id DESC LIMIT ?`)
      .all(taskId,limit).map(r=>({id:String(r.id),time:String(r.time??''),decision:String(r.decision??''),rule:String(r.rule??''),...(typeof r.approval_id==='string'?{approvalId:r.approval_id}:{})}));
  }

  private trim() {
    this.db.exec(`DELETE FROM decisions WHERE time < strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 days');
      DELETE FROM decisions WHERE id <= (SELECT max(id)-20000 FROM decisions);
      PRAGMA incremental_vacuum(100);`);
  }

  close() { this.db.close(); }
}

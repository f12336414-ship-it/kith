import { wakeInstant } from '../../contracts/wakeup.js';
import type { DatabaseSync } from 'node:sqlite';
import type { NoticeJob, ProactiveRepo } from '../../contracts/ports.js';
import type { ProactiveStateRecord } from '../../contracts/runtime-types.js';

export class SqliteProactiveStore implements ProactiveRepo {
  constructor(private readonly db: DatabaseSync) {}

  saveNotice(job: NoticeJob, policy?: Record<string, string>): void {
    if (!policy) return this.writeNotice(job);
    this.db.exec('SAVEPOINT enqueue_notice');
    try {
      this.writeNotice(job);
      for (const [key, value] of Object.entries(policy)) this.recordSignalIfNew(key, 'notice-policy', value);
      this.db.exec('RELEASE enqueue_notice');
    } catch (error) {
      this.db.exec('ROLLBACK TO enqueue_notice; RELEASE enqueue_notice');
      throw error;
    }
  }

  private writeNotice(job: NoticeJob): void {
    this.db.prepare(`INSERT INTO notice_deliveries(id,item_json,due_at) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET item_json=excluded.item_json, due_at=excluded.due_at`)
      .run(job.item.id, JSON.stringify(job), job.dueAt);
  }

  listNotices(): NoticeJob[] {
    return this.db.prepare('SELECT item_json FROM notice_deliveries ORDER BY due_at')
      .all().map(r => JSON.parse(String(r.item_json)) as NoticeJob);
  }

  deleteNotice(id: string): void {
    this.db.prepare('DELETE FROM notice_deliveries WHERE id=?').run(id);
  }

  getSignalCursor(signalKey: string): string | undefined {
    const value = this.db.prepare('SELECT cursor_value FROM seen_signals WHERE signal_key = ?').get(signalKey)?.cursor_value;
    return typeof value === 'string' ? value : undefined;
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
    const payload = JSON.stringify({ note, wakeAtIso: wakeInstant(wakeAtIso) });
    this.db
      .prepare(
        `INSERT INTO seen_signals (signal_key, source, salience, wake_when, updated_at)
         VALUES (?, 'topic', 0, ?, ?)
         ON CONFLICT(signal_key) DO UPDATE SET wake_when = excluded.wake_when, updated_at = excluded.updated_at`
      )
      .run(key, payload, now);
  }

  listDueWakeups(nowIso: string): Array<{ topicKey: string; note: string; wakeAtIso: string }> {
    const now = Date.parse(wakeInstant(nowIso));
    const rows = this.db
      .prepare("SELECT signal_key, wake_when FROM seen_signals WHERE signal_key LIKE 'topic:%' AND wake_when IS NOT NULL")
      .all() as Array<Record<string, unknown>>;
    const due: Array<{ topicKey: string; note: string; wakeAtIso: string }> = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(String(r.wake_when)) as { note: string; wakeAtIso: string };
        if (typeof parsed.note === 'string' && Date.parse(wakeInstant(parsed.wakeAtIso)) <= now) {
          due.push({ topicKey: String(r.signal_key).replace(/^topic:/, ''), note: parsed.note, wakeAtIso: parsed.wakeAtIso });
        }
      } catch {
        // Ignore malformed wakeup JSON.
      }
    }
    return due.sort((a, b) => Date.parse(a.wakeAtIso) - Date.parse(b.wakeAtIso));
  }

  clearWakeWhen(topicKey: string, expectedWakeAt?: string): void {
    if (expectedWakeAt) {
      this.db.prepare("UPDATE seen_signals SET wake_when = NULL WHERE signal_key = ? AND json_extract(wake_when,'$.wakeAtIso') = ?")
        .run('topic:' + topicKey, expectedWakeAt);
      return;
    }
    this.db.prepare('UPDATE seen_signals SET wake_when = NULL WHERE signal_key = ?').run(`topic:${topicKey}`);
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

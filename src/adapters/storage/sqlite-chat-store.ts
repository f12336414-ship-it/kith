import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CHAT_SCOPE, type ScopeContextState } from '../../contracts/context-types.js';
import type { MessageRepo, MessageSearchInput } from '../../contracts/ports.js';
import type { ChatMessage } from '../../contracts/types.js';
import { enqueueMessageOutboxInTx } from './sqlite-memory-outbox.js';

function mapMessageRow(r: Record<string, unknown>): ChatMessage {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    scopeId: typeof r.scope_id === 'string' && r.scope_id ? r.scope_id : DEFAULT_CHAT_SCOPE,
    role: String(r.role) as ChatMessage['role'],
    content: String(r.content),
    artifactPath: typeof r.artifact_path === 'string' ? r.artifact_path : undefined,
    turnId: typeof r.turn_id === 'string' && r.turn_id ? r.turn_id : undefined,
    createdAt: String(r.created_at),
  };
}

function escapeLikePattern(term: string): string {
  return `%${term.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
}

export class SqliteChatStore implements MessageRepo {
  constructor(private readonly db: DatabaseSync, private readonly workspaceDir?: string) {}

  append(message: ChatMessage, searchText?: string): void {
    const scopeId = message.scopeId?.trim() || DEFAULT_CHAT_SCOPE;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(
          `INSERT INTO messages (id, session_id, scope_id, role, content, artifact_path, turn_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          message.id,
          message.sessionId,
          scopeId,
          message.role,
          message.content,
          message.artifactPath ?? null,
          message.turnId ?? null,
          message.createdAt
        );
      this.db
        .prepare('INSERT INTO messages_fts (rowid, message_id, scope_id, content) VALUES (last_insert_rowid(), ?, ?, ?)')
        .run(message.id, scopeId, searchText ?? message.content);
      enqueueMessageOutboxInTx(this.db, { ...message, scopeId }, this.workspaceDir);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  listRecent(limit: number, scopeId?: string, afterIso?: string): ChatMessage[] {
    const scopeParam = scopeId?.trim() || null;
    const afterParam = afterIso?.trim() || null;
    const rows = this.db
      .prepare(
        `SELECT id, session_id, scope_id, role, content, artifact_path, turn_id, created_at
         FROM messages
         WHERE (? IS NULL OR scope_id = ?)
           AND (? IS NULL OR created_at >= ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(scopeParam, scopeParam, afterParam, afterParam, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map(mapMessageRow);
  }

  contextPage(scopeId: string, through?: string, since?: string): ChatMessage[] {
    // Page from the committed cursor, including late inserts with older wall timestamps.
    return this.db.prepare(`SELECT id,session_id,scope_id,role,content,artifact_path,turn_id,created_at FROM messages
      WHERE scope_id=? AND rowid>COALESCE((SELECT rowid FROM messages WHERE id=? AND scope_id=?),0)
        AND created_at>=? ORDER BY rowid LIMIT 101`)
      .all(scopeId, through ?? null, scopeId, since ?? '').map(mapMessageRow);
  }

  getById(id: string): ChatMessage | null {
    const row = this.db
      .prepare('SELECT id, session_id, scope_id, role, content, artifact_path, turn_id, created_at FROM messages WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapMessageRow(row) : null;
  }

  listAround(messageId: string, radius = 1): ChatMessage[] {
    const anchor = this.db
      .prepare('SELECT rowid AS rid, scope_id FROM messages WHERE id = ?')
      .get(messageId) as Record<string, unknown> | undefined;
    if (!anchor) return [];
    const rid = Number(anchor.rid);
    const scopeId = String(anchor.scope_id || DEFAULT_CHAT_SCOPE);
    const safeRadius = Math.min(Math.max(Math.trunc(radius), 0), 5);
    if (safeRadius === 0) return [];

    const prev = this.db
      .prepare(
        `SELECT id, session_id, scope_id, role, content, artifact_path, turn_id, created_at
         FROM messages
         WHERE scope_id = ? AND rowid < ?
         ORDER BY rowid DESC
         LIMIT ?`
      )
      .all(scopeId, rid, safeRadius) as Array<Record<string, unknown>>;
    const next = this.db
      .prepare(
        `SELECT id, session_id, scope_id, role, content, artifact_path, turn_id, created_at
         FROM messages
         WHERE scope_id = ? AND rowid > ?
         ORDER BY rowid ASC
         LIMIT ?`
      )
      .all(scopeId, rid, safeRadius) as Array<Record<string, unknown>>;

    return [...prev.reverse(), ...next].map(mapMessageRow);
  }

  searchMessages(input: MessageSearchInput): ChatMessage[] {
    const raw = input.query.trim();
    if (!raw) return [];
    const terms = raw.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];

    const scopeParam = input.scopeId?.trim() || null;
    const beforeParam = input.beforeIso?.trim() || null;
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 10), 1), 50);
    const scanCap = Math.min(Math.max(Math.trunc(input.shortScanLimit ?? 512), 1), 2048);

    if (terms.every((t) => Array.from(t).length >= 3)) {
      const ftsQuery = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
      try {
        const rows = this.db
          .prepare(
            `SELECT m.id, m.session_id, m.scope_id, m.role, f.content, m.artifact_path, m.turn_id, m.created_at
             FROM messages_fts f
             JOIN messages m ON m.id = f.message_id
             WHERE messages_fts MATCH ?
               AND (? IS NULL OR m.scope_id = ?)
               AND (? IS NULL OR m.created_at < ?)
             ORDER BY m.created_at DESC, m.rowid DESC
             LIMIT ?`
          )
          .all(ftsQuery, scopeParam, scopeParam, beforeParam, beforeParam, limit) as Array<Record<string, unknown>>;
        return rows.map(mapMessageRow);
      } catch {
        // Fallback cleanly to bounded scan if FTS syntax rejects input
      }
    }

    const candidates = this.db
      .prepare(
        `SELECT id, session_id, scope_id, role, content, artifact_path, turn_id, created_at
         FROM (
           SELECT id, session_id, scope_id, role, COALESCE(
             (SELECT f.content FROM messages_fts f WHERE f.rowid = messages.rowid AND f.message_id = messages.id), content
           ) AS content, artifact_path, turn_id, created_at, rowid AS _rid
           FROM messages
           WHERE (? IS NULL OR scope_id = ?)
             AND (? IS NULL OR created_at < ?)
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         ) sub
         WHERE lower(sub.content) LIKE ? ESCAPE '\\'
         ORDER BY sub.created_at DESC, sub._rid DESC
         LIMIT ?`
      )
      .all(
        scopeParam,
        scopeParam,
        beforeParam,
        beforeParam,
        scanCap,
        escapeLikePattern(terms[0]),
        terms.length > 1 ? scanCap : limit
      ) as Array<Record<string, unknown>>;

    if (terms.length === 1) return candidates.map(mapMessageRow);
    const lowered = terms.map((t) => t.toLowerCase());
    return candidates
      .filter((r) => {
        const text = String(r.content).toLowerCase();
        return lowered.every((t) => text.includes(t));
      })
      .slice(0, limit)
      .map(mapMessageRow);
  }

  getScopeContext(scopeId: string): ScopeContextState | null {
    const row = this.db
      .prepare('SELECT scope_id, constraints_json, summary_text, summary_up_to_msg_id, window_start_at, updated_at FROM scope_contexts WHERE scope_id = ?')
      .get(scopeId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      scopeId: String(row.scope_id),
      constraints: JSON.parse(String(row.constraints_json)),
      summaryText: String(row.summary_text ?? ''),
      summaryUpToMsgId: typeof row.summary_up_to_msg_id === 'string' && row.summary_up_to_msg_id ? row.summary_up_to_msg_id : undefined,
      windowStartAt: typeof row.window_start_at === 'string' && row.window_start_at ? row.window_start_at : undefined,
      updatedAt: String(row.updated_at),
    };
  }

  saveScopeContext(state: ScopeContextState): void {
    this.db
      .prepare(
        `INSERT INTO scope_contexts (scope_id, constraints_json, summary_text, summary_up_to_msg_id, window_start_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id) DO UPDATE SET
           constraints_json = excluded.constraints_json,
           summary_text = excluded.summary_text,
           summary_up_to_msg_id = excluded.summary_up_to_msg_id,
           window_start_at = excluded.window_start_at,
           updated_at = excluded.updated_at`
      )
      .run(
        state.scopeId, JSON.stringify(state.constraints ?? []),
        state.summaryText,
        state.summaryUpToMsgId ?? null,
        state.windowStartAt ?? null,
        state.updatedAt
      );
  }

  listScopeStats(): Array<{ scopeId: string; messageCount: number; lastMessageAt?: string }> {
    const rows = this.db
      .prepare(
        `SELECT scope_id, COUNT(*) AS cnt, MAX(created_at) AS last_at
         FROM messages
         GROUP BY scope_id
         ORDER BY last_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      scopeId: String(r.scope_id || DEFAULT_CHAT_SCOPE),
      messageCount: Number(r.cnt ?? 0),
      lastMessageAt: typeof r.last_at === 'string' ? r.last_at : undefined,
    }));
  }
}

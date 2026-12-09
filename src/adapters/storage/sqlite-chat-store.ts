import type { DatabaseSync } from 'node:sqlite';
import type { MessageRepo } from '../../contracts/ports.js';
import type { ChatMessage } from '../../contracts/types.js';

export class SqliteChatStore implements MessageRepo {
  constructor(private readonly db: DatabaseSync) {}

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
}

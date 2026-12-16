import type { DatabaseSync } from 'node:sqlite';

export function applyMissionV18Migration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      origin_scope_id TEXT NOT NULL DEFAULT 'main',
      status TEXT NOT NULL,
      max_nodes INTEGER NOT NULL DEFAULT 8,
      max_retries INTEGER NOT NULL DEFAULT 2,
      summary TEXT,
      failure_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_missions_status_updated ON missions(status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS mission_nodes (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      node_key TEXT NOT NULL,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      worker_type TEXT NOT NULL,
      target_slug TEXT,
      temp_role TEXT,
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      task_id TEXT,
      attempt INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 2,
      output_summary TEXT,
      output_artifacts_json TEXT NOT NULL DEFAULT '[]',
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE(mission_id, node_key)
    );
    CREATE INDEX IF NOT EXISTS idx_mission_nodes_mission ON mission_nodes(mission_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_mission_nodes_task ON mission_nodes(task_id);

    CREATE TABLE IF NOT EXISTS temp_role_history (
      id TEXT PRIMARY KEY,
      role_slug TEXT NOT NULL,
      role_title TEXT NOT NULL,
      mission_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT,
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      promoted_slug TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_temp_role_slug ON temp_role_history(role_slug, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_temp_role_node_task ON temp_role_history(node_id, task_id);
  `);
}

export function applyMissionV19Migration(db: DatabaseSync): void {
  db.exec(`
    DELETE FROM temp_role_history
    WHERE rowid NOT IN (
      SELECT MIN(rowid) FROM temp_role_history GROUP BY node_id, task_id
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_temp_role_node_task ON temp_role_history(node_id, task_id);
  `);
}

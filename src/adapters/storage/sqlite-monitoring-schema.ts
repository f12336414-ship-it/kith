export const MIGRATION_V8_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS monitor_plans (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  event_type TEXT NOT NULL,
  interval_sec INTEGER NOT NULL DEFAULT 300,
  priority INTEGER NOT NULL DEFAULT 1,
  allow_network INTEGER NOT NULL DEFAULT 0,
  config_json TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  cursor TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_check_at TEXT,
  last_success_at TEXT,
  last_event_at TEXT,
  last_error TEXT,
  next_run_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_monitor_plans_due ON monitor_plans(status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_monitor_plans_slug ON monitor_plans(slug, status);

CREATE TABLE IF NOT EXISTS event_inbox (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_account TEXT NOT NULL,
  event_type TEXT NOT NULL,
  platform TEXT,
  raw_event_id TEXT NOT NULL,
  business_key TEXT,
  target_slug TEXT,
  plan_id TEXT,
  priority INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  task_id TEXT,
  external_action_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  discovered_at TEXT NOT NULL,
  dispatched_at TEXT,
  resolved_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_inbox_raw
  ON event_inbox(source, source_account, raw_event_id, COALESCE(target_slug, ''));
CREATE INDEX IF NOT EXISTS idx_event_inbox_biz
  ON event_inbox(target_slug, business_key, status);
CREATE INDEX IF NOT EXISTS idx_event_inbox_queue
  ON event_inbox(target_slug, status, priority, discovered_at);

CREATE TABLE IF NOT EXISTS event_subscriptions (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  platform_key TEXT NOT NULL DEFAULT '',
  platform TEXT,
  match_pattern TEXT,
  target_slug TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_sub_unique
  ON event_subscriptions(source, event_type, platform_key, target_slug);
`;

export const MIGRATION_V8_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_workstream_prio_pending
  ON workstream_actions(priority, due_at) WHERE payload_json IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_external_actions_target_key
  ON external_actions(platform, account, action_type, target_key)
  WHERE target_key IS NOT NULL AND status IN ('reserved', 'uncertain', 'confirmed');
`;

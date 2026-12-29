export const GOAL_SCHEMA=`
CREATE TABLE IF NOT EXISTS goal_runtime_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT NOT NULL CHECK(mode IN ('isolated','rehearsal','active')));
CREATE TABLE IF NOT EXISTS goal_runtime_switch(singleton INTEGER PRIMARY KEY CHECK(singleton=1),stopped INTEGER NOT NULL CHECK(stopped IN (0,1)));
INSERT OR IGNORE INTO goal_runtime_switch VALUES(1,0);
CREATE TABLE IF NOT EXISTS goals(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,definition_json TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('active','paused','completed','archived')));
CREATE TABLE IF NOT EXISTS goal_revisions(goal_id TEXT NOT NULL REFERENCES goals(id),revision INTEGER NOT NULL,definition_json TEXT NOT NULL,PRIMARY KEY(goal_id,revision));
CREATE TABLE IF NOT EXISTS goal_occurrences(goal_id TEXT NOT NULL,goal_revision INTEGER NOT NULL,trigger_key TEXT NOT NULL,trigger_id TEXT NOT NULL,at INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('queued','planning','blocked','dispatched','skipped')),reason TEXT,plan_json TEXT,lease_token TEXT,lease_until INTEGER,
 PRIMARY KEY(goal_id,trigger_key),FOREIGN KEY(goal_id,goal_revision) REFERENCES goal_revisions(goal_id,revision));
CREATE TABLE IF NOT EXISTS goal_runs(id TEXT PRIMARY KEY,goal_id TEXT NOT NULL,goal_revision INTEGER NOT NULL,trigger_key TEXT NOT NULL,definition_json TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('active','verifying','succeeded','failed','cancelled')),mode TEXT NOT NULL CHECK(mode IN ('running','paused','cancelling')),control_revision INTEGER NOT NULL,
 accepted_evidence TEXT,created_at INTEGER NOT NULL,UNIQUE(goal_id,trigger_key),FOREIGN KEY(goal_id,goal_revision) REFERENCES goal_revisions(goal_id,revision));
CREATE TABLE IF NOT EXISTS goal_tasks(id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES goal_runs(id),task_key TEXT NOT NULL,spec_json TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('waiting','ready','running','verifying','succeeded','failed','cancelled')),blocker TEXT,
 accepted_evidence TEXT,attempt_count INTEGER NOT NULL DEFAULT 0,failed_attempts INTEGER NOT NULL DEFAULT 0,UNIQUE(run_id,task_key));
CREATE INDEX IF NOT EXISTS idx_goal_task_ready ON goal_tasks(state,run_id);
CREATE TABLE IF NOT EXISTS goal_workers(id TEXT PRIMARY KEY,revision TEXT NOT NULL,profile_json TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('eligible','draining','quarantined','reclaimed')),cleanup_evidence TEXT,
 CHECK(state<>'reclaimed' OR cleanup_evidence IS NOT NULL));
CREATE TABLE IF NOT EXISTS goal_worker_versions(worker_id TEXT NOT NULL REFERENCES goal_workers(id),revision TEXT NOT NULL,profile_json TEXT NOT NULL,PRIMARY KEY(worker_id,revision));
CREATE TABLE IF NOT EXISTS goal_worker_limits(singleton INTEGER PRIMARY KEY CHECK(singleton=1),active_slots INTEGER NOT NULL,temp_global INTEGER NOT NULL,temp_per_run INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS goal_model_capacity_catalog(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,snapshot_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goal_model_capacity(connection_id TEXT PRIMARY KEY,connection_version INTEGER NOT NULL,capacity INTEGER NOT NULL CHECK(capacity>=0));
CREATE TABLE IF NOT EXISTS goal_attempts(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES goal_tasks(id),worker_id TEXT NOT NULL,worker_revision TEXT NOT NULL,
 number INTEGER NOT NULL,lease_token TEXT NOT NULL UNIQUE,lease_until INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('running','ended','interrupted','suspended')),
 stop_evidence TEXT,observation TEXT,effect_resolution TEXT CHECK(effect_resolution IS NULL OR effect_resolution IN ('none','confirmed')),planned_stop INTEGER NOT NULL DEFAULT 0,checkpoint_id TEXT,
 started_at INTEGER NOT NULL,UNIQUE(task_id,number),FOREIGN KEY(worker_id,worker_revision) REFERENCES goal_worker_versions(worker_id,revision));
CREATE UNIQUE INDEX IF NOT EXISTS idx_goal_task_unstopped ON goal_attempts(task_id) WHERE stop_evidence IS NULL;
CREATE INDEX IF NOT EXISTS idx_goal_attempt_workers ON goal_attempts(worker_id,stop_evidence);
CREATE TABLE IF NOT EXISTS goal_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,run_id TEXT,subject_id TEXT NOT NULL,type TEXT NOT NULL,detail_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goal_checkpoints(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),remaining TEXT NOT NULL,completed_json TEXT NOT NULL,at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS goal_artifacts(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES goal_tasks(id),attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),artifact_key TEXT NOT NULL,
 content TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('staged','accepted','discarded')),UNIQUE(attempt_id,artifact_key));
CREATE TABLE IF NOT EXISTS goal_action_intents(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES goal_tasks(id),action_key TEXT NOT NULL,operation_digest TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('reserved','unknown','confirmed','failed_safe')),evidence TEXT,operation_json TEXT,UNIQUE(task_id,action_key));
CREATE TABLE IF NOT EXISTS goal_action_attempts(action_id TEXT NOT NULL REFERENCES goal_action_intents(id),attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),state TEXT NOT NULL CHECK(state IN ('reserved','unknown','confirmed','failed_safe')),evidence TEXT,PRIMARY KEY(action_id,attempt_id));
`;

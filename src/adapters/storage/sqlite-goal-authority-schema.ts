export const GOAL_AUTHORITY_SCHEMA=`
CREATE TABLE IF NOT EXISTS goal_authorizations(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,goal_id TEXT NOT NULL REFERENCES goals(id),goal_revision INTEGER NOT NULL,root_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goal_authorization_versions(id TEXT NOT NULL,revision INTEGER NOT NULL,root_json TEXT NOT NULL,PRIMARY KEY(id,revision));
CREATE TABLE IF NOT EXISTS goal_task_authorizations(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES goal_tasks(id),child_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goal_approvals(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES goal_tasks(id),root_id TEXT NOT NULL,root_revision INTEGER NOT NULL,child_id TEXT NOT NULL,operation_key TEXT NOT NULL,operation_json TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','expired','cancelled')),expires_at INTEGER NOT NULL,used_at INTEGER,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS goal_suspensions(task_id TEXT PRIMARY KEY REFERENCES goal_tasks(id),attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),approval_id TEXT NOT NULL REFERENCES goal_approvals(id),checkpoint_id TEXT NOT NULL REFERENCES goal_checkpoints(id));
CREATE TABLE IF NOT EXISTS goal_scope_requests(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES goal_tasks(id),attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),root_id TEXT NOT NULL,root_revision INTEGER NOT NULL,operation_json TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN('pending','approved','rejected','cancelled')),created_at INTEGER NOT NULL,checkpoint_id TEXT REFERENCES goal_checkpoints(id));
CREATE UNIQUE INDEX IF NOT EXISTS idx_goal_scope_pending ON goal_scope_requests(task_id) WHERE state='pending';
CREATE UNIQUE INDEX IF NOT EXISTS idx_goal_approval_pending ON goal_approvals(task_id,root_id,root_revision,child_id,operation_key) WHERE state IN ('pending','approved') AND used_at IS NULL;
`;

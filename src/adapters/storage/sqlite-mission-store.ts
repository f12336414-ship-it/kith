import type { DatabaseSync } from 'node:sqlite';
import type {
  MissionDetailRecord,
  MissionNodeRecord,
  MissionNodeStatus,
  MissionRecord,
  MissionRepo,
  MissionStatus,
  TempRoleRunEntry,
  TempRoleStatsRecord,
} from '../../contracts/mission-types.js';
import type { TaskRecord } from '../../contracts/types.js';
import { createTaskInTx } from './sqlite-task-store.js';

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function mapMissionRow(row: Record<string, unknown>): MissionRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    goal: String(row.goal),
    originScopeId: String(row.origin_scope_id || 'main'),
    status: String(row.status) as MissionStatus,
    maxNodes: Number(row.max_nodes ?? 8),
    maxRetries: Number(row.max_retries ?? 2),
    ...(row.summary != null ? { summary: String(row.summary) } : {}),
    ...(row.failure_reason != null ? { failureReason: String(row.failure_reason) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.finished_at != null ? { finishedAt: String(row.finished_at) } : {}),
    ...(row.node_count != null ? { nodeCount: Number(row.node_count) } : {}),
    ...(row.done_count != null ? { doneCount: Number(row.done_count) } : {}),
    ...(row.running_count != null ? { runningCount: Number(row.running_count) } : {}),
    ...(row.failed_count != null ? { failedCount: Number(row.failed_count) } : {}),
  };
}

function mapNodeRow(row: Record<string, unknown>): MissionNodeRecord {
  return {
    id: String(row.id),
    missionId: String(row.mission_id),
    nodeKey: String(row.node_key),
    title: String(row.title),
    objective: String(row.objective),
    workerType: String(row.worker_type) as 'workstream' | 'temp',
    ...(row.target_slug != null ? { targetSlug: String(row.target_slug) } : {}),
    ...(row.temp_role != null ? { tempRole: String(row.temp_role) } : {}),
    dependsOn: parseStringArray(row.depends_on_json),
    status: String(row.status) as MissionNodeStatus,
    ...(row.task_id != null ? { taskId: String(row.task_id) } : {}),
    attempt: Number(row.attempt ?? 0),
    maxRetries: Number(row.max_retries ?? 2),
    ...(row.output_summary != null ? { outputSummary: String(row.output_summary) } : {}),
    outputArtifacts: parseStringArray(row.output_artifacts_json),
    ...(row.error_message != null ? { errorMessage: String(row.error_message) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.finished_at != null ? { finishedAt: String(row.finished_at) } : {}),
  };
}

const SELECT_MISSION_COUNTS = `SELECT m.*,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id) AS node_count,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id AND n.status = 'done') AS done_count,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id AND n.status = 'running') AS running_count,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id AND n.status = 'failed') AS failed_count
  FROM missions m`;

export class SqliteMissionStore implements MissionRepo {
  constructor(private readonly db: DatabaseSync) {}

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const res = fn();
      this.db.exec('COMMIT;');
      return res;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  createMissionWithNodes(mission: MissionRecord, nodes: readonly MissionNodeRecord[]): void {
    this.tx(() => {
      this.db.prepare(
        `INSERT INTO missions (id, title, goal, origin_scope_id, status, max_nodes, max_retries, summary, failure_reason, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        mission.id, mission.title, mission.goal, mission.originScopeId, mission.status,
        mission.maxNodes, mission.maxRetries, mission.summary ?? null, mission.failureReason ?? null,
        mission.createdAt, mission.updatedAt, mission.finishedAt ?? null,
      );
      const insertNode = this.db.prepare(
        `INSERT INTO mission_nodes (id, mission_id, node_key, title, objective, worker_type, target_slug, temp_role, depends_on_json, status, task_id, attempt, max_retries, output_summary, output_artifacts_json, error_message, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const n of nodes) {
        insertNode.run(
          n.id, n.missionId, n.nodeKey, n.title, n.objective, n.workerType,
          n.targetSlug ?? null, n.tempRole ?? null, JSON.stringify(n.dependsOn),
          n.status, n.taskId ?? null, n.attempt, n.maxRetries, n.outputSummary ?? null,
          JSON.stringify(n.outputArtifacts), n.errorMessage ?? null, n.createdAt, n.updatedAt, n.finishedAt ?? null,
        );
      }
    });
  }

  bindNodeTaskInTx(nodeId: string, attempt: number, task: TaskRecord): MissionNodeRecord | null {
    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM mission_nodes WHERE id = ?').get(nodeId) as Record<string, unknown> | undefined;
      if (!existing || String(existing.status) !== 'pending') return null;
      createTaskInTx(this.db, task);
      const now = new Date().toISOString();
      this.db.prepare(
        `UPDATE mission_nodes SET status = 'running', task_id = ?, attempt = ?, error_message = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`,
      ).run(task.id, attempt, now, nodeId);
      const updated = this.db.prepare('SELECT * FROM mission_nodes WHERE id = ?').get(nodeId) as Record<string, unknown> | undefined;
      return updated ? mapNodeRow(updated) : null;
    });
  }

  settleNodeAttempt(input: {
    nodeId: string;
    status: MissionNodeStatus;
    outputSummary?: string;
    outputArtifacts?: string[];
    errorMessage?: string;
    finishedAt?: string;
    tempRoleRecord?: TempRoleRunEntry;
  }): MissionNodeRecord | null {
    return this.tx(() => {
      const now = new Date().toISOString();
      const finished = input.status === 'done' || input.status === 'failed' || input.status === 'cancelled' || input.status === 'skipped'
        ? (input.finishedAt ?? now)
        : null;
      this.db.prepare(
        `UPDATE mission_nodes
         SET status = ?, output_summary = COALESCE(?, output_summary), output_artifacts_json = COALESCE(?, output_artifacts_json),
             error_message = ?, finished_at = COALESCE(?, finished_at), updated_at = ?
         WHERE id = ?`,
      ).run(
        input.status,
        input.outputSummary ?? null,
        input.outputArtifacts ? JSON.stringify(input.outputArtifacts) : null,
        input.errorMessage ?? null,
        finished,
        now,
        input.nodeId,
      );
      if (input.tempRoleRecord) {
        const rec = input.tempRoleRecord;
        this.db.prepare(
          `INSERT OR IGNORE INTO temp_role_history (id, role_slug, role_title, mission_id, node_id, task_id, status, summary, artifacts_json, promoted_slug, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        ).run(
          rec.id, rec.roleSlug, rec.roleTitle, rec.missionId, rec.nodeId, rec.taskId,
          rec.status, rec.summary ?? null, JSON.stringify(rec.artifacts), rec.createdAt,
        );
      }
      const updated = this.db.prepare('SELECT * FROM mission_nodes WHERE id = ?').get(input.nodeId) as Record<string, unknown> | undefined;
      return updated ? mapNodeRow(updated) : null;
    });
  }

  listMissions(limit = 30): MissionRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db.prepare(`${SELECT_MISSION_COUNTS} ORDER BY m.created_at DESC LIMIT ?`).all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map(mapMissionRow);
  }

  listActiveMissions(): MissionRecord[] {
    const rows = this.db.prepare(`${SELECT_MISSION_COUNTS} WHERE m.status IN ('active', 'paused') ORDER BY m.created_at ASC`).all() as Array<Record<string, unknown>>;
    return rows.map(mapMissionRow);
  }

  getMissionDetail(missionId: string): MissionDetailRecord | null {
    const mRow = this.db.prepare(`${SELECT_MISSION_COUNTS} WHERE m.id = ?`).get(missionId) as Record<string, unknown> | undefined;
    if (!mRow) return null;
    const nRows = this.db.prepare('SELECT * FROM mission_nodes WHERE mission_id = ? ORDER BY created_at ASC, node_key ASC').all(missionId) as Array<Record<string, unknown>>;
    return { mission: mapMissionRow(mRow), nodes: nRows.map(mapNodeRow) };
  }

  findNodeByTaskId(taskId: string): MissionNodeRecord | null {
    const row = this.db.prepare('SELECT * FROM mission_nodes WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1').get(taskId) as Record<string, unknown> | undefined;
    return row ? mapNodeRow(row) : null;
  }

  updateMissionStatus(
    missionId: string,
    status: MissionStatus,
    patch?: { summary?: string; failureReason?: string; finishedAt?: string },
  ): MissionRecord | null {
    const now = new Date().toISOString();
    const finished = status === 'done' || status === 'failed' || status === 'cancelled'
      ? (patch?.finishedAt ?? now)
      : null;
    this.db.prepare(
      `UPDATE missions
       SET status = ?, summary = COALESCE(?, summary), failure_reason = ?, finished_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(status, patch?.summary ?? null, patch?.failureReason ?? null, finished, now, missionId);
    const row = this.db.prepare(`${SELECT_MISSION_COUNTS} WHERE m.id = ?`).get(missionId) as Record<string, unknown> | undefined;
    return row ? mapMissionRow(row) : null;
  }

  resetNodeForRetry(nodeId: string, errorMessage?: string): MissionNodeRecord | null {
    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE mission_nodes SET status = 'pending', task_id = NULL, error_message = ?, finished_at = NULL, updated_at = ? WHERE id = ?`,
    ).run(errorMessage ?? null, now, nodeId);
    const row = this.db.prepare('SELECT * FROM mission_nodes WHERE id = ?').get(nodeId) as Record<string, unknown> | undefined;
    return row ? mapNodeRow(row) : null;
  }

  cancelPendingNodes(missionId: string, reason = 'Mission cancelled'): number {
    const now = new Date().toISOString();
    return Number(this.db.prepare(
      `UPDATE mission_nodes SET status = 'cancelled', error_message = COALESCE(error_message, ?), finished_at = ?, updated_at = ?
       WHERE mission_id = ? AND status IN ('pending', 'running')`,
    ).run(reason, now, now, missionId).changes ?? 0);
  }

  listTempRoleStats(): TempRoleStatsRecord[] {
    const rows = this.db.prepare(
      `SELECT role_slug,
              MAX(role_title) AS latest_title,
              COUNT(*) AS runs,
              SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS wins,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS fails,
              MAX(promoted_slug) AS promoted_slug,
              MAX(created_at) AS last_run_at,
              (SELECT h2.summary FROM temp_role_history h2 WHERE h2.role_slug = h.role_slug AND h2.summary IS NOT NULL ORDER BY h2.created_at DESC LIMIT 1) AS latest_summary
       FROM temp_role_history h
       GROUP BY role_slug
       ORDER BY wins DESC, last_run_at DESC`,
    ).all() as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const wins = Number(r.wins ?? 0);
      const promotedSlug = r.promoted_slug != null ? String(r.promoted_slug) : undefined;
      return {
        roleSlug: String(r.role_slug),
        latestTitle: String(r.latest_title ?? r.role_slug),
        runs: Number(r.runs ?? 0),
        wins,
        fails: Number(r.fails ?? 0),
        ...(r.latest_summary != null ? { latestSummary: String(r.latest_summary) } : {}),
        ...(promotedSlug ? { promotedSlug } : {}),
        lastRunAt: String(r.last_run_at ?? ''),
        suggestedPromotion: wins >= 3 && !promotedSlug,
      };
    });
  }

  markTempRolePromoted(roleSlug: string, promotedSlug: string): void {
    this.db.prepare('UPDATE temp_role_history SET promoted_slug = ? WHERE role_slug = ?').run(promotedSlug, roleSlug);
  }
}

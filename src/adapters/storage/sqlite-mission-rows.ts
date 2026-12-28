import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_MISSION_ACCEPTANCE_CRITERIA } from '../../contracts/mission-types.js';
import type {
  MissionNodeRecord,
  MissionNodeStatus,
  MissionRecord,
  MissionStatus,
  TempRoleStatsRecord,
} from '../../contracts/mission-types.js';

export const SELECT_MISSION_COUNTS = `SELECT m.*,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id) AS node_count,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id AND n.status = 'done') AS done_count,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id AND n.status = 'running') AS running_count,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id AND n.status = 'failed') AS failed_count,
  (SELECT COUNT(*) FROM mission_nodes n WHERE n.mission_id = m.id AND n.status = 'needs_review') AS review_count
  FROM missions m`;

export function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function mapMissionRow(row: Record<string, unknown>): MissionRecord {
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
    ...(row.review_count != null ? { reviewCount: Number(row.review_count) } : {}),
  };
}

export function mapNodeRow(row: Record<string, unknown>): MissionNodeRecord {
  const acceptanceCriteria = parseStringArray(row.acceptance_criteria_json);
  return {
    id: String(row.id),
    missionId: String(row.mission_id),
    nodeKey: String(row.node_key),
    title: String(row.title),
    objective: String(row.objective),
    acceptanceCriteria: acceptanceCriteria.length ? acceptanceCriteria : [...DEFAULT_MISSION_ACCEPTANCE_CRITERIA],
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

export function queryTempRoleStats(db: DatabaseSync): TempRoleStatsRecord[] {
  const rows = db.prepare(
    `SELECT role_slug,
            (SELECT h3.role_title FROM temp_role_history h3 WHERE h3.role_slug = h.role_slug ORDER BY h3.created_at DESC, h3.rowid DESC LIMIT 1) AS latest_title,
            COUNT(*) AS runs,
            SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS fails,
            MAX(promoted_slug) AS promoted_slug,
            MAX(created_at) AS last_run_at,
            (SELECT h2.summary FROM temp_role_history h2 WHERE h2.role_slug = h.role_slug AND h2.summary IS NOT NULL ORDER BY h2.created_at DESC, h2.rowid DESC LIMIT 1) AS latest_summary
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

export function setTempRolePromoted(db: DatabaseSync, roleSlug: string, promotedSlug: string): void {
  db.prepare('UPDATE temp_role_history SET promoted_slug = ? WHERE role_slug = ?').run(promotedSlug, roleSlug);
}

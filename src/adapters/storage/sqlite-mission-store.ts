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
import { assessMissionAttempt, canRetryMissionAttempt, missionTaskMatchesNode } from '../../contracts/mission-evidence.js';
import { readMissionAttemptInTx } from './sqlite-mission-evidence.js';
import { mapMissionRow, mapNodeRow, queryTempRoleStats, SELECT_MISSION_COUNTS, setTempRolePromoted } from './sqlite-mission-rows.js';
import { createTaskInTx } from './sqlite-task-store.js';
import { enqueueMissionNodeOutboxInTx, enqueueMissionOutboxInTx } from './sqlite-memory-outbox.js';

const TERMINAL_MISSION_STATUSES = new Set(['done', 'failed', 'cancelled']);

export class SqliteMissionStore implements MissionRepo {
  constructor(private readonly db: DatabaseSync, private readonly workspaceDir?: string) {}
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const res = fn();
      this.db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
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
        `INSERT INTO mission_nodes (id, mission_id, node_key, title, objective, acceptance_criteria_json, worker_type, target_slug, temp_role, depends_on_json, status, task_id, attempt, max_retries, output_summary, output_artifacts_json, error_message, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const n of nodes) {
        insertNode.run(
          n.id, n.missionId, n.nodeKey, n.title, n.objective, JSON.stringify(n.acceptanceCriteria ?? []), n.workerType,
          n.targetSlug ?? null, n.tempRole ?? null, JSON.stringify(n.dependsOn),
          n.status, n.taskId ?? null, n.attempt, n.maxRetries, n.outputSummary ?? null,
          JSON.stringify(n.outputArtifacts), n.errorMessage ?? null, n.createdAt, n.updatedAt, n.finishedAt ?? null,
        );
      }
    });
  }
  private bindPendingNodeInTx(nodeId: string, attempt: number, task: TaskRecord, insertTask?: () => void): MissionNodeRecord | null {
    const existing = this.db.prepare(
      `SELECT n.*, m.status AS mission_status
       FROM mission_nodes n
       JOIN missions m ON m.id = n.mission_id
       WHERE n.id = ?`,
    ).get(nodeId) as Record<string, unknown> | undefined;
    if (!existing || String(existing.status) !== 'pending' || String(existing.mission_status) !== 'active') return null;
    if (Number(existing.attempt ?? 0) + 1 !== attempt) return null;
    const node = mapNodeRow(existing);
    if (!missionTaskMatchesNode(task,node,attempt)) return null;
    const statuses = this.db.prepare('SELECT node_key,status FROM mission_nodes WHERE mission_id=?').all(node.missionId);
    if (!node.dependsOn.every(key => statuses.some(s => s.node_key === key && s.status === 'done'))) return null;
    insertTask?.();
    const taskId = task.id;
    const now = new Date().toISOString();
    const res = this.db.prepare(
      `UPDATE mission_nodes SET status = 'running', task_id = ?, attempt = ?, error_message = NULL, finished_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'pending' AND attempt = ?`,
    ).run(taskId, attempt, now, nodeId, attempt - 1);
    if (Number(res.changes ?? 0) !== 1) return null;
    const updated = this.db.prepare('SELECT * FROM mission_nodes WHERE id = ?').get(nodeId) as Record<string, unknown> | undefined;
    if (!updated) return null;
    const mapped = mapNodeRow(updated);
    enqueueMissionNodeOutboxInTx(this.db, mapped, this.workspaceDir);
    return mapped;
  }
  bindNodeTaskInTx(nodeId: string, attempt: number, task: TaskRecord): MissionNodeRecord | null {
    return this.tx(() => this.bindPendingNodeInTx(nodeId, attempt, task, () => createTaskInTx(this.db, task, this.workspaceDir)));
  }
  bindExistingNodeTask(nodeId: string, attempt: number, taskId: string): MissionNodeRecord | null {
    return this.tx(() => {
      const { task } = readMissionAttemptInTx(this.db, taskId);
      return task ? this.bindPendingNodeInTx(nodeId, attempt, task) : null;
    });
  }
  markNodeDispatchFailed(nodeId: string, errorMessage: string, finishedAt?: string): MissionNodeRecord | null {
    return this.tx(() => {
      const now = finishedAt ?? new Date().toISOString();
      const res = this.db.prepare(
        `UPDATE mission_nodes
         SET status = 'failed', task_id = NULL, error_message = ?, finished_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      ).run(errorMessage.slice(0, 400), now, now, nodeId);
      if (Number(res.changes ?? 0) !== 1) return null;
      const updated = this.db.prepare('SELECT * FROM mission_nodes WHERE id = ?').get(nodeId) as Record<string, unknown> | undefined;
      return updated ? mapNodeRow(updated) : null;
    });
  }
  settleNodeAttempt(input: {
    nodeId: string;
    expectedTaskId?: string;
    expectedState?: 'running' | 'needs_review';
    status: MissionNodeStatus;
    outputSummary?: string;
    outputArtifacts?: string[];
    errorMessage?: string;
    finishedAt?: string;
    tempRoleRecord?: TempRoleRunEntry;
  }): MissionNodeRecord | null {
    return this.tx(() => {
      const now = new Date().toISOString();
      const expectedState = input.expectedState ?? 'running';
      if (expectedState !== 'running' && (expectedState !== 'needs_review' || input.status !== 'done' || !input.expectedTaskId)) return null;
      const bound = this.db.prepare('SELECT * FROM mission_nodes WHERE id=? AND status=? AND task_id IS ?').get(input.nodeId,expectedState,input.expectedTaskId ?? null);
      if (!bound || (!input.expectedTaskId && input.status !== 'needs_review')) return null;
      if (input.status === 'pending' || input.status === 'done') {
        if (!input.expectedTaskId) throw new Error('Mission settlement requires the bound attempt');
        const {task,actions} = readMissionAttemptInTx(this.db,input.expectedTaskId);
        if (!missionTaskMatchesNode(task,mapNodeRow(bound)) || (input.status === 'pending' ? assessMissionAttempt(task,actions).status !== 'failed' : assessMissionAttempt(task,actions).status !== 'done')) {
          throw new Error('Mission attempt receipt or side-effect state is not safe for settlement');
        }
      }
      const isPending = input.status === 'pending';
      const isTerminal = input.status === 'done' || input.status === 'failed' || input.status === 'cancelled' || input.status === 'skipped';
      const finished = isTerminal ? (input.finishedAt ?? now) : null;
      const whereGuard = ' AND status = ? AND task_id IS ?';
      const taskSet = isPending ? 'task_id = NULL, finished_at = NULL,' : 'finished_at = COALESCE(?, finished_at),';
      const sql = `UPDATE mission_nodes
         SET status = ?, output_summary = COALESCE(?, output_summary),
             output_artifacts_json = COALESCE(?, output_artifacts_json),
             error_message = ?, ${taskSet} updated_at = ?
         WHERE id = ?${whereGuard} AND EXISTS (SELECT 1 FROM missions WHERE missions.id=mission_nodes.mission_id AND missions.status IN ('active','paused'))`;
      const params = [
        input.status,
        input.outputSummary ?? null,
        input.outputArtifacts ? JSON.stringify(input.outputArtifacts) : null,
        input.errorMessage ?? null,
        ...(isPending ? [] : [finished]),
        now,
        input.nodeId,
        expectedState,input.expectedTaskId ?? null,
      ];
      const res = this.db.prepare(sql).run(...params);
      if (Number(res.changes ?? 0) !== 1) return null;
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
      if (!updated) return null;
      const mapped = mapNodeRow(updated);
      enqueueMissionNodeOutboxInTx(this.db, mapped, this.workspaceDir);
      if (input.status === 'needs_review') {
        this.db.prepare("UPDATE missions SET status='paused',failure_reason=?,updated_at=? WHERE id=? AND status IN ('active','paused')")
          .run(input.errorMessage ?? '需要人工核对',now,mapped.missionId);
        const mission = this.db.prepare(`${SELECT_MISSION_COUNTS} WHERE m.id=?`).get(mapped.missionId);
        if (mission) enqueueMissionOutboxInTx(this.db,mapMissionRow(mission));
      }
      return mapped;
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
  updateMissionStatus(missionId: string, status: MissionStatus, patch?: { summary?: string; failureReason?: string; finishedAt?: string }): MissionRecord | null {
    return this.tx(() => {
      const now = new Date().toISOString();
      const finished = TERMINAL_MISSION_STATUSES.has(status) ? (patch?.finishedAt ?? now) : null;
      this.db.prepare(`UPDATE missions SET status = ?, summary = COALESCE(?, summary), failure_reason = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status IN ('active','paused')`)
        .run(status, patch?.summary ?? null, patch?.failureReason ?? null, finished, now, missionId);
      const row = this.db.prepare(`${SELECT_MISSION_COUNTS} WHERE m.id = ?`).get(missionId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const mapped = mapMissionRow(row);
      enqueueMissionOutboxInTx(this.db, mapped);
      return mapped;
    });
  }
  retryNodeAtomic(
    missionId: string,
    nodeId: string,
    errorMessage = 'Manual retry requested',
    allowRunning = false,
  ): { mission: MissionRecord; node: MissionNodeRecord; previousTaskId?: string } | null {
    return this.tx(() => {
      const mRow = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(missionId) as Record<string, unknown> | undefined;
      if (!mRow) return null;
      if (String(mRow.status) === 'cancelled') {
        throw new Error('已取消的协作单不支持单步重跑');
      }
      const nRows = this.db.prepare('SELECT * FROM mission_nodes WHERE mission_id = ?').all(missionId) as Array<Record<string, unknown>>;
      const nodes = nRows.map(mapNodeRow);
      const target = nodes.find((n) => n.id === nodeId);
      const retryable = target && (target.status === 'failed' || target.status === 'cancelled' || target.status === 'needs_review' || (allowRunning && target.status === 'running'));
      if (!retryable) {
        throw new Error('仅支持重跑已失败、已取消或待人工核对的节点');
      }
      const statusByKey = new Map(nodes.map((n) => [n.nodeKey, n.status]));
      const unmet = target.dependsOn.filter((dep) => statusByKey.get(dep) !== 'done');
      if (unmet.length > 0) {
        throw new Error(`上游依赖未完成（${unmet.join(', ')}），无法重跑该节点`);
      }
      if (target.taskId) {
        const {task,actions} = readMissionAttemptInTx(this.db,target.taskId);
        if (!missionTaskMatchesNode(task,target) || !canRetryMissionAttempt(task,actions,true)) throw new Error('原步骤存在副作用、未核实动作、绑定异常或缺失回执，禁止重跑');
      } else if (target.attempt > 0) throw new Error('原任务缺失，无法确认重跑安全');
      const stillPaused = nodes.some(n => n.id !== nodeId && (n.status === 'needs_review' ||
        n.status === 'running' && n.taskId && readMissionAttemptInTx(this.db,n.taskId).task?.status === 'needs_human_check'));
      const now = new Date().toISOString();
      const res = this.db.prepare(
        `UPDATE mission_nodes
         SET status = 'pending', task_id = NULL, error_message = ?, finished_at = NULL, updated_at = ?
         WHERE id = ? AND mission_id = ? AND status = ? AND task_id IS ?`,
      ).run(errorMessage, now, nodeId, missionId, target.status,target.taskId ?? null);
      if (Number(res.changes ?? 0) !== 1) {
        throw new Error('节点状态已变更，请刷新后重试');
      }
      this.db.prepare(
        `UPDATE missions SET status = ?, failure_reason = ?, finished_at = NULL, updated_at = ? WHERE id = ?`,
      ).run(stillPaused ? 'paused' : 'active',stillPaused ? '其他步骤仍需核对' : null,now, missionId);
      const updatedMission = this.db.prepare(`${SELECT_MISSION_COUNTS} WHERE m.id = ?`).get(missionId) as Record<string, unknown>;
      const updatedNode = this.db.prepare('SELECT * FROM mission_nodes WHERE id = ?').get(nodeId) as Record<string, unknown>;
      return {
        mission: mapMissionRow(updatedMission),
        node: mapNodeRow(updatedNode),
        ...(target.taskId ? { previousTaskId: target.taskId } : {}),
      };
    });
  }

  cancelPendingNodes(missionId: string, reason = 'Mission cancelled'): number {
    const now = new Date().toISOString();
    return Number(this.db.prepare(
      `UPDATE mission_nodes SET status = 'cancelled', error_message = COALESCE(error_message, ?), finished_at = ?, updated_at = ?
       WHERE mission_id = ? AND status IN ('pending', 'running', 'needs_review')`,
    ).run(reason, now, now, missionId).changes ?? 0);
  }

  cancelMissionAtomic(
    missionId: string,
    reason = 'Mission cancelled',
  ): { mission: MissionRecord; transitioned: boolean; runningTaskIds: string[] } | null {
    return this.tx(() => {
      const mRow = this.db.prepare(`${SELECT_MISSION_COUNTS} WHERE m.id = ?`).get(missionId) as Record<string, unknown> | undefined;
      if (!mRow) return null;
      if (TERMINAL_MISSION_STATUSES.has(String(mRow.status))) {
        return { mission: mapMissionRow(mRow), transitioned: false, runningTaskIds: [] };
      }
      const runningRows = this.db.prepare(`SELECT task_id FROM mission_nodes WHERE mission_id = ? AND status IN ('running','needs_review') AND task_id IS NOT NULL`).all(missionId) as Array<Record<string, unknown>>;
      const runningTaskIds = runningRows.map((r) => String(r.task_id)).filter(Boolean);
      const now = new Date().toISOString();
      this.db.prepare(`UPDATE mission_nodes SET status = 'cancelled', error_message = COALESCE(error_message, ?), finished_at = ?, updated_at = ? WHERE mission_id = ? AND status IN ('pending', 'running', 'needs_review')`).run(reason, now, now, missionId);
      this.db.prepare(`UPDATE missions SET status = 'cancelled', failure_reason = ?, finished_at = ?, updated_at = ? WHERE id = ?`).run(reason, now, now, missionId);
      const updated = this.db.prepare(`${SELECT_MISSION_COUNTS} WHERE m.id = ?`).get(missionId) as Record<string, unknown>;
      const mission = mapMissionRow(updated);
      enqueueMissionOutboxInTx(this.db, mission);
      return { mission, transitioned: true, runningTaskIds };
    });
  }

  listTempRoleStats(): TempRoleStatsRecord[] {
    return queryTempRoleStats(this.db);
  }

  markTempRolePromoted(roleSlug: string, promotedSlug: string): void {
    setTempRolePromoted(this.db, roleSlug, promotedSlug);
  }
}

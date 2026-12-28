import { nextMonitorLocalOccurrence, parseMonitorLocalSchedule } from '../../contracts/monitor-calendar.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  EventInboxRecord,
  EventPriority,
  EventSubscriptionRecord,
  EventSubscriptionRepo,
  MonitorPlanKind,
  MonitorPlanRecord,
  MonitorPlanRepo,
  MonitorPlanStatus,
  MonitorPollCommitInput,
  UpsertMonitorPlanInput,
  UpsertSubscriptionInput,
} from '../../contracts/ports.js';
import { ingestEventInTx } from './sqlite-event-store.js';
import { recordSignalIfMatchInTx } from './sqlite-proactive-store.js';

function mapPlanRow(row: Record<string, unknown>): MonitorPlanRecord {
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    platform: String(row.platform),
    kind: String(row.kind) as MonitorPlanKind,
    target: String(row.target),
    eventType: String(row.event_type),
    intervalSec: Number(row.interval_sec),
    scheduleLocalTime: typeof row.schedule_local_time==='string' ? row.schedule_local_time : undefined,
    scheduleTimeZone: typeof row.schedule_time_zone==='string' ? row.schedule_time_zone : undefined,
    priority: Number(row.priority ?? 1) as EventPriority,
    allowNetwork: Boolean(row.allow_network),
    configJson: typeof row.config_json === 'string' ? row.config_json : undefined,
    status: String(row.status) as MonitorPlanStatus,
    planRevision: Number(row.plan_revision ?? 1),
    scheduleGeneration: typeof row.schedule_generation === 'string' ? row.schedule_generation : undefined,
    cursor: typeof row.cursor === 'string' ? row.cursor : undefined,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    lastCheckAt: typeof row.last_check_at === 'string' ? row.last_check_at : undefined,
    lastSuccessAt: typeof row.last_success_at === 'string' ? row.last_success_at : undefined,
    lastEventAt: typeof row.last_event_at === 'string' ? row.last_event_at : undefined,
    lastError: typeof row.last_error === 'string' ? row.last_error : undefined,
    nextRunAt: String(row.next_run_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapSubRow(row: Record<string, unknown>): EventSubscriptionRecord {
  return {
    id: String(row.id),
    source: String(row.source),
    eventType: String(row.event_type),
    platform: typeof row.platform === 'string' ? row.platform : undefined,
    matchPattern: typeof row.match_pattern === 'string' ? row.match_pattern : undefined,
    targetSlug: String(row.target_slug),
    priority: Number(row.priority ?? 1) as EventPriority,
    enabled: Boolean(row.enabled),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export class SqliteMonitorStore implements MonitorPlanRepo, EventSubscriptionRepo {
  constructor(private readonly db: DatabaseSync) {}

  upsertPlan(input: UpsertMonitorPlanInput, ownerSlug?: string): MonitorPlanRecord {
    const now = new Date().toISOString();
    const id = input.id?.trim() || `plan_${randomUUID().slice(0, 10)}`;
    const existing = this.getPlan(id);
    if (ownerSlug && input.slug !== ownerSlug) {
      throw new Error('不能跨工位修改监控计划');
    }
    if (existing && (existing.slug !== input.slug || (ownerSlug && existing.slug !== ownerSlug))) {
      throw new Error('不能跨工位修改或劫持其他工位的监控计划');
    }
    const intervalSec = Math.max(30, Math.round(input.intervalSec ?? existing?.intervalSec ?? 300));
    const priority = input.priority ?? existing?.priority ?? 1;
    const allowNetwork = input.allowNetwork ?? existing?.allowNetwork ?? false;
    const status = input.status ?? existing?.status ?? 'active';
    const supplied=input.scheduleLocalTime!==undefined || input.scheduleTimeZone!==undefined;
    if (supplied && !(input.scheduleLocalTime===null && input.scheduleTimeZone===null) && input.kind!=='scheduled_task') throw new Error('Daily schedule is only valid for scheduled_task');
    const daily = input.kind!=='scheduled_task' || (input.scheduleLocalTime===null && input.scheduleTimeZone===null)
      ? undefined : supplied ? parseMonitorLocalSchedule(input.scheduleLocalTime,input.scheduleTimeZone)
        : existing?.scheduleLocalTime ? parseMonitorLocalSchedule(existing.scheduleLocalTime,existing.scheduleTimeZone) : undefined;
    const changed=existing?.scheduleLocalTime!==daily?.scheduleLocalTime || existing?.scheduleTimeZone!==daily?.scheduleTimeZone;
    const nextRunAt = input.nextRunAt ?? (daily && (!existing || changed) ? nextMonitorLocalOccurrence(daily,Date.parse(now)) : changed ? now : existing?.nextRunAt ?? now);

    if (existing) {
      this.db.prepare(
        `UPDATE monitor_plans
         SET slug = ?, name = ?, platform = ?, kind = ?, target = ?, event_type = ?,
             interval_sec = ?, schedule_local_time = ?, schedule_time_zone = ?, priority = ?, allow_network = ?, config_json = ?,
             status = ?, next_run_at = ?, plan_revision = plan_revision + 1, updated_at = ?
         WHERE id = ?`
      ).run(
        input.slug, input.name, input.platform, input.kind, input.target, input.eventType,
        intervalSec, daily?.scheduleLocalTime ?? null, daily?.scheduleTimeZone ?? null, priority, allowNetwork ? 1 : 0, input.configJson ?? existing.configJson ?? null,
        status, nextRunAt, now, id
      );
    } else {
      this.db.prepare(
        `INSERT INTO monitor_plans (
          id, slug, name, platform, kind, target, event_type, interval_sec, schedule_local_time, schedule_time_zone, priority,
          allow_network, config_json, status, plan_revision, consecutive_failures, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`
      ).run(
        id, input.slug, input.name, input.platform, input.kind, input.target, input.eventType,
        intervalSec, daily?.scheduleLocalTime ?? null, daily?.scheduleTimeZone ?? null, priority, allowNetwork ? 1 : 0, input.configJson ?? null,
        status, nextRunAt, now, now
      );
    }
    return this.getPlan(id)!;
  }

  getPlan(id: string): MonitorPlanRecord | null {
    const row = this.db.prepare(`SELECT * FROM monitor_plans WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? mapPlanRow(row) : null;
  }

  listPlans(slug?: string): MonitorPlanRecord[] {
    const rows = slug
      ? this.db.prepare(`SELECT * FROM monitor_plans WHERE slug = ? ORDER BY priority ASC, name ASC`).all(slug)
      : this.db.prepare(`SELECT * FROM monitor_plans ORDER BY slug ASC, priority ASC, name ASC`).all();
    return rows.map((r) => mapPlanRow(r as Record<string, unknown>));
  }

  listDuePlans(nowIso: string): MonitorPlanRecord[] {
    return this.db.prepare(
      `SELECT * FROM monitor_plans WHERE status IN ('active', 'error') AND next_run_at <= ? ORDER BY priority ASC, next_run_at ASC`
    ).all(nowIso).map((r) => mapPlanRow(r as Record<string, unknown>));
  }

  deletePlan(id: string, ownerSlug?: string): boolean {
    if (ownerSlug) {
      const existing = this.getPlan(id);
      if (existing && existing.slug !== ownerSlug) throw new Error('不能删除其他工位的监控计划');
    }
    return Number(this.db.prepare(`DELETE FROM monitor_plans WHERE id = ?`).run(id).changes) > 0;
  }

  setPlanStatus(id: string, status: MonitorPlanStatus, nextRunAt?: string): MonitorPlanRecord | null {
    const existing = this.getPlan(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE monitor_plans SET status = ?, consecutive_failures = ?, last_error = ?, next_run_at = ?, plan_revision = plan_revision + 1, updated_at = ? WHERE id = ?`
    ).run(
      status,
      status === 'active' ? 0 : existing.consecutiveFailures,
      status === 'active' ? null : existing.lastError ?? null,
      nextRunAt ?? existing.nextRunAt,
      now,
      id
    );
    return this.getPlan(id);
  }

  commitPoll(input: MonitorPollCommitInput): {
    plan: MonitorPlanRecord;
    inserted: EventInboxRecord[];
    deduplicatedCount: number;
    stale?: boolean;
  } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const prev = this.getPlan(input.planId);
      if (!prev) throw new Error(`Monitor plan not found: ${input.planId}`);
      if (
        (input.expectedRevision !== undefined && (prev.planRevision ?? 1) !== input.expectedRevision) ||
        (input.expectedNextRunAt !== undefined && prev.nextRunAt !== input.expectedNextRunAt) ||
        prev.status === 'paused' ||
        prev.status === 'disabled'
      ) {
        this.db.exec('COMMIT;');
        return { plan: prev, inserted: [], deduplicatedCount: 0, stale: true };
      }
      const inserted: EventInboxRecord[] = [];
      let deduplicatedCount = 0;
      for (const cur of input.signalCursors ?? []) {
        recordSignalIfMatchInTx(this.db, cur.key, cur.source, cur.previous, cur.next, input.checkedAt);
      }
      for (const ev of input.events) {
        const res = ingestEventInTx(this.db, { ...ev, planId: ev.planId ?? prev.id }, input.checkedAt);
        if (res.deduplicated) deduplicatedCount += 1;
        else inserted.push(res.record);
      }
      const failures = input.ok ? 0 : prev.consecutiveFailures + 1;
      const status: MonitorPlanStatus = input.ok
        ? 'active'
        : failures >= 2 ? 'error' : 'active';
      const lastEventAt = inserted.length > 0 ? input.checkedAt : (prev.lastEventAt ?? null);
      this.db.prepare(
        `UPDATE monitor_plans
         SET cursor = COALESCE(?, cursor), status = ?, consecutive_failures = ?,
             last_check_at = ?, last_success_at = COALESCE(?, last_success_at),
             last_event_at = ?, last_error = ?, next_run_at = ?, updated_at = ?
         WHERE id = ? AND (? IS NULL OR plan_revision = ?)`
      ).run(
        input.cursor ?? null, status, failures, input.checkedAt,
        input.ok ? input.checkedAt : null, lastEventAt,
        input.ok ? null : (input.error?.slice(0, 300) ?? 'Monitor poll failed'),
        input.nextRunAt, input.checkedAt, prev.id,
        input.expectedRevision ?? null, input.expectedRevision ?? null
      );
      const updated = this.getPlan(prev.id)!;
      this.db.exec('COMMIT;');
      return { plan: updated, inserted, deduplicatedCount };
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  upsertSubscription(input: UpsertSubscriptionInput, ownerSlug?: string): EventSubscriptionRecord {
    const now = new Date().toISOString();
    if (ownerSlug && input.targetSlug !== ownerSlug) {
      throw new Error('不能跨工位修改事件订阅');
    }
    const platKey = input.platform?.trim().toLowerCase() ?? '';
    const byId = input.id?.trim()
      ? (this.db.prepare(`SELECT * FROM event_subscriptions WHERE id = ? LIMIT 1`).get(input.id.trim()) as Record<string, unknown> | undefined)
      : undefined;
    if (byId && (String(byId.target_slug) !== input.targetSlug || (ownerSlug && String(byId.target_slug) !== ownerSlug))) {
      throw new Error('不能跨工位修改或劫持其他工位的事件订阅');
    }
    const existing = byId ?? (this.db.prepare(
      `SELECT * FROM event_subscriptions WHERE source = ? AND event_type = ? AND platform_key = ? AND target_slug = ? LIMIT 1`
    ).get(input.source, input.eventType, platKey, input.targetSlug) as Record<string, unknown> | undefined);
    const id = existing ? String(existing.id) : (input.id?.trim() || `sub_${randomUUID().slice(0, 10)}`);
    if (existing) {
      this.db.prepare(
        `UPDATE event_subscriptions SET platform = ?, match_pattern = ?, priority = ?, enabled = ?, updated_at = ? WHERE id = ?`
      ).run(input.platform ?? null, input.matchPattern ?? null, input.priority ?? 1, input.enabled === false ? 0 : 1, now, id);
    } else {
      this.db.prepare(
        `INSERT INTO event_subscriptions (
          id, source, event_type, platform_key, platform, match_pattern, target_slug, priority, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, input.source, input.eventType, platKey, input.platform ?? null,
        input.matchPattern ?? null, input.targetSlug, input.priority ?? 1, input.enabled === false ? 0 : 1, now, now
      );
    }
    const row = this.db.prepare(`SELECT * FROM event_subscriptions WHERE id = ?`).get(id) as Record<string, unknown>;
    return mapSubRow(row);
  }

  listSubscriptions(targetSlug?: string): EventSubscriptionRecord[] {
    const rows = targetSlug
      ? this.db.prepare(`SELECT * FROM event_subscriptions WHERE target_slug = ? ORDER BY priority ASC, source ASC`).all(targetSlug)
      : this.db.prepare(`SELECT * FROM event_subscriptions ORDER BY priority ASC, source ASC`).all();
    return rows.map((r) => mapSubRow(r as Record<string, unknown>));
  }

  findMatchingSubscriptions(source: string, eventType: string, platform?: string): EventSubscriptionRecord[] {
    const platKey = platform?.trim().toLowerCase() ?? '';
    return this.db.prepare(
      `SELECT * FROM event_subscriptions
       WHERE enabled = 1 AND source = ? AND event_type = ?
         AND (platform_key = '' OR platform_key = ?)
       ORDER BY priority ASC, created_at ASC`
    ).all(source, eventType, platKey).map((r) => mapSubRow(r as Record<string, unknown>));
  }

  deleteSubscription(id: string, ownerSlug?: string): boolean {
    if (ownerSlug) {
      const existing = this.db.prepare(`SELECT target_slug FROM event_subscriptions WHERE id = ?`).get(id) as { target_slug?: string } | undefined;
      if (existing && String(existing.target_slug) !== ownerSlug) throw new Error('不能删除其他工位的事件订阅');
    }
    return Number(this.db.prepare(`DELETE FROM event_subscriptions WHERE id = ?`).run(id).changes) > 0;
  }
}

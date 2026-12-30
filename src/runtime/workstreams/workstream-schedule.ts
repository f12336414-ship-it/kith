import type { ModelChoice } from '../../contracts/model-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { EventPriority } from '../../contracts/monitoring-types.js';
import type { PendingWorkAction, WorkstreamScheduleRepo } from '../../contracts/ports.js';
import type { ReconcileAuthContext } from '../../contracts/workstream-types.js';
import { redactJson } from '../../kernel/dlp.js';

type WorkstreamTriggerSource =
  | 'continue' | 'wakeup' | 'monitor' | 'webhook' | 'login' | 'capability' | 'signal' | 'user' | 'retry' | 'half_open';

export type RecoveryMode =
  | 'transient' | 'model_failover' | 'budget_split' | 'platform_subset' | 'reconcile_readonly' | 'half_open';

export interface WorkstreamTriggerOptions {
  source: WorkstreamTriggerSource;
  actor?: 'user' | 'system';
  summary: string;
  data?: unknown;
  priority?: EventPriority;
  autonomyLimit?: string;
  burstTurn?: number;
  retryCount?: number;
  runIndex?: number;
  idempotencyKey?: string;
  targetPlatforms?: string[];
  modelChoice?: ModelChoice;
  recoveryMode?: RecoveryMode;
  halfOpenAttempt?: number;
  supersedesTaskId?: string;
  parentTaskId?: string;
  reconcileAuth?: ReconcileAuthContext;
}

const SOURCE_PRIORITY: Record<WorkstreamTriggerSource, EventPriority> = {
  user: 0,
  login: 0,
  capability: 0,
  signal: 1,
  monitor: 1,
  webhook: 1,
  retry: 1,
  continue: 2,
  wakeup: 2,
  half_open: 3,
};

const AGING_WINDOW_MS = 30 * 60_000;

export function buildPendingAction(
  slug: string,
  key: string,
  options: WorkstreamTriggerOptions,
  dueAt = Date.now()
): PendingWorkAction {
  const priority = options.priority ?? SOURCE_PRIORITY[options.source] ?? 2;
  return { slug, key, dueAt, priority, payloadJson: redactJson(options) };
}

function effectivePriority(priority: number | undefined, dueAt: number, now: number): number {
  const base = priority ?? 2;
  const ageSteps = Math.max(0, Math.floor((now - dueAt) / AGING_WINDOW_MS));
  return Math.max(0, base - Math.min(2, ageSteps));
}

export class WorkstreamSchedule {
  private timer?: NodeJS.Timeout;
  private sweepTimer?: NodeJS.Timeout;
  private running = false;
  private draining = false;
  private readonly subscriptions: Array<() => void> = [];

  constructor(
    private readonly repo: WorkstreamScheduleRepo,
    private readonly dispatch: (slug: string, options: WorkstreamTriggerOptions) => { accepted: boolean; reason?: string },
    private readonly onSweep?: () => void,
    private readonly isStopped?: () => boolean,
  ) {}

  start(bus: EventBusPort): void {
    this.running = !this.isStopped?.();
    const resume = () => queueMicrotask(() => this.drain());
    this.subscriptions.push(
      bus.on('task.completed', resume),
      bus.on('task.cancelled', resume),
      bus.on('memory.updated', ev => { if (ev.target === 'project' || ev.target === 'restore') resume(); }),
      bus.on('system.emergency_stop', () => {
        this.running = false;
        clearTimeout(this.timer);
        this.timer = undefined;
        clearInterval(this.sweepTimer);
        this.sweepTimer = undefined;
      }),
    );
    this.startSweepTimer();
    resume();
  }

  resume(): void {
    this.running = true;
    this.startSweepTimer();
    this.drain();
  }

  private startSweepTimer(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = setInterval(() => {
      if (!this.running || this.isStopped?.()) return;
      try { this.onSweep?.(); } catch {}
      this.drain();
    }, 15_000);
    this.sweepTimer.unref();
  }

  dispose(): void {
    this.running = false;
    clearTimeout(this.timer);
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const off of this.subscriptions.splice(0)) off();
  }

  enqueue(slug: string, key: string, options: WorkstreamTriggerOptions, dueAt = Date.now()): void {
    this.repo.enqueueAction(buildPendingAction(slug, key, options, dueAt), options.source);
    this.drain();
  }

  wake(): void {
    this.drain();
  }

  private drain(): void {
    if (this.draining || !this.running || this.isStopped?.()) return;
    this.draining = true;
    clearTimeout(this.timer);
    const now = Date.now();
    let next = Infinity;
    const blocked = new Set<string>();
    const defer = (error: unknown) => {
      console.warn('[kith] Workstream scheduling deferred', error instanceof Error ? error.name : 'unknown');
      next = Math.min(next, now + 15_000);
    };
    try {
      const pending = this.repo.pendingActions();
      const futureDue = pending.filter((i) => i.dueAt > now).map((i) => i.dueAt);
      if (futureDue.length > 0) next = Math.min(next, ...futureDue);
      const due = pending
        .filter((i) => i.dueAt <= now)
        .sort((a, b) => effectivePriority(a.priority, a.dueAt, now) - effectivePriority(b.priority, b.dueAt, now) || a.dueAt - b.dueAt);
      for (const item of due) {
        if (this.isStopped?.()) break;
        if (blocked.has(item.slug)) continue;
        try {
          const { actor: _discardActor, ...rawOpts } = JSON.parse(item.payloadJson) as WorkstreamTriggerOptions;
          const result = this.dispatch(item.slug, { ...rawOpts, actor: 'system', idempotencyKey: item.key });
          if (result.reason === 'scheduler_stopped') break;
          const doneReasons = ['duplicate_event', 'not_found', 'closed', 'obsolete', 'superseded_by_user_control', 'root_already_settled', 'stop_generation_changed'];
          if (result.accepted || doneReasons.includes(result.reason ?? '')) {
            this.repo.finishAction(item.slug, item.key);
            if (!result.accepted) continue;
          }
        } catch (error) {
          defer(error);
        }
        blocked.add(item.slug);
      }
    } catch (error) {
      defer(error);
    } finally {
      this.draining = false;
      if (Number.isFinite(next) && this.running && !this.isStopped?.()) {
        this.timer = setTimeout(() => this.drain(), Math.max(1, next - Date.now())).unref();
      }
    }
  }
}

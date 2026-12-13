import type { ModelChoice } from '../contracts/model-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type { WorkstreamScheduleRepo } from '../contracts/ports.js';
import { redactJson } from '../kernel/dlp.js';

type WorkstreamTriggerSource =
  | 'continue' | 'wakeup' | 'monitor' | 'webhook' | 'login' | 'capability' | 'signal' | 'user' | 'retry' | 'half_open';

export type RecoveryMode =
  | 'transient' | 'model_failover' | 'budget_split' | 'platform_subset' | 'reconcile_readonly' | 'half_open';

export interface WorkstreamTriggerOptions {
  source: WorkstreamTriggerSource;
  summary: string;
  data?: unknown;
  autonomyLimit?: string;
  burstTurn?: number;
  retryCount?: number;
  idempotencyKey?: string;
  targetPlatforms?: string[];
  modelChoice?: ModelChoice;
  recoveryMode?: RecoveryMode;
  halfOpenAttempt?: number;
}

export class WorkstreamSchedule {
  private timer?: NodeJS.Timeout;
  private running = false;
  private draining = false;
  private readonly subscriptions: Array<() => void> = [];

  constructor(
    private readonly repo: WorkstreamScheduleRepo,
    private readonly dispatch: (slug: string, options: WorkstreamTriggerOptions) => { accepted: boolean; reason?: string },
  ) {}

  start(bus: EventBusPort): void {
    this.running = true;
    const resume = () => queueMicrotask(() => this.drain());
    this.subscriptions.push(
      bus.on('task.completed', resume),
      bus.on('task.cancelled', resume),
      bus.on('memory.updated', ev => { if (ev.target === 'project' || ev.target === 'restore') resume(); }),
      bus.on('system.emergency_stop', () => {
        clearTimeout(this.timer);
        this.repo.cancelActions();
      }),
    );
    resume();
  }

  dispose(): void {
    this.running = false;
    clearTimeout(this.timer);
    for (const off of this.subscriptions.splice(0)) off();
  }

  enqueue(slug: string, key: string, options: WorkstreamTriggerOptions, dueAt = Date.now()): void {
    this.repo.enqueueAction({ slug, key, dueAt, payloadJson: redactJson(options) }, options.source);
    this.drain();
  }

  private drain(): void {
    if (this.draining || !this.running) return;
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
      for (const item of this.repo.pendingActions()) {
        if (item.dueAt > now) {
          next = Math.min(next, item.dueAt);
          break;
        }
        if (blocked.has(item.slug)) continue;
        try {
          const opts = JSON.parse(item.payloadJson) as WorkstreamTriggerOptions;
          const result = this.dispatch(item.slug, { ...opts, idempotencyKey: item.key });
          if (result.reason === 'duplicate_event' || result.reason === 'not_found' || result.reason === 'closed') {
            this.repo.finishAction(item.slug, item.key);
            continue;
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
      if (Number.isFinite(next) && this.running) this.timer = setTimeout(() => this.drain(), Math.max(1, next - Date.now())).unref();
    }
  }
}

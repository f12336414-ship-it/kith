import { createHash, randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { NotifierPort, ProactiveRepo } from '../contracts/ports.js';
import type {
  ProactiveItem,
  ProactiveSignalInput,
  ProactiveStateRecord,
  ProactiveWakeupInput,
  QuietGateConfig,
} from '../contracts/runtime-types.js';
import { NoticeDelivery, type NoticeDeliveryHooks } from './notice-delivery.js';
import { MemoryService } from '../domain/memory/memory-service.js';

const DEFAULT_QUIET_GATE: QuietGateConfig = {
  quietStartHour: 23,
  quietEndHour: 8,
  maxDailyNonUrgent: 3,
  cooldownMs: 24 * 60 * 60 * 1000,
  salienceThreshold: 60,
  idleReflectionMs: 15 * 60 * 1000,
};

export class ProactiveEngine {
  private readonly delivery: NoticeDelivery;
  private readonly items: ProactiveItem[] = [];
  private readonly pendingTransitionQueue: ProactiveItem[] = [];
  private readonly ignoredCounts = new Map<string, number>();
  private reflectionTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly repo: ProactiveRepo,
    private readonly memory: MemoryService,
    notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly config: QuietGateConfig = DEFAULT_QUIET_GATE,
    private onWakeup?: (w: { topicKey: string; note: string; wakeAtIso: string }) => Promise<boolean | 'defer'> | boolean | 'defer',
    private readonly isStopped?: () => boolean,
  ) {
    this.delivery = new NoticeDelivery(repo, notifier, isStopped);
    this.pendingTransitionQueue.push(...repo.listNotices().filter(job => job.deferred).map(job => job.item));
    this.items.push(...this.pendingTransitionQueue, ...this.delivery.outstanding());
  }

  setWakeupHandler(handler: (w: { topicKey: string; note: string; wakeAtIso: string }) => Promise<boolean | 'defer'> | boolean | 'defer'): void {
    this.onWakeup = handler;
  }

  setPrivateDeliveryHooks(hooks: NoticeDeliveryHooks): void {
    this.delivery.setHooks(hooks);
  }

  listState(): { items: ProactiveItem[]; topics: ProactiveStateRecord[] } {
    return { items: [...this.items].reverse(), topics: this.repo.listTopics() };
  }

  async ingestSignal(
    signal: ProactiveSignalInput,
    now = new Date()
  ): Promise<{ accepted: boolean; delivered: boolean; item?: ProactiveItem }> {
    const isNew = this.repo.recordSignalIfNew(signal.signalKey, signal.source, signal.cursorValue);
    if (!isNew) return { accepted: false, delivered: false };

    const penalty = (this.ignoredCounts.get(signal.topicKey) ?? 0) * 15;
    const rawDelta = signal.salienceDelta ?? (signal.urgency === 'urgent' ? 100 : 35);
    const effectiveDelta = Math.max(5, rawDelta - penalty);
    const totalSalience = this.repo.addSalience(signal.topicKey, effectiveDelta);

    const item: ProactiveItem = {
      id: `pro_${randomUUID().slice(0, 8)}`,
      topicKey: signal.topicKey,
      title: signal.title,
      body: signal.detail,
      urgency: signal.urgency ?? 'normal',
      createdAt: now.toISOString(),
      status: 'queued',
    };

    const delivered = await this.evaluateQuietGate(item, totalSalience, now);
    this.items.push(item);
    return { accepted: true, delivered, item };
  }

  scheduleWakeup(input: ProactiveWakeupInput): void {
    this.repo.setWakeWhen(input.topicKey, input.note, input.wakeAtIso);
  }

  cancelWakeup(topicKey: string) {
    this.repo.clearWakeWhen(topicKey);
  }

  recordDirectNotice(
    topicKey: string,
    title: string,
    body: string,
    urgency: 'normal' | 'urgent' = 'normal',
    dedupeKey?: string
  ): ProactiveItem {
    const item: ProactiveItem = {
      id: `pro_${randomUUID().slice(0, 8)}`,
      topicKey,
      title,
      body,
      urgency,
      createdAt: new Date().toISOString(),
      status: 'queued',
    };
    void this.delivery.start(item, undefined, dedupeKey).catch(() => console.warn('[kith] Notice delivery deferred'));
    this.items.push(item);
    if (this.items.length > 100) this.items.splice(0, this.items.length - 100);
    return item;
  }

  /** Persist and deliver a private_share notice strictly pinned to a recipient fingerprint. */
  async enqueuePrivateNotice(opts: {
    topicKey: string; title: string; body: string; channelId: string; fingerprint: string; dedupeKey: string;
  }): Promise<{ id: string; status: string; channelStatus?: string }> {
    const item: ProactiveItem = {
      id: `priv_${randomUUID().slice(0, 8)}`,
      topicKey: opts.topicKey,
      title: opts.title,
      body: opts.body,
      urgency: 'normal',
      createdAt: new Date().toISOString(),
      status: 'queued',
    };
    const job = await this.delivery.startPrivate(
      item,
      { channelId: opts.channelId, fingerprint: opts.fingerprint },
      opts.dedupeKey,
    );
    this.items.push(job.item);
    if (this.items.length > 100) this.items.splice(0, this.items.length - 100);
    return { id: job.item.id, status: job.item.status, channelStatus: job.channels[opts.channelId] };
  }

  /** Pick up notices persisted atomically by Transaction C and initiate delivery unless stopped. */
  kickDeliveries(): void {
    for (const item of this.delivery.syncFromRepo()) {
      if (!this.items.some((existing) => existing.id === item.id)) this.items.push(item);
    }
    if (this.items.length > 100) this.items.splice(0, this.items.length - 100);
    if (this.isStopped?.()) return;
    void this.delivery.reloadPending().catch(() => console.warn('[kith] Pending notice reload deferred'));
  }

  onChatTurnFinished(topicHint: string): void {
    if (this.reflectionTimer) clearTimeout(this.reflectionTimer);
    this.reflectionTimer = setTimeout(() => {
      this.memory.appendInbox(`Post-chat reflection note on: ${topicHint.slice(0, 120)}`, 'post-chat reflection');
      this.eventBus.emit('proactive.drafted', {
        topicKey: 'reflection',
        title: 'Post-chat reflection',
        reason: 'idle window after chat turn',
      });
    }, this.config.idleReflectionMs);
    this.reflectionTimer.unref();
  }

  private flushing = false;

  async checkTransitionWindow(now = new Date()): Promise<ProactiveItem[]> {
    if (this.flushing) return [];
    this.flushing = true;
    try { return await this.flushDue(now); } finally { this.flushing = false; }
  }

  private async flushDue(now: Date): Promise<ProactiveItem[]> {
    await this.delivery.retry(now.getTime());
    const due = this.repo.listDueWakeups(now.toISOString());
    for (const w of due) {
      const disposition = await this.onWakeup?.(w);
      if (disposition === 'defer') continue;
      if (!disposition) await this.ingestSignal(
        {
          signalKey: `wakeup:${w.topicKey}:${w.wakeAtIso}`,
          source: 'wake_when',
          topicKey: w.topicKey,
          title: `Follow-up: ${w.topicKey}`,
          detail: w.note,
          urgency: 'normal',
          salienceDelta: this.config.salienceThreshold,
        },
        now
      );
      this.repo.clearWakeWhen(w.topicKey, w.wakeAtIso);
    }

    const flushed: ProactiveItem[] = [];
    while (this.pendingTransitionQueue.length > 0) {
      if (this.isQuietHours(now) || !this.hasDailyBudget(now)) break;
      const next = this.pendingTransitionQueue[0];
      if (this.coolingDown(next, now)) {
        this.draftToInbox(next, '24h topic cooldown');
        this.repo.deleteNotice(next.id);
      } else {
        await this.deliverItem(next, now);
        flushed.push(next);
      }
      this.pendingTransitionQueue.shift();
    }
    return flushed;
  }

  recordFeedback(topicKey: string, outcome: 'acked' | 'ignored', itemId?: string): void {
    if (outcome === 'ignored') {
      this.ignoredCounts.set(topicKey, (this.ignoredCounts.get(topicKey) ?? 0) + 1);
    } else {
      this.ignoredCounts.set(topicKey, 0);
    }
    for (const item of this.items) {
      const match = itemId ? item.id === itemId : item.topicKey === topicKey;
      if (match && ['delivered','local','queued','uncertain'].includes(item.status) && !this.pendingTransitionQueue.includes(item)) {
        this.delivery.dismiss(item.id);
        item.status = outcome;
      }
    }
  }

  dispose(): void {
    this.delivery.dispose();
    if (this.reflectionTimer) {
      clearTimeout(this.reflectionTimer);
      this.reflectionTimer = null;
    }
  }

  private async evaluateQuietGate(item: ProactiveItem, salience: number, now: Date): Promise<boolean> {
    if (item.urgency !== 'urgent' && this.coolingDown(item, now)) {
      this.draftToInbox(item, '24h topic cooldown');
      return false;
    }

    if (item.urgency !== 'urgent' && salience < this.config.salienceThreshold) {
      this.draftToInbox(item, `salience ${salience} < ${this.config.salienceThreshold}`);
      return false;
    }

    if (item.urgency !== 'urgent' && (this.isQuietHours(now) || !this.hasDailyBudget(now))) {
      item.status = 'queued';
      this.delivery.defer(item);
      this.pendingTransitionQueue.push(item);
      return false;
    }

    await this.deliverItem(item, now);
    return item.status === 'delivered';
  }

  private cooldownKey(item: ProactiveItem) {
    return 'notice:cooldown:' + createHash('sha256').update(item.topicKey + ':' + item.title).digest('hex');
  }

  private coolingDown(item: ProactiveItem, now: Date) {
    const value = this.repo.getSignalCursor(this.cooldownKey(item));
    return value !== undefined && now.getTime() - Number(value) < this.config.cooldownMs;
  }

  private async deliverItem(item: ProactiveItem, now: Date): Promise<void> {
    item.status = 'queued';
    const policy: Record<string, string> = { [this.cooldownKey(item)]: String(now.getTime()) };
    if (item.urgency !== 'urgent') policy['notice:daily'] = now.toISOString().slice(0, 10) + '/' + (this.dailyCount(now) + 1);
    const delivery = this.delivery.start(item, policy);
    this.repo.addSalience(item.topicKey, -this.config.salienceThreshold);
    this.eventBus.emit('proactive.notify', {
      id: item.id,
      topicKey: item.topicKey,
      title: item.title,
      body: item.body,
      urgency: item.urgency,
    });
    await delivery;
  }

  private draftToInbox(item: ProactiveItem, reason: string): void {
    item.status = 'drafted';
    this.memory.appendInbox(`[${item.topicKey}] ${item.title} — ${item.body}`, reason);
    this.eventBus.emit('proactive.drafted', { topicKey: item.topicKey, title: item.title, reason });
  }

  private isQuietHours(now: Date): boolean {
    const h = now.getHours();
    const { quietStartHour, quietEndHour } = this.config;
    if (quietStartHour > quietEndHour) {
      return h >= quietStartHour || h < quietEndHour;
    }
    return h >= quietStartHour && h < quietEndHour;
  }

  private dailyCount(now: Date): number {
    const [day, used] = (this.repo.getSignalCursor('notice:daily') ?? '').split('/');
    return now.toISOString().slice(0, 10) === day ? Number(used) : 0;
  }

  private hasDailyBudget(now: Date): boolean {
    return this.dailyCount(now) < this.config.maxDailyNonUrgent;
  }
}

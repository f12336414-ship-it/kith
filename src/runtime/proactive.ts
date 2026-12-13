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
import { NoticeDelivery } from './notice-delivery.js';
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
  private readonly lastNotifiedAtByHash = new Map<string, number>();
  private readonly ignoredCounts = new Map<string, number>();
  private dailyNonUrgentDay = '';
  private dailyNonUrgentCount = 0;
  private reflectionTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly repo: ProactiveRepo,
    private readonly memory: MemoryService,
    notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly config: QuietGateConfig = DEFAULT_QUIET_GATE,
    private onWakeup?: (w: { topicKey: string; note: string; wakeAtIso: string }) => Promise<boolean | 'defer'> | boolean | 'defer'
  ) {
    this.delivery = new NoticeDelivery(repo,notifier);
    this.items.push(...this.delivery.outstanding());
  }

  setWakeupHandler(handler: (w: { topicKey: string; note: string; wakeAtIso: string }) => Promise<boolean | 'defer'> | boolean | 'defer'): void {
    this.onWakeup = handler;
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

  recordDirectNotice(
    topicKey: string,
    title: string,
    body: string,
    urgency: 'normal' | 'urgent' = 'normal'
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
    void this.delivery.start(item).catch(() => console.warn('[kith] Notice delivery deferred'));
    this.items.push(item);
    if (this.items.length > 100) this.items.splice(0, this.items.length - 100);
    return item;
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
      await this.deliverItem(next, now);
      this.pendingTransitionQueue.shift();
      flushed.push(next);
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
    const hash = createHash('sha1').update(`${item.topicKey}:${item.title}`).digest('hex');
    const lastSent = this.lastNotifiedAtByHash.get(hash);
    if (lastSent !== undefined && now.getTime() - lastSent < this.config.cooldownMs && item.urgency !== 'urgent') {
      this.draftToInbox(item, '24h topic cooldown');
      return false;
    }

    if (item.urgency !== 'urgent' && salience < this.config.salienceThreshold) {
      this.draftToInbox(item, `salience ${salience} < ${this.config.salienceThreshold}`);
      return false;
    }

    if (item.urgency !== 'urgent' && (this.isQuietHours(now) || !this.hasDailyBudget(now))) {
      item.status = 'queued';
      this.pendingTransitionQueue.push(item);
      return false;
    }

    await this.deliverItem(item, now, hash);
    return item.status === 'delivered';
  }

  private async deliverItem(item: ProactiveItem, now: Date, preHash?: string): Promise<void> {
    const hash = preHash ?? createHash('sha1').update(`${item.topicKey}:${item.title}`).digest('hex');
    item.status = 'queued';
    this.lastNotifiedAtByHash.set(hash, now.getTime());
    if (item.urgency !== 'urgent') {
      this.incrementDailyBudget(now);
    }
    this.repo.addSalience(item.topicKey, -this.config.salienceThreshold);
    this.eventBus.emit('proactive.notify', {
      id: item.id,
      topicKey: item.topicKey,
      title: item.title,
      body: item.body,
      urgency: item.urgency,
    });
    await this.delivery.start(item);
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

  private hasDailyBudget(now: Date): boolean {
    const day = now.toISOString().slice(0, 10);
    if (day !== this.dailyNonUrgentDay) {
      this.dailyNonUrgentDay = day;
      this.dailyNonUrgentCount = 0;
    }
    return this.dailyNonUrgentCount < this.config.maxDailyNonUrgent;
  }

  private incrementDailyBudget(now: Date): void {
    this.hasDailyBudget(now);
    this.dailyNonUrgentCount += 1;
  }
}

import { createHash } from 'node:crypto';
import type { NoticeJob, NotifierPort, ProactiveRepo } from '../contracts/ports.js';
import type { ProactiveItem } from '../contracts/runtime-types.js';
import { redactSecrets } from '../kernel/dlp.js';

type NoticeFixedRecipient = NonNullable<NoticeJob['fixedRecipient']>;

const MAX_ATTEMPTS = 6;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

type Store = Pick<ProactiveRepo, 'saveNotice' | 'listNotices' | 'deleteNotice' | 'getSettledNotice' | 'markNoticeSettled'>;

export interface NoticeDeliveryHooks {
  canDeliverPrivate?: (job: NoticeJob, now: number) => 'allow' | 'defer' | 'suspend';
  onNoticeSettled?: (job: NoticeJob) => void;
}

export class NoticeDelivery {
  private readonly jobs = new Map<string, NoticeJob>();
  private readonly sending = new Set<string>();
  private stopped = false;
  private hooks: NoticeDeliveryHooks = {};

  constructor(
    private readonly repo: Store,
    private readonly notifier: NotifierPort,
    private readonly isStopped?: () => boolean,
    hooks?: NoticeDeliveryHooks,
  ) {
    if (hooks) this.hooks = hooks;
    for (const job of repo.listNotices()) this.adoptJob(job, true);
  }

  setHooks(hooks: NoticeDeliveryHooks): void {
    this.hooks = hooks;
  }

  outstanding(): ProactiveItem[] {
    return [...this.jobs.values()].map(job => job.item);
  }

  private targets(): Map<string, NotifierPort> {
    return this.notifier.targets?.() ?? new Map([['primary', this.notifier]]);
  }

  private initChannels(job: NoticeJob): void {
    if (Object.keys(job.channels).length > 0) return;
    if (job.audience === 'private_share') {
      if (job.fixedRecipient?.channelId) job.channels[job.fixedRecipient.channelId] = 'pending';
      else job.channels['invalid'] = 'suspended';
      return;
    }
    for (const key of this.targets().keys()) job.channels[key] = 'pending';
  }

  private adoptJob(job: NoticeJob, fromStartup: boolean): boolean {
    if (job.deferred || this.jobs.has(job.item.id)) return false;
    if (job.dedupeKey && [...this.jobs.values()].some((j) => j.dedupeKey === job.dedupeKey)) return false;
    if (fromStartup) {
      for (const [key, state] of Object.entries(job.channels)) {
        if (state === 'sending') job.channels[key] = 'uncertain';
      }
    }
    this.initChannels(job);
    this.jobs.set(job.item.id, job);
    this.settle(job);
    return this.jobs.has(job.item.id);
  }

  defer(item: ProactiveItem) {
    item.title = redactSecrets(item.title);
    item.body = redactSecrets(item.body);
    this.repo.saveNotice({ item, channels: {}, attempts: 0, deferred: true, dueAt: Number.MAX_SAFE_INTEGER });
  }

  /** Synchronously adopt newly committed notices from SQLite into memory before starting async delivery. */
  syncFromRepo(): ProactiveItem[] {
    const added: ProactiveItem[] = [];
    for (const job of this.repo.listNotices()) {
      if (this.adoptJob(job, false)) added.push(job.item);
    }
    return added;
  }

  async reloadPending(now = Date.now()): Promise<void> {
    this.syncFromRepo();
    if (this.stopped || this.isStopped?.()) return;
    for (const job of [...this.jobs.values()]) {
      if (job.dueAt <= now && job.item.status === 'queued') await this.deliver(job, now);
    }
  }

  private findExistingByDedupe(dedupeKey?: string): NoticeJob | undefined {
    if (!dedupeKey) return undefined;
    for (const job of this.jobs.values()) if (job.dedupeKey === dedupeKey) return job;
    const queued = this.repo.listNotices().find((j) => j.dedupeKey === dedupeKey);
    if (queued) return queued;
    const settled = this.repo.getSettledNotice?.(dedupeKey);
    if (!settled) return undefined;
    return {
      dedupeKey,
      channels: settled.recipient ? { [settled.recipient]: 'accepted' } : {},
      attempts: 1,
      dueAt: 0,
      item: {
        id: settled.noticeId, topicKey: '', title: '', body: '', urgency: 'normal',
        createdAt: settled.settledAt, status: settled.status as ProactiveItem['status'],
      },
    };
  }

  start(item: ProactiveItem, policy?: Record<string, string>, dedupeKey?: string): Promise<void> {
    const existing = this.findExistingByDedupe(dedupeKey);
    if (existing) {
      item.id = existing.item.id;
      item.status = existing.item.status;
      return Promise.resolve();
    }
    const targets = this.targets();
    item.title = redactSecrets(item.title);
    item.body = redactSecrets(item.body);
    const job: NoticeJob = { ...(dedupeKey ? { dedupeKey } : {}), audience: 'system', item, channels: {}, dueAt: Date.now(), attempts: 0 };
    for (const key of targets.keys()) job.channels[key] = 'pending';
    this.repo.saveNotice(job, policy);
    this.jobs.set(item.id, job);
    if (this.stopped || this.isStopped?.()) return Promise.resolve();
    return this.deliver(job);
  }

  /** Persist and deliver a private_share notice strictly pinned to a single verified recipient fingerprint. */
  async startPrivate(item: ProactiveItem, fixedRecipient: NoticeFixedRecipient, dedupeKey: string): Promise<NoticeJob> {
    const existing = this.findExistingByDedupe(dedupeKey);
    if (existing) return existing;
    item.title = redactSecrets(item.title);
    item.body = redactSecrets(item.body);
    const job: NoticeJob = {
      dedupeKey, audience: 'private_share', fixedRecipient, item,
      channels: { [fixedRecipient.channelId]: 'pending' }, dueAt: Date.now(), attempts: 0,
    };
    this.repo.saveNotice(job);
    this.jobs.set(item.id, job);
    if (!this.stopped && !this.isStopped?.()) await this.deliver(job);
    return job;
  }

  async retry(now: number): Promise<void> {
    if (this.stopped || this.isStopped?.()) return;
    for (const job of [...this.jobs.values()]) {
      if (job.dueAt <= now && job.item.status === 'queued') await this.deliver(job, now);
    }
  }

  dismiss(id: string) {
    if (this.jobs.has(id)) this.repo.deleteNotice(id);
    this.jobs.delete(id);
  }

  dispose() { this.stopped = true; }

  private settle(job: NoticeJob): void {
    if (job.attempts >= MAX_ATTEMPTS) {
      for (const key of Object.keys(job.channels)) {
        if (job.channels[key] === 'pending') job.channels[key] = 'failed';
      }
    }
    const statuses = Object.values(job.channels);
    const item = job.item;
    item.status = statuses.includes('pending') ? 'queued' : statuses.includes('uncertain') ? 'uncertain'
      : statuses.includes('failed') || statuses.includes('suspended') ? 'local'
      : statuses.includes('accepted') || statuses.includes('sent') ? 'delivered' : 'local';
    if (item.status === 'queued' || item.status === 'uncertain') {
      this.repo.saveNotice(job);
      if (item.status === 'uncertain') this.hooks.onNoticeSettled?.(job);
      return;
    }
    if (this.repo.markNoticeSettled) this.repo.markNoticeSettled(item.id, job.dedupeKey, item.status, job.fixedRecipient?.channelId);
    else this.repo.deleteNotice(item.id);
    this.jobs.delete(item.id);
    this.hooks.onNoticeSettled?.(job);
  }

  private resolveTarget(job: NoticeJob, key: string): { target?: NotifierPort; status?: 'skipped' | 'suspended' } {
    if (job.audience === 'private_share') {
      const rec = job.fixedRecipient;
      const target = this.notifier.namedTargets?.()?.get(key);
      if (!rec || rec.channelId !== key || !target) return { status: 'suspended' };
      const liveFp = target.recipientFingerprint?.() ?? sha256(key);
      if (liveFp !== rec.fingerprint) return { status: 'suspended' };
      return { target };
    }
    const target = this.targets().get(key);
    return target ? { target } : { status: 'skipped' };
  }

  private async deliver(job: NoticeJob, now = Date.now()): Promise<void> {
    const { item, channels } = job;
    if (this.sending.has(item.id) || this.stopped || this.isStopped?.()) return;
    if (job.audience === 'private_share' && this.hooks.canDeliverPrivate) {
      const gate = this.hooks.canDeliverPrivate(job, now);
      if (gate === 'defer') {
        job.dueAt = now + 60_000;
        this.repo.saveNotice(job);
        return;
      }
      if (gate === 'suspend') {
        for (const key of Object.keys(channels)) if (channels[key] === 'pending') channels[key] = 'suspended';
        this.settle(job);
        return;
      }
    }
    this.sending.add(item.id);
    try {
      job.dueAt = now + Math.min(3600000, 60000 * 2 ** job.attempts++);
      await Promise.allSettled(Object.keys(channels).map(async key => {
        if (channels[key] !== 'pending') return;
        const resolved = this.resolveTarget(job, key);
        if (!resolved.target) { channels[key] = resolved.status!; return; }
        channels[key] = 'sending';
        try { this.repo.saveNotice(job); }
        catch { channels[key] = 'pending'; return; }
        try {
          const result = await resolved.target.notify(item.title, item.body, item.urgency === 'urgent' ? 'urgent' : 'normal');
          channels[key] = result === 'skipped' || result === 'uncertain' || result === 'failed' ? result : 'accepted';
        } catch (err) {
          const unknown = err instanceof Error && /timeout|timed out|aborted|ECONNRESET/i.test(err.name + ' ' + err.message);
          channels[key] = unknown ? 'uncertain' : 'pending';
        }
        if (!this.stopped && this.jobs.has(item.id)) this.repo.saveNotice(job);
      }));
      if (!this.stopped && this.jobs.has(item.id)) this.settle(job);
    } finally {
      this.sending.delete(item.id);
    }
  }
}

import type { NoticeJob, NotifierPort, ProactiveRepo } from '../contracts/ports.js';
import type { ProactiveItem } from '../contracts/runtime-types.js';
import { redactSecrets } from '../kernel/dlp.js';

type Store = Pick<ProactiveRepo, 'saveNotice' | 'listNotices' | 'deleteNotice'>;

export class NoticeDelivery {
  private readonly jobs = new Map<string, NoticeJob>();
  private readonly sending = new Set<string>();
  private stopped = false;

  constructor(private readonly repo: Store, private readonly notifier: NotifierPort) {
    for (const job of repo.listNotices()) {
      for (const [key, state] of Object.entries(job.channels)) {
        if (state === 'sending') job.channels[key] = 'uncertain';
      }
      this.jobs.set(job.item.id, job);
      this.settle(job);
    }
  }

  outstanding(): ProactiveItem[] {
    return [...this.jobs.values()].map(job => job.item);
  }

  private targets(): Map<string, NotifierPort> {
    return this.notifier.targets?.() ?? new Map([['primary', this.notifier]]);
  }

  start(item: ProactiveItem): Promise<void> {
    const targets = this.targets();
    item.title = redactSecrets(item.title);
    item.body = redactSecrets(item.body);
    const job: NoticeJob = { item, channels: {}, dueAt: Date.now(), attempts: 0 };
    for (const key of targets.keys()) job.channels[key] = 'pending';
    this.repo.saveNotice(job);
    this.jobs.set(item.id, job);
    return this.deliver(job);
  }

  async retry(now: number): Promise<void> {
    for (const job of this.jobs.values()) {
      if (job.dueAt <= now && job.item.status === 'queued') await this.deliver(job);
    }
  }

  dismiss(id: string) {
    if (this.jobs.has(id)) this.repo.deleteNotice(id);
    this.jobs.delete(id);
  }

  dispose() { this.stopped = true; }

  private settle(job: NoticeJob): void {
    const statuses = Object.values(job.channels);
    const item = job.item;
    item.status = statuses.includes('pending') ? 'queued' : statuses.includes('uncertain') ? 'uncertain'
      : statuses.includes('sent') ? 'delivered' : 'local';
    if (item.status === 'queued' || item.status === 'uncertain') this.repo.saveNotice(job);
    else this.dismiss(item.id);
  }

  private async deliver(job: NoticeJob): Promise<void> {
    const { item, channels } = job;
    if (this.sending.has(item.id) || this.stopped) return;
    this.sending.add(item.id);
    try {
      const targets = this.targets();
      job.dueAt = Date.now() + Math.min(3600000, 60000 * 2 ** job.attempts++);
      await Promise.allSettled(Object.keys(channels).map(async key => {
        if (channels[key] !== 'pending') return;
        const target = targets.get(key);
        if (!target) { channels[key] = 'skipped'; return; }
        channels[key] = 'sending';
        try { this.repo.saveNotice(job); }
        catch {
          channels[key] = 'pending';
          return;
        }
        try {
          const result = await target.notify(item.title, item.body, item.urgency === 'urgent' ? 'urgent' : 'normal');
          channels[key] = result === 'skipped' || result === 'uncertain' ? result : 'sent';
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

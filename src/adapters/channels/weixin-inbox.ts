import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { extractWeixinInbound } from './weixin-client.js';

type Inbound = NonNullable<ReturnType<typeof extractWeixinInbound>>;

export interface WeixinJob {
  id: string;
  message: Inbound;
  chunks?: string[];
  sent: number;
}

interface InboxState {
  botKey?: string;
  getUpdatesBuf: string;
  contextTokens: Record<string, string>;
  jobs: WeixinJob[];
  completed: string[];
}

function emptyState(): InboxState {
  return { getUpdatesBuf: '', contextTokens: {}, jobs: [], completed: [] };
}

function messageKey(m: Inbound): string {
  return createHash('sha256').update(JSON.stringify([m.fromUserId, m.msgId || [m.contextToken, m.text]])).digest('hex');
}

export class WeixinInbox {
  private state: InboxState;

  constructor(private readonly filePath: string) {
    this.state = emptyState();
    if (!fs.existsSync(filePath)) return;
    const stored = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<InboxState>;
    this.state = { ...this.state, ...stored };
  }

  bind(botKey: string): void {
    if (this.state.botKey === botKey) return;
    const next = this.state.botKey ? emptyState() : this.state;
    this.write({ ...next, botKey });
  }

  reset(): void { this.write(emptyState()); }
  belongsTo(botKey: string): boolean { return this.state.botKey === botKey; }
  cursor(): string { return this.state.getUpdatesBuf; }
  contextToken(userId: string): string | undefined { return this.state.contextTokens[userId]; }

  accept(cursor: string | undefined, messages: Inbound[]): void {
    if ((!cursor || cursor === this.state.getUpdatesBuf) && messages.length === 0) return;
    const jobs = [...this.state.jobs];
    const known = new Set([...this.state.completed, ...jobs.map((job) => job.id)]);
    const contextTokens = { ...this.state.contextTokens };
    for (const message of messages) {
      const id = messageKey(message);
      if (known.has(id)) continue;
      known.add(id);
      jobs.push({ id, message, sent: 0 });
      if (message.contextToken) contextTokens[message.fromUserId] = message.contextToken;
    }
    if (jobs.length > 4000) throw new Error('微信待处理队列已满，保留游标等待队列清空。');
    this.write({ ...this.state, getUpdatesBuf: cursor || this.state.getUpdatesBuf, contextTokens, jobs });
  }

  next(control: boolean): WeixinJob | undefined {
    return this.state.jobs.find(({ message }) => (message.text === '/stop' || message.text === '停止') === control);
  }

  setReply(botKey: string, id: string, chunks: string[]): void {
    if (!this.belongsTo(botKey)) return;
    this.write({ ...this.state, jobs: this.state.jobs.map((job) => job.id === id ? { ...job, chunks } : job) });
  }

  recordSent(botKey: string, job: WeixinJob): void {
    if (!this.belongsTo(botKey)) return;
    const sent = job.sent + 1;
    if (sent >= (job.chunks?.length ?? 0)) this.finish(botKey, job.id);
    else this.write({ ...this.state, jobs: this.state.jobs.map((item) => item.id === job.id ? { ...item, sent } : item) });
  }

  finish(botKey: string, id: string): void {
    if (!this.belongsTo(botKey)) return;
    this.write({
      ...this.state,
      jobs: this.state.jobs.filter((job) => job.id !== id),
      completed: [...this.state.completed, id].slice(-2000),
    });
  }

  private write(next: InboxState): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next) + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
    fs.renameSync(tmp, this.filePath);
    this.state = next;
  }
}

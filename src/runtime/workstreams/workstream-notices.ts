import { createHash, randomUUID } from 'node:crypto';
import type { EventBusPort } from '../../contracts/events.js';
import type { MessageRepo, NoticeJob, ProactivePort } from '../../contracts/ports.js';
import type { ChatMessage } from '../../contracts/types.js';
import { redactSecrets } from '../../kernel/dlp.js';

interface NoticeDeps {
  eventBus: EventBusPort;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  proactive: Pick<ProactivePort, 'recordDirectNotice'>;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Build a durable system NoticeJob (for Transaction C or direct persistence) with secret redaction. */
export function buildWorkstreamNoticeJob(
  slug: string,
  title: string,
  body: string,
  urgency: 'normal' | 'urgent',
  dedupeKey?: string,
): { job: NoticeJob; dedupeKey?: string } {
  const cleanTitle = redactSecrets(title);
  const cleanBody = redactSecrets(body);
  const topicKey = `ws:${slug}`;
  const id = dedupeKey ? `notice_${sha256(dedupeKey).slice(0, 12)}` : `pro_${randomUUID().slice(0, 8)}`;
  return {
    dedupeKey,
    job: {
      dedupeKey,
      audience: 'system',
      item: { id, topicKey, title: cleanTitle, body: cleanBody, urgency, createdAt: new Date().toISOString(), status: 'queued' },
      channels: {},
      attempts: 0,
      dueAt: Date.now(),
    },
  };
}

export class WorkstreamNotices {
  private readonly pendingChat = new Map<string, ChatMessage>();
  private readonly sentKeys = new Set<string>();

  constructor(private readonly deps: NoticeDeps) {}

  send(slug: string, title: string, body: string, urgency: 'normal' | 'urgent', dedupeKey?: string): void {
    if (dedupeKey && this.sentKeys.has(dedupeKey)) return;
    const topicKey = `ws:${slug}`;
    title = redactSecrets(title);
    body = redactSecrets(body);
    const item = this.deps.proactive.recordDirectNotice(topicKey, title, body, urgency, dedupeKey);
    if (dedupeKey) {
      this.trackKey(dedupeKey);
      if (item.id.startsWith('dedup_')) return;
    }
    this.recordChatMirror(slug, title, body, urgency, dedupeKey, item.id);
  }

  /** Record an urgent notice into main chat and emit proactive.notify after durable persistence commits. */
  recordChatMirror(slug: string, title: string, body: string, urgency: 'normal' | 'urgent', dedupeKey?: string, noticeId?: string): void {
    const cleanTitle = redactSecrets(title);
    const cleanBody = redactSecrets(body);
    const topicKey = `ws:${slug}`;
    if (dedupeKey) {
      if (this.sentKeys.has(`mirror:${dedupeKey}`)) return;
      this.trackKey(`mirror:${dedupeKey}`);
    }
    if (urgency === 'urgent') {
      this.saveChat({
        id: dedupeKey ? `notice-${dedupeKey}` : randomUUID(),
        sessionId: topicKey,
        scopeId: 'main',
        role: 'system',
        content: `[${cleanTitle}]\n${cleanBody}`,
        createdAt: new Date().toISOString(),
      });
    }
    this.deps.eventBus.emit('proactive.notify', {
      id: noticeId ?? (dedupeKey ? `notice_${sha256(dedupeKey).slice(0, 12)}` : `pro_${randomUUID().slice(0, 8)}`),
      topicKey, title: cleanTitle, body: cleanBody, urgency,
    });
  }

  // A failed chat insert must neither block nor replay an external notification.
  retryChatWrites(): void {
    for (const msg of this.pendingChat.values()) this.saveChat(msg);
  }

  private trackKey(key: string): void {
    this.sentKeys.add(key);
    if (this.sentKeys.size <= 500) return;
    const first = this.sentKeys.values().next().value;
    if (first) this.sentKeys.delete(first);
  }

  private saveChat(msg: ChatMessage): void {
    try {
      const repo = this.deps.messageRepo;
      if (!this.pendingChat.has(msg.id) || !repo.getById?.(msg.id)) repo.append(msg);
      this.pendingChat.delete(msg.id);
    } catch {
      if (!this.pendingChat.has(msg.id)) console.warn('[kith] Workstream notice pending chat write', msg.id);
      this.pendingChat.set(msg.id, msg);
    }
  }
}

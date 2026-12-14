import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { MessageRepo, ProactivePort } from '../contracts/ports.js';
import type { ChatMessage } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';

interface NoticeDeps {
  eventBus: EventBusPort;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  proactive: Pick<ProactivePort, 'recordDirectNotice'>;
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
      this.sentKeys.add(dedupeKey);
      if (this.sentKeys.size > 500) {
        const first = this.sentKeys.values().next().value;
        if (first) this.sentKeys.delete(first);
      }
      if (item.id.startsWith('dedup_')) return;
    }
    if (urgency === 'urgent') {
      this.saveChat({
        id: dedupeKey ? `notice-${dedupeKey}` : randomUUID(), sessionId: topicKey, scopeId: 'main', role: 'system',
        content: `[${title}]\n${body}`, createdAt: new Date().toISOString(),
      });
    }
    this.deps.eventBus.emit('proactive.notify', { id: item.id, topicKey, title, body, urgency });
  }

  // A failed chat insert must neither block nor replay an external notification.
  retryChatWrites(): void {
    for (const msg of this.pendingChat.values()) this.saveChat(msg);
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

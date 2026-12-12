import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { MessageRepo, NotifierPort, ProactivePort } from '../contracts/ports.js';
import type { ChatMessage } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';

interface NoticeDeps {
  eventBus: EventBusPort;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  proactive: Pick<ProactivePort, 'recordDirectNotice'>;
  notifier: NotifierPort;
}

export class WorkstreamNotices {
  private readonly pendingChat = new Map<string, ChatMessage>();

  constructor(private readonly deps: NoticeDeps) {}

  send(slug: string, title: string, body: string, urgency: 'normal' | 'urgent'): void {
    const topicKey = `ws:${slug}`;
    title = redactSecrets(title);
    body = redactSecrets(body);
    if (urgency === 'urgent') {
      this.saveChat({
        id: randomUUID(), sessionId: topicKey, scopeId: 'main', role: 'system',
        content: `[${title}]\n${body}`, createdAt: new Date().toISOString(),
      });
    }
    const item = this.deps.proactive.recordDirectNotice?.(topicKey, title, body, urgency);
    this.deps.eventBus.emit('proactive.notify', { id: item?.id ?? 'wsn_' + randomUUID(), topicKey, title, body, urgency });
    void this.deps.notifier.notify(title, body, urgency).catch(() => console.warn('[kith] Workstream notification failed'));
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

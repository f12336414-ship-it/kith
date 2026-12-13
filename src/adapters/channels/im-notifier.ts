import { createHash } from 'node:crypto';
import type { NotifierPort, SecretsPort, SettingsPort } from '../../contracts/ports.js';

export class ImNotifier implements NotifierPort {
  constructor(private readonly settings: SettingsPort, private readonly secrets: SecretsPort,
    private readonly kind: 'telegram' | 'feishu') {}

  destination(): string | undefined {
    const im = this.settings.get().im;
    if (this.kind === 'telegram') return im.telegramEnabled && im.telegramChatId ? 'tg:' + im.telegramChatId : undefined;
    if (!im.feishuEnabled) return;
    const webhook = this.secrets.get(im.feishuWebhookSecretName);
    return 'feishu:' + createHash('sha256').update(webhook ?? '').digest('hex');
  }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal') {
    if (!this.destination()) return 'skipped' as const;
    const im = this.settings.get().im;
    const text = (urgency === 'urgent' ? '[Kith 紧急] ' : '[Kith] ') + title + '\n' + body;
    const feishu = this.kind === 'feishu';
    const secret = this.secrets.get(feishu ? im.feishuWebhookSecretName : im.telegramBotTokenSecretName);
    if (!secret) throw new Error('Missing delivery configuration');
    const url = feishu ? secret : `https://api.telegram.org/bot${encodeURIComponent(secret)}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type':'application/json' }, signal: AbortSignal.timeout(6000),
      body: JSON.stringify(feishu ? {msg_type:'text',content:{text}} : {chat_id:im.telegramChatId,text}),
    });
    if (!response.ok) throw new Error('IM rejected delivery ' + response.status);
    const ack = await response.json().catch(() => null) as {ok?: boolean; code?: number; StatusCode?: number} | null;
    if (!ack) return 'uncertain' as const;
    if (feishu ? (ack.code ?? ack.StatusCode) !== 0 : !ack.ok) throw new Error('IM rejected message');
  }
}

export class CompositeNotifier implements NotifierPort {
  constructor(private readonly notifiers: NotifierPort[]) {}

  add(notifier: NotifierPort): void { this.notifiers.push(notifier); }

  targets(): Map<string, NotifierPort> {
    const targets = new Map<string, NotifierPort>();
    for (const notifier of this.notifiers) {
      const id = notifier.destination ? notifier.destination() : notifier.constructor.name;
      if (id) targets.set(createHash('sha256').update(id).digest('hex'), notifier);
    }
    return targets;
  }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): Promise<void> {
    const results = await Promise.allSettled([...this.targets().values()].map(n=>n.notify(title,body,urgency)));
    if (results.some(r=>r.status === 'rejected' || r.value === 'uncertain')) console.warn('[kith] Notification not confirmed');
  }
}

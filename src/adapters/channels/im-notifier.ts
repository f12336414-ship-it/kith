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

  isVerifiedPersonalTarget(): boolean {
    return false;
  }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal') {
    if (!this.destination()) return 'skipped' as const;
    const im = this.settings.get().im;
    const text = (urgency === 'urgent' ? '[Kith 紧急] ' : '[Kith] ') + title + '\n' + body;
    const feishu = this.kind === 'feishu';
    const secret = this.secrets.get(feishu ? im.feishuWebhookSecretName : im.telegramBotTokenSecretName);
    if (!secret?.trim() || (feishu && (!URL.canParse(secret) || new URL(secret).protocol !== 'https:'))) return 'failed' as const;
    const url = feishu ? secret : `https://api.telegram.org/bot${encodeURIComponent(secret)}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type':'application/json' }, signal: AbortSignal.timeout(6000),
      body: JSON.stringify(feishu ? {msg_type:'text',content:{text}} : {chat_id:im.telegramChatId,text}),
    });
    if (response.status === 408) return 'uncertain' as const;
    if (response.status >= 400 && response.status < 500 && response.status !== 429) return 'failed' as const;
    if (!response.ok) throw new Error('IM rejected delivery ' + response.status);
    const ack = await response.json().catch(() => null) as {ok?: boolean; error_code?: number; code?: number; StatusCode?: number} | null;
    if (!ack) return 'uncertain' as const;
    const code = feishu ? ack.code ?? ack.StatusCode : ack.error_code;
    if (feishu ? code === 0 : ack.ok === true) return;
    if (code === 429 || (code && code >= 500 && code < 600)) throw new Error('IM temporarily unavailable');
    return code === undefined ? 'uncertain' as const : 'failed' as const;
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

  namedTargets(): Map<string, NotifierPort> {
    const targets = new Map<string, NotifierPort>();
    for (const notifier of this.notifiers) {
      const id = notifier.destination?.();
      if (id) targets.set(id, notifier);
    }
    return targets;
  }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): Promise<void> {
    const results = await Promise.allSettled([...this.targets().values()].map(n=>n.notify(title,body,urgency)));
    if (results.some(r=>r.status === 'rejected' || r.value === 'uncertain' || r.value === 'failed')) console.warn('[kith] Notification not confirmed');
  }
}

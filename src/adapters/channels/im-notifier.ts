import type { NotifierPort, SecretsPort, SettingsPort } from '../../contracts/ports.js';

export class ImNotifier implements NotifierPort {
  constructor(
    private readonly settings: SettingsPort,
    private readonly secrets: SecretsPort
  ) {}

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): Promise<void> {
    const im = this.settings.get().im;
    const prefix = urgency === 'urgent' ? '[Kith 紧急] ' : '[Kith] ';
    const text = `${prefix}${title}\n${body}`;

    if (im.feishuEnabled) {
      const url = this.secrets.get(im.feishuWebhookSecretName);
      if (url) {
        try {
          await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ msg_type: 'text', content: { text } }),
            signal: AbortSignal.timeout(6000),
          });
        } catch {}
      }
    }

    if (im.telegramEnabled && im.telegramChatId) {
      const token = this.secrets.get(im.telegramBotTokenSecretName);
      if (token) {
        try {
          await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: im.telegramChatId, text }),
            signal: AbortSignal.timeout(6000),
          });
        } catch {}
      }
    }
  }
}

export class CompositeNotifier implements NotifierPort {
  constructor(private readonly notifiers: NotifierPort[]) {}

  add(notifier: NotifierPort): void {
    this.notifiers.push(notifier);
  }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): Promise<void> {
    await Promise.allSettled(this.notifiers.map((n) => n.notify(title, body, urgency)));
  }
}

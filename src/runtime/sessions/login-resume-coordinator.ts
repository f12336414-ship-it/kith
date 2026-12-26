import { DEFAULT_CHAT_SCOPE } from '../../contracts/context-types.js';
import type { EventBusPort } from '../../contracts/events.js';

export interface LoginResumeDeps {
  eventBus: EventBusPort;
  wasLoginHandled: (loginRequestId: string) => boolean;
  hasLoginWaiter: (site: string, scopeId?: string) => boolean;
  sendChatMessage: (text: string, scopeId: string) => Promise<unknown>;
}

export class LoginResumeCoordinator {
  private unsub?: () => void;

  constructor(private readonly deps: LoginResumeDeps) {}

  start(): void {
    if (this.unsub) return;
    this.unsub = this.deps.eventBus.on('login.resolved', (ev) => {
      if (ev.status !== 'completed' || ev.awaited) return;
      if (this.deps.wasLoginHandled(ev.id)) return;
      if (this.deps.hasLoginWaiter(ev.site, ev.scopeId)) return;
      const extra = ev.savedSecretKeys?.length
        ? `（凭据已存入密钥库：${ev.savedSecretKeys.join(', ')}）`
        : '';
      void this.deps.sendChatMessage(`我已完成 ${ev.site} (${ev.url}) 的登录${extra}，请继续之前的工作。`, ev.scopeId ?? DEFAULT_CHAT_SCOPE).catch(() => undefined);
    });
  }

  dispose(): void {
    this.unsub?.();
    this.unsub = undefined;
  }
}

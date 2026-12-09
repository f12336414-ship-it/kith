import type { EventBusPort } from '../contracts/events.js';

export interface LoginResumeDeps {
  eventBus: EventBusPort;
  wasLoginHandled: (loginRequestId: string) => boolean;
  hasLoginWaiter: (site: string) => boolean;
  isChatBusy: () => boolean;
  sendChatMessage: (text: string) => Promise<unknown>;
}

export class LoginResumeCoordinator {
  private unsub?: () => void;

  constructor(private readonly deps: LoginResumeDeps) {}

  start(): void {
    if (this.unsub) return;
    this.unsub = this.deps.eventBus.on('login.resolved', (ev) => {
      if (ev.status !== 'completed' || ev.awaited) return;
      if (this.deps.wasLoginHandled(ev.id)) return;
      if (this.deps.hasLoginWaiter(ev.site)) return;
      if (this.deps.isChatBusy()) return;
      const extra = ev.savedSecretKeys?.length
        ? `（凭据已存入密钥库：${ev.savedSecretKeys.join(', ')}）`
        : '';
      void this.deps.sendChatMessage(`我已完成 ${ev.site} (${ev.url}) 的登录${extra}，请继续之前的工作。`);
    });
  }

  dispose(): void {
    this.unsub?.();
    this.unsub = undefined;
  }
}

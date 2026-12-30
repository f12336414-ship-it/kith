export class WorkerStallWatchdog {
  private lastActivityAt = Date.now();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly timeoutMs: number,
    private readonly isPaused: () => boolean,
    private readonly onStall: (elapsedMs: number) => void,
  ) {}

  touch(): void {
    if (!this.stopped) this.lastActivityAt = Date.now();
  }

  start(): void {
    if (this.stopped || this.timer || this.timeoutMs <= 0) return;
    const pollMs = Math.min(Math.max(20, Math.floor(this.timeoutMs / 4)), 5_000);
    this.timer = setInterval(() => {
      if (this.stopped) return;
      if (this.isPaused()) {
        this.lastActivityAt = Date.now();
        return;
      }
      const elapsed = Date.now() - this.lastActivityAt;
      if (elapsed >= this.timeoutMs) {
        this.stop();
        this.onStall(elapsed);
      }
    }, pollMs).unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

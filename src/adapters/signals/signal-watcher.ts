import type { SignalWatcherPort } from '../../contracts/ports.js';
import type { ProactiveSignalInput } from '../../contracts/runtime-types.js';
import type { RadarConfig } from '../../contracts/settings-types.js';
import { DirSignalSource, FeedSignalSource, type SignalSource } from './signal-sources.js';

export type { SignalSource };

export class SignalWatcher implements SignalWatcherPort {
  private polling = false;
  private timer: NodeJS.Timeout | null = null;
  private config: RadarConfig;
  private readonly sources: SignalSource[];

  constructor(
    initialConfig: RadarConfig,
    private readonly onSignal: (signal: ProactiveSignalInput) => Promise<void>,
    sources?: SignalSource[]
  ) {
    this.config = structuredClone(initialConfig);
    this.sources = sources ? [...sources] : [new DirSignalSource(), new FeedSignalSource()];
  }

  registerSource(source: SignalSource): this {
    this.sources.push(source);
    return this;
  }

  start(): void {
    this.stop();
    const interval = Math.max(10_000, this.config.pollIntervalMs || 300_000);
    this.timer = setInterval(() => {
      void this.pollOnce().catch(() => console.warn('[kith] Signal polling failed'));
    }, interval);
    this.timer.unref();
  }

  reload(config: RadarConfig): void {
    this.config = structuredClone(config);
    if (this.timer) this.start();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try { return await this.pollSources(); } finally { this.polling = false; }
  }

  private async pollSources(): Promise<number> {
    let emitted = 0;
    for (const source of this.sources) {
      emitted += await source.poll(this.config, this.onSignal);
    }
    return emitted;
  }
}

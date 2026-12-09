import type {
  AgentEnginePort,
  AgentSessionHandle,
  AgentSessionOptions,
  SettingsPort,
} from '../../contracts/ports.js';
import type { ConnectionTestResult } from '../../contracts/settings-types.js';

export class EngineRegistry {
  private readonly engines = new Map<string, AgentEnginePort>();

  constructor(
    initial?: Record<string, AgentEnginePort>,
    private readonly fallbackId = 'acp'
  ) {
    if (initial) {
      for (const [id, engine] of Object.entries(initial)) {
        this.engines.set(id, engine);
      }
    }
  }

  register(id: string, engine: AgentEnginePort): this {
    this.engines.set(id, engine);
    return this;
  }

  get(id: string): AgentEnginePort {
    const hit = this.engines.get(id) ?? this.engines.get(this.fallbackId);
    if (!hit) {
      throw new Error(`No agent engine registered for '${id}' (fallback '${this.fallbackId}').`);
    }
    return hit;
  }

  listIds(): string[] {
    return [...this.engines.keys()];
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...new Set(this.engines.values())].map((e) => e.dispose()));
  }
}

export class RouterEngine implements AgentEnginePort {
  constructor(
    private readonly lane: 'chat' | 'task',
    private readonly settings: SettingsPort,
    private readonly registry: EngineRegistry
  ) {}

  get name(): string {
    return this.pickEngine().name;
  }

  createSession(options: AgentSessionOptions): Promise<AgentSessionHandle> {
    return this.pickEngine().createSession(options);
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const engine = this.pickEngine();
    if (engine.testConnection) return engine.testConnection();
    return { ok: true, engine: engine.name, latencyMs: 0, detail: 'Probe not implemented for engine' };
  }

  async dispose(): Promise<void> {
    // Underlying engines are disposed by EngineRegistry / composition root.
  }

  private pickEngine(): AgentEnginePort {
    const cfg = this.settings.get();
    const mode = this.lane === 'chat' ? cfg.chatEngine : cfg.taskEngine;
    return this.registry.get(mode);
  }
}

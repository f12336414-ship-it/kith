import type {
  AgentEnginePort,
  AgentSessionHandle,
  AgentSessionOptions,
  SettingsPort,
} from '../../contracts/ports.js';
import type { ConnectionTestResult } from '../../contracts/settings-types.js';

export class RouterEngine implements AgentEnginePort {
  constructor(
    private readonly lane: 'chat' | 'task',
    private readonly settings: SettingsPort,
    private readonly acpEngine: AgentEnginePort,
    private readonly modelProviderEngine: AgentEnginePort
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
    // Underlying engines are disposed directly by composition root.
  }

  private pickEngine(): AgentEnginePort {
    const cfg = this.settings.get();
    const mode = this.lane === 'chat' ? cfg.chatEngine : cfg.taskEngine;
    return mode === 'model-provider' ? this.modelProviderEngine : this.acpEngine;
  }
}

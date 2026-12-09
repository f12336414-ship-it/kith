import { randomUUID } from 'node:crypto';
import type { UsageRepo } from '../../contracts/ports.js';
import type { BillingMode, UsageRecord, UsageSummary } from '../../contracts/types.js';

export interface RecordUsageInput {
  lane: 'chat' | 'task' | 'proactive';
  taskId?: string;
  engine: string;
  model?: string;
  billingMode: BillingMode;
  inputTokens?: number;
  outputTokens?: number;
  turns?: number;
  toolCalls?: number;
  durationMs: number;
  costUsd?: number;
}

export class BillingService {
  constructor(private readonly usageRepo: UsageRepo) {}

  record(input: RecordUsageInput): UsageRecord {
    const entry: UsageRecord = {
      id: randomUUID(),
      lane: input.lane,
      taskId: input.taskId,
      engine: input.engine,
      model: input.model,
      billingMode: input.billingMode,
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      turns: input.turns ?? 1,
      toolCalls: input.toolCalls ?? 0,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      costUsd: input.costUsd ?? 0,
      createdAt: new Date().toISOString(),
    };
    this.usageRepo.record(entry);
    return entry;
  }

  summary(): UsageSummary {
    return this.usageRepo.summary();
  }
}

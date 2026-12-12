import { randomUUID } from 'node:crypto';
import type { BillingRecorderPort, RecordUsageInput, UsageRepo } from '../../contracts/ports.js';
import type { UsageRecord, UsageSummary } from '../../contracts/types.js';
import { redactSecrets } from '../../kernel/dlp.js';

export function recordUsage(billing: BillingRecorderPort, usage: RecordUsageInput, replyId?: string): void {
  try {
    billing.record(usage);
  } catch (error) {
    const pending = { replyId, ...usage, createdAt: new Date().toISOString() };
    console.warn('[kith] Unrecorded usage', redactSecrets(JSON.stringify(pending)), redactSecrets(String(error)));
  }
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

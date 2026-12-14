import type { DatabaseSync } from 'node:sqlite';
import type { UsageRepo } from '../../contracts/ports.js';
import type { UsageRecord, UsageSummary } from '../../contracts/types.js';

export class SqliteUsageStore implements UsageRepo {
  constructor(private readonly db: DatabaseSync) {}

  record(entry: UsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO usage_ledger (id, lane, task_id, engine, model, billing_mode, input_tokens, output_tokens, turns, tool_calls, duration_ms, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.lane,
        entry.taskId ?? null,
        entry.engine,
        entry.model ?? null,
        entry.billingMode,
        entry.inputTokens,
        entry.outputTokens,
        entry.turns,
        entry.toolCalls,
        entry.durationMs,
        entry.costUsd,
        entry.createdAt
      );
  }

  summary(): UsageSummary {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS in_tok,
                COALESCE(SUM(output_tokens), 0) AS out_tok,
                COALESCE(SUM(CASE WHEN billing_mode = 'api_token' THEN input_tokens ELSE 0 END), 0) AS api_in_tok,
                COALESCE(SUM(CASE WHEN billing_mode = 'api_token' THEN output_tokens ELSE 0 END), 0) AS api_out_tok,
                COALESCE(SUM(CASE WHEN billing_mode = 'acp_subscription' THEN input_tokens ELSE 0 END), 0) AS sub_in_tok,
                COALESCE(SUM(CASE WHEN billing_mode = 'acp_subscription' THEN output_tokens ELSE 0 END), 0) AS sub_out_tok,
                COALESCE(SUM(turns), 0) AS turns,
                COALESCE(SUM(tool_calls), 0) AS tools, COALESCE(SUM(duration_ms), 0) AS dur,
                COALESCE(SUM(cost_usd), 0) AS cost
         FROM usage_ledger`
      )
      .get() as Record<string, unknown>;
    return {
      totalCalls: Number(row.calls),
      totalInputTokens: Number(row.in_tok),
      totalOutputTokens: Number(row.out_tok),
      apiInputTokens: Number(row.api_in_tok),
      apiOutputTokens: Number(row.api_out_tok),
      subscriptionInputTokens: Number(row.sub_in_tok),
      subscriptionOutputTokens: Number(row.sub_out_tok),
      totalTurns: Number(row.turns),
      totalToolCalls: Number(row.tools),
      totalDurationMs: Number(row.dur),
      totalCostUsd: Number(row.cost),
    };
  }
}

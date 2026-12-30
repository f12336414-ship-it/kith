import type { DatabaseSync } from 'node:sqlite';
import type { ConnectionUsageStats } from '../../contracts/model-types.js';
import type { UsageRepo } from '../../contracts/ports.js';
import type { UsageBreakdownItem, UsageDailyPoint, UsageRecord, UsageSummary } from '../../contracts/types.js';

function mapBreakdownRow(row: Record<string, unknown>): UsageBreakdownItem {
  return {
    key: String(row.key ?? 'unknown'),
    calls: Number(row.calls),
    inputTokens: Number(row.in_tok),
    outputTokens: Number(row.out_tok),
    toolCalls: Number(row.tools),
    durationMs: Number(row.dur),
  };
}

export class SqliteUsageStore implements UsageRepo {
  constructor(private readonly db: DatabaseSync) {}

  record(entry: UsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO usage_ledger (id, lane, task_id, connection_id, engine, model, billing_mode, input_tokens, output_tokens, turns, tool_calls, duration_ms, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.lane,
        entry.taskId ?? null,
        entry.connectionId ?? null,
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

  summaryByConnection(): Record<string, ConnectionUsageStats> {
    const rows = this.db
      .prepare(
        `SELECT connection_id,
                COUNT(*) AS calls,
                COALESCE(SUM(CASE WHEN date(created_at, 'localtime') = date('now', 'localtime') THEN 1 ELSE 0 END), 0) AS today_calls,
                COALESCE(SUM(input_tokens), 0) AS in_tok,
                COALESCE(SUM(output_tokens), 0) AS out_tok,
                COALESCE(SUM(CASE WHEN date(created_at, 'localtime') = date('now', 'localtime') THEN cost_usd ELSE 0 END), 0) AS today_cost,
                COALESCE(SUM(cost_usd), 0) AS total_cost
         FROM usage_ledger
         WHERE connection_id IS NOT NULL AND TRIM(connection_id) != ''
         GROUP BY connection_id`
      )
      .all() as Array<Record<string, unknown>>;
    const out: Record<string, ConnectionUsageStats> = {};
    for (const r of rows) {
      out[String(r.connection_id)] = {
        calls: Number(r.calls),
        todayCalls: Number(r.today_calls),
        inputTokens: Number(r.in_tok),
        outputTokens: Number(r.out_tok),
        todayCostUsd: Number(Number(r.today_cost).toFixed(6)),
        totalCostUsd: Number(Number(r.total_cost).toFixed(6)),
      };
    }
    return out;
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
      daily: this.queryDaily(),
      byLane: this.queryGroup(`lane`),
      byModel: this.queryGroup(`COALESCE(NULLIF(TRIM(model), ''), engine)`, 8),
    };
  }

  private queryDaily(): UsageDailyPoint[] {
    const rows = this.db
      .prepare(
        `SELECT day, calls, in_tok, out_tok, tools, dur FROM (
           SELECT date(created_at, 'localtime') AS day, COUNT(*) AS calls,
                  COALESCE(SUM(input_tokens), 0) AS in_tok, COALESCE(SUM(output_tokens), 0) AS out_tok,
                  COALESCE(SUM(tool_calls), 0) AS tools, COALESCE(SUM(duration_ms), 0) AS dur
           FROM usage_ledger
           GROUP BY day ORDER BY day DESC LIMIT 7
         ) ORDER BY day ASC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      day: String(r.day),
      calls: Number(r.calls),
      inputTokens: Number(r.in_tok),
      outputTokens: Number(r.out_tok),
      toolCalls: Number(r.tools),
      durationMs: Number(r.dur),
    }));
  }

  private queryGroup(expr: string, limit?: number): UsageBreakdownItem[] {
    const limitSql = limit ? ` LIMIT ${limit}` : '';
    const rows = this.db
      .prepare(
        `SELECT ${expr} AS key, COUNT(*) AS calls,
                COALESCE(SUM(input_tokens), 0) AS in_tok, COALESCE(SUM(output_tokens), 0) AS out_tok,
                COALESCE(SUM(tool_calls), 0) AS tools, COALESCE(SUM(duration_ms), 0) AS dur
         FROM usage_ledger
         GROUP BY key
         ORDER BY (COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(output_tokens), 0)) DESC, calls DESC${limitSql}`
      )
      .all() as Record<string, unknown>[];
    return rows.map(mapBreakdownRow);
  }
}

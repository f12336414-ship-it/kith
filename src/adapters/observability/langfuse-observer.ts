import crypto from 'node:crypto';
import type { ObservabilityPort, SecretsPort, SettingsPort, TurnTracePayload } from '../../contracts/ports.js';
import type { ConnectionTestResult } from '../../contracts/settings-types.js';
import { buildOtelTracesPayload, normalizeOtelTraceId } from './langfuse-otel.js';

function cleanBaseUrl(raw?: string): string {
  return (raw || '').trim().replace(/\/+$/, '');
}

export class LangfuseObserver implements ObservabilityPort {
  constructor(
    private readonly settings: SettingsPort,
    private readonly secrets: SecretsPort
  ) {}

  getTraceUrl(traceId: string): string | undefined {
    const cfg = this.settings.get().observability;
    const base = cleanBaseUrl(cfg.langfuseBaseUrl);
    return cfg.langfuseEnabled && base ? `${base}/trace/${encodeURIComponent(normalizeOtelTraceId(traceId))}` : undefined;
  }

  async recordTurnTrace(trace: TurnTracePayload): Promise<{ exported: boolean; error?: string }> {
    const cfg = this.settings.get().observability;
    const base = cleanBaseUrl(cfg.langfuseBaseUrl);
    if (!cfg.langfuseEnabled || !base) return { exported: false };

    const auth = this.getBasicAuthHeader(cfg.langfusePublicKeySecretName, cfg.langfuseSecretKeySecretName);
    if (!auth) return { exported: false, error: 'Missing Langfuse API keys' };

    try {
      const otelRes = await fetch(`${base}/api/public/otel/v1/traces`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: auth,
          'x-langfuse-ingestion-version': '4',
        },
        body: JSON.stringify(buildOtelTracesPayload(trace)),
        signal: AbortSignal.timeout(5000),
      });
      if (otelRes.ok) return { exported: true };
      if (otelRes.status !== 404) {
        const bodyHint = (await otelRes.text().catch(() => '')).slice(0, 120);
        const errMsg = `OTLP HTTP ${otelRes.status}${bodyHint ? `: ${bodyHint}` : ''}`;
        console.warn('[kith][langfuse] trace export failed:', errMsg);
        return { exported: false, error: errMsg };
      }

      const batch = this.buildIngestionBatch(trace);
      const res = await fetch(`${base}/api/public/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify({ batch }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        const errMsg = `HTTP ${res.status}`;
        console.warn('[kith][langfuse] trace export failed:', errMsg);
        return { exported: false, error: errMsg };
      }
      return { exported: true };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn('[kith][langfuse] trace export error:', errMsg);
      return { exported: false, error: errMsg };
    }
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const started = Date.now();
    const cfg = this.settings.get().observability;
    const base = cleanBaseUrl(cfg.langfuseBaseUrl) || 'http://127.0.0.1:3001';

    let healthDetail = '';
    try {
      const hRes = await fetch(`${base}/api/public/health`, { signal: AbortSignal.timeout(4000) });
      if (!hRes.ok) {
        return {
          ok: false,
          engine: 'langfuse',
          latencyMs: Date.now() - started,
          detail: `Langfuse 健康检查返回 HTTP ${hRes.status}`,
          actionHint: `请确认本地 Langfuse 服务在 ${base} 正常运行。`,
        };
      }
      const hJson = (await hRes.json()) as { status?: string; version?: string };
      healthDetail = `v${hJson.version || 'unknown'} (${hJson.status || 'OK'})`;
    } catch (err) {
      return {
        ok: false,
        engine: 'langfuse',
        latencyMs: Date.now() - started,
        detail: `无法连接到 Langfuse (${err instanceof Error ? err.message : String(err)})`,
        actionHint: `请检查 Docker 容器 langfuse-web 是否在 ${base} 正常监听。`,
      };
    }

    const auth = this.getBasicAuthHeader(cfg.langfusePublicKeySecretName, cfg.langfuseSecretKeySecretName);
    if (!auth) {
      return {
        ok: false,
        engine: 'langfuse',
        latencyMs: Date.now() - started,
        detail: `Langfuse 服务在线 ${healthDetail}，但尚未配置 Public Key / Secret Key`,
        actionHint: `请在本地 Langfuse (${base}) 的 Project Settings 中创建 API Key 并粘贴到下方保存测试。`,
      };
    }

    try {
      const res = await fetch(`${base}/api/public/projects`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        return {
          ok: false,
          engine: 'langfuse',
          latencyMs: Date.now() - started,
          detail: `Langfuse 鉴权未通过 (HTTP ${res.status})`,
          actionHint: '请核对 Public Key (pk-lf-...) 与 Secret Key (sk-lf-...) 是否对应当前项目。',
        };
      }
      let projectName = '';
      try {
        const body = (await res.json()) as { data?: Array<{ name?: string }> };
        projectName = body.data?.[0]?.name?.trim() || '';
      } catch {}
      return {
        ok: true,
        engine: 'langfuse',
        latencyMs: Date.now() - started,
        detail: `Langfuse 连接与鉴权验证通过 · ${healthDetail}${projectName ? ` · 项目 ${projectName}` : ''}`,
      };
    } catch (err) {
      return {
        ok: false,
        engine: 'langfuse',
        latencyMs: Date.now() - started,
        detail: err instanceof Error ? err.message : String(err),
        actionHint: `请检查 ${base} 连通性。`,
      };
    }
  }

  private getBasicAuthHeader(pubKeyName: string, secKeyName: string): string | null {
    const pub = (this.secrets.get(pubKeyName) || process.env[pubKeyName] || '').trim();
    const sec = (this.secrets.get(secKeyName) || process.env[secKeyName] || '').trim();
    if (!pub || !sec) return null;
    return `Basic ${Buffer.from(`${pub}:${sec}`, 'utf8').toString('base64')}`;
  }

  private buildIngestionBatch(trace: TurnTracePayload): Array<Record<string, unknown>> {
    const ts = trace.endedAt;
    const totalTokens = (trace.inputTokens ?? 0) + (trace.outputTokens ?? 0);
    const batch: Array<Record<string, unknown>> = [
      {
        id: crypto.randomUUID(),
        type: 'trace-create',
        timestamp: ts,
        body: {
          id: trace.traceId,
          timestamp: trace.startedAt,
          name: `kith.${trace.lane}.turn`,
          sessionId: trace.sessionId,
          input: trace.input,
          output: trace.output,
          tags: ['kith', trace.lane, trace.engine],
          metadata: {
            engine: trace.engine,
            model: trace.model,
            durationMs: trace.durationMs,
            ttftMs: trace.ttftMs,
            thoughtTokens: trace.thoughtTokens,
            error: trace.error,
          },
        },
      },
    ];

    for (const step of trace.steps) {
      batch.push({
        id: crypto.randomUUID(),
        type: 'span-create',
        timestamp: step.endedAt,
        body: {
          id: crypto.randomUUID(),
          traceId: trace.traceId,
          name: `route:${step.stage}`,
          startTime: step.startedAt,
          endTime: step.endedAt,
          level: step.status === 'error' ? 'ERROR' : 'DEFAULT',
          statusMessage: step.detail,
          metadata: { label: step.label, durationMs: step.durationMs, ...step.meta },
        },
      });
    }

    const genStartMs = Date.parse(trace.startedAt);
    const completionStart =
      trace.ttftMs !== undefined && !Number.isNaN(genStartMs)
        ? new Date(genStartMs + trace.ttftMs).toISOString()
        : undefined;

    batch.push({
      id: crypto.randomUUID(),
      type: 'generation-create',
      timestamp: ts,
      body: {
        id: crypto.randomUUID(),
        traceId: trace.traceId,
        name: trace.engine,
        model: trace.model || trace.engine,
        startTime: trace.startedAt,
        endTime: trace.endedAt,
        ...(completionStart ? { completionStartTime: completionStart } : {}),
        input: trace.input,
        output: trace.output,
        usage:
          trace.inputTokens !== undefined || trace.outputTokens !== undefined
            ? { input: trace.inputTokens ?? 0, output: trace.outputTokens ?? 0, total: totalTokens }
            : undefined,
        level: trace.error ? 'ERROR' : 'DEFAULT',
        statusMessage: trace.error,
        metadata: {
          ...(trace.thoughts ? { thoughts: trace.thoughts } : {}),
          ...(trace.thoughtTokens !== undefined ? { thoughtTokens: trace.thoughtTokens } : {}),
          ttftMs: trace.ttftMs,
        },
      },
    });

    for (const tc of trace.toolCalls) {
      batch.push({
        id: crypto.randomUUID(),
        type: 'span-create',
        timestamp: tc.timestamp,
        body: {
          id: crypto.randomUUID(),
          traceId: trace.traceId,
          name: `tool:${tc.title}`,
          startTime: tc.timestamp,
          endTime: tc.timestamp,
          metadata: { toolCallId: tc.id, status: tc.status },
        },
      });
    }

    return batch;
  }
}

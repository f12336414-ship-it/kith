import crypto from 'node:crypto';
import type { TurnTracePayload } from '../../contracts/ports.js';

interface OtelAttr {
  key: string;
  value: { stringValue?: string; intValue?: number; boolValue?: boolean; arrayValue?: { values: Array<{ stringValue: string }> } };
}

export function normalizeOtelTraceId(raw: string): string {
  const stripped = raw.trim().replace(/-/g, '').toLowerCase();
  if (/^[0-9a-f]{32}$/.test(stripped)) return stripped;
  return crypto.createHash('sha256').update(raw || crypto.randomUUID()).digest('hex').slice(0, 32);
}

function toNano(iso: string): string {
  const ms = Date.parse(iso);
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return (BigInt(Math.max(0, Math.trunc(safeMs))) * 1_000_000n).toString();
}

function strAttr(key: string, val: string): OtelAttr {
  return { key, value: { stringValue: val } };
}

function intAttr(key: string, val: number): OtelAttr {
  return { key, value: { intValue: Math.trunc(val) } };
}

function metaAttrs(meta: Record<string, unknown>): OtelAttr[] {
  const out: OtelAttr[] = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null) continue;
    const key = `langfuse.observation.metadata.${k}`;
    if (typeof v === 'string') out.push(strAttr(key, v));
    else if (typeof v === 'number' && Number.isFinite(v)) out.push(intAttr(key, v));
    else if (typeof v === 'boolean') out.push({ key, value: { boolValue: v } });
    else out.push(strAttr(key, JSON.stringify(v)));
  }
  return out;
}

export function buildOtelTracesPayload(trace: TurnTracePayload): Record<string, unknown> {
  const traceId = normalizeOtelTraceId(trace.traceId);
  const rootSpanId = crypto.randomBytes(8).toString('hex');
  const traceName = trace.name || (trace.lane === 'task' ? 'Kith Task' : 'Kith Chat');
  const sessionId = trace.scopeId || trace.sessionId;
  const userId = trace.userId || 'owner';
  const tags = ['kith', trace.lane, trace.engine, ...(trace.scopeId ? [trace.scopeId] : [])];
  const sharedTraceAttrs: OtelAttr[] = [
    strAttr('langfuse.trace.name', traceName),
    strAttr('session.id', sessionId),
    strAttr('user.id', userId),
    { key: 'langfuse.trace.tags', value: { arrayValue: { values: tags.map((t) => ({ stringValue: t })) } } },
  ];

  const rootAttrs: OtelAttr[] = [
    strAttr('langfuse.observation.type', 'agent'),
    ...sharedTraceAttrs,
    strAttr('langfuse.trace.input', trace.input),
    strAttr('langfuse.observation.input', trace.input),
    strAttr('langfuse.trace.output', trace.output),
    strAttr('langfuse.observation.output', trace.output),
    strAttr('langfuse.observation.level', trace.error ? 'ERROR' : 'DEFAULT'),
    ...(trace.error ? [strAttr('langfuse.observation.status_message', trace.error)] : []),
    ...metaAttrs({
      lane: trace.lane,
      engine: trace.engine,
      model: trace.model,
      scopeId: trace.scopeId,
      durationMs: trace.durationMs,
      ttftMs: trace.ttftMs,
      thoughtTokens: trace.thoughtTokens,
      ...trace.metadata,
    }),
  ];

  const genAttrs: OtelAttr[] = [
    strAttr('langfuse.observation.type', 'generation'),
    ...sharedTraceAttrs,
    strAttr('langfuse.observation.input', trace.promptInput || trace.input),
    strAttr('langfuse.observation.output', trace.output),
    strAttr('gen_ai.request.model', trace.model || trace.engine),
    strAttr('langfuse.observation.level', trace.error ? 'ERROR' : 'DEFAULT'),
    ...(trace.error ? [strAttr('langfuse.observation.status_message', trace.error)] : []),
    ...(trace.inputTokens !== undefined ? [intAttr('gen_ai.usage.input_tokens', trace.inputTokens)] : []),
    ...(trace.outputTokens !== undefined ? [intAttr('gen_ai.usage.output_tokens', trace.outputTokens)] : []),
    ...metaAttrs({
      ...(trace.thoughts ? { thoughts: trace.thoughts } : {}),
      ...(trace.thoughtTokens !== undefined ? { thoughtTokens: trace.thoughtTokens } : {}),
      ttftMs: trace.ttftMs,
    }),
  ];

  const genStartMs = Date.parse(trace.startedAt);
  if (trace.ttftMs !== undefined && !Number.isNaN(genStartMs)) {
    genAttrs.push(strAttr('langfuse.observation.completion_start_time', new Date(genStartMs + trace.ttftMs).toISOString()));
  }

  const spans: Array<Record<string, unknown>> = [
    {
      traceId,
      spanId: rootSpanId,
      name: traceName,
      kind: 1,
      startTimeUnixNano: toNano(trace.startedAt),
      endTimeUnixNano: toNano(trace.endedAt),
      attributes: rootAttrs,
      status: { code: trace.error ? 2 : 1, ...(trace.error ? { message: trace.error } : {}) },
    },
    {
      traceId,
      spanId: crypto.randomBytes(8).toString('hex'),
      parentSpanId: rootSpanId,
      name: trace.model || trace.engine,
      kind: 3,
      startTimeUnixNano: toNano(trace.startedAt),
      endTimeUnixNano: toNano(trace.endedAt),
      attributes: genAttrs,
      status: { code: trace.error ? 2 : 1, ...(trace.error ? { message: trace.error } : {}) },
    },
  ];

  for (const step of trace.steps) {
    spans.push({
      traceId,
      spanId: crypto.randomBytes(8).toString('hex'),
      parentSpanId: rootSpanId,
      name: `route:${step.stage}`,
      kind: 1,
      startTimeUnixNano: toNano(step.startedAt),
      endTimeUnixNano: toNano(step.endedAt),
      attributes: [
        strAttr('langfuse.observation.type', 'span'),
        ...sharedTraceAttrs,
        strAttr('langfuse.observation.level', step.status === 'error' ? 'ERROR' : 'DEFAULT'),
        ...(step.detail ? [strAttr('langfuse.observation.status_message', step.detail)] : []),
        ...metaAttrs({ label: step.label, durationMs: step.durationMs, ...step.meta }),
      ],
      status: { code: step.status === 'error' ? 2 : 1 },
    });
  }

  for (const tc of trace.toolCalls) {
    const tNano = toNano(tc.timestamp);
    spans.push({
      traceId,
      spanId: crypto.randomBytes(8).toString('hex'),
      parentSpanId: rootSpanId,
      name: `tool:${tc.title}`,
      kind: 1,
      startTimeUnixNano: tNano,
      endTimeUnixNano: tNano,
      attributes: [
        strAttr('langfuse.observation.type', 'tool'),
        ...sharedTraceAttrs,
        strAttr('langfuse.observation.level', tc.status === 'failed' ? 'ERROR' : 'DEFAULT'),
        ...metaAttrs({ toolCallId: tc.id, status: tc.status }),
      ],
      status: { code: tc.status === 'failed' ? 2 : 1 },
    });
  }

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            strAttr('service.name', 'kith'),
            strAttr('langfuse.environment', 'default'),
          ],
        },
        scopeSpans: [{ scope: { name: 'kith.observability', version: '1.0.0' }, spans }],
      },
    ],
  };
}

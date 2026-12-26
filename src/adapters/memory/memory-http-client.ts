import type {
  MemoryActiveConstraintDto, MemoryChangeEvent, MemoryClientTelemetrySnapshot, MemoryDaemonHealthDto,
  MemoryEventBatchItem, MemoryMcpProbeResult, MemoryOutboxArtifactRef, MemoryRecallResultDto,
  MemoryReflectResultDto, MemoryServiceClientAuth, MemoryServiceClientPort, MemorySourceResultDto,
  MemorySyncEventsResponse, MemoryTimelineResultDto,
} from '../../contracts/memory-service-ports.js';
import type { SecretsPort } from '../../contracts/ports.js';
import {
  MemoryHttpTelemetry, memoryRoleKey, normalizeAndValidateBaseUrl, parseMcpBody,
  resolveMemoryMcpEndpoint, resolveMemoryTokenEnvKey,
} from './memory-http-telemetry.js';

const SHA256_RE = /^[a-f0-9]{64}$/i;

export class MemoryHttpError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code?: string) {
    super(message);
    this.name = 'MemoryHttpError';
  }
  get retryable(): boolean {
    return this.statusCode === 0 || this.statusCode === 408 || this.statusCode === 429 || this.statusCode >= 500;
  }
}

export interface MemoryHttpClientOptions {
  baseUrl: string;
  mcpGatewayUrl?: string;
  secrets: Pick<SecretsPort, 'get'>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class MemoryHttpClient implements MemoryServiceClientPort {
  private readonly baseUrl: string;
  private readonly mcpGatewayUrl?: string;
  private readonly secrets: Pick<SecretsPort, 'get'>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly telemetry = new MemoryHttpTelemetry();
  private rpcSeq = 0;

  constructor(opts: MemoryHttpClientOptions) {
    this.baseUrl = normalizeAndValidateBaseUrl(opts.baseUrl);
    this.mcpGatewayUrl = opts.mcpGatewayUrl?.trim() ? normalizeAndValidateBaseUrl(opts.mcpGatewayUrl) : undefined;
    this.secrets = opts.secrets;
    this.timeoutMs = Math.max(1000, opts.timeoutMs ?? 15_000);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  getTelemetry(): MemoryClientTelemetrySnapshot {
    return this.telemetry.getSnapshot();
  }

  private resolveToken(auth: MemoryServiceClientAuth, viaGateway = false): string {
    if (auth.token?.trim()) return auth.token.trim();
    const envKey = resolveMemoryTokenEnvKey(auth, viaGateway);
    const token = this.secrets.get(envKey)?.trim();
    if (!token) throw new MemoryHttpError(`Missing memory service credential: ${envKey}`, 401, 'MISSING_TOKEN');
    return token;
  }

  private resolveMcpEndpoint(auth: MemoryServiceClientAuth): { url: string; viaGateway: boolean } {
    return resolveMemoryMcpEndpoint(this.baseUrl, this.mcpGatewayUrl, auth);
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT',
    urlOrPath: string,
    auth: MemoryServiceClientAuth,
    opts?: {
      body?: BodyInit; contentType?: string; accept?: string; signal?: AbortSignal;
      fullUrl?: boolean; viaGateway?: boolean; parseSse?: boolean; timeoutMs?: number;
    }
  ): Promise<T> {
    const token = this.resolveToken(auth, Boolean(opts?.viaGateway));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, opts?.timeoutMs ?? this.timeoutMs));
    timer.unref?.();
    const signal = opts?.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (opts?.contentType) headers['Content-Type'] = opts.contentType;
    if (opts?.accept) headers.Accept = opts.accept;
    const targetUrl = opts?.fullUrl ? urlOrPath : `${this.baseUrl}${urlOrPath}`;
    let res: Response;
    try {
      res = await this.fetchImpl(targetUrl, { method, headers, body: opts?.body, signal });
    } catch (err) {
      throw new MemoryHttpError(`Memory service request failed: ${err instanceof Error ? err.message : String(err)}`, 0, 'NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try { parsed = opts?.parseSse ? parseMcpBody(text) : (JSON.parse(text) as Record<string, unknown>); } catch {
        if (!res.ok) throw new MemoryHttpError(text.slice(0, 300), res.status);
        throw new MemoryHttpError('Invalid JSON response from memory service', 502, 'BAD_JSON');
      }
    }
    if (!res.ok) {
      throw new MemoryHttpError(
        typeof parsed.error === 'string' ? parsed.error : `HTTP ${res.status}`,
        res.status,
        typeof parsed.code === 'string' ? parsed.code : undefined
      );
    }
    return parsed as T;
  }

  private mcpRequest<T>(url: string, viaGateway: boolean, auth: MemoryServiceClientAuth, payload: unknown, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
    return this.requestJson<T>('POST', url, auth, {
      fullUrl: true, viaGateway, parseSse: true,
      contentType: 'application/json', accept: 'application/json, text/event-stream',
      body: JSON.stringify(payload), signal: opts?.signal, timeoutMs: opts?.timeoutMs,
    });
  }

  private async callMcpTool<T>(name: string, args: Record<string, unknown>, auth: MemoryServiceClientAuth, signal?: AbortSignal): Promise<T> {
    const { url, viaGateway } = this.resolveMcpEndpoint(auth);
    try {
      const rpc = await this.mcpRequest<{
        error?: { code?: number; message?: string };
        result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
      }>(url, viaGateway, auth, { jsonrpc: '2.0', id: ++this.rpcSeq, method: 'tools/call', params: { name, arguments: args } }, { signal });
      if (rpc.error) throw new MemoryHttpError(rpc.error.message ?? `MCP tool error: ${name}`, 400, 'MCP_ERROR');
      if (rpc.result?.isError === true) {
        const errText = rpc.result.content?.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').trim().slice(0, 500);
        throw new MemoryHttpError(errText || `MCP tool error: ${name}`, 400, 'MCP_TOOL_ERROR');
      }
      const text = rpc.result?.content?.[0]?.text;
      if (typeof text !== 'string') throw new MemoryHttpError(`MCP tool returned empty content: ${name}`, 502, 'MCP_EMPTY');
      const result = JSON.parse(text) as T;
      this.telemetry.recordMcpSuccess(auth);
      return result;
    } catch (err) {
      this.telemetry.recordMcpError(auth, err);
      throw err;
    }
  }

  async probeMcp(auth: MemoryServiceClientAuth, opts?: { timeoutMs?: number }): Promise<MemoryMcpProbeResult> {
    const checkedAt = new Date().toISOString();
    const roleKey = memoryRoleKey(auth);
    const { url, viaGateway } = this.resolveMcpEndpoint(auth);
    try {
      const rpc = await this.mcpRequest<{ error?: { message?: string }; result?: { tools?: Array<{ name?: string }> } }>(
        url, viaGateway, auth, { jsonrpc: '2.0', id: ++this.rpcSeq, method: 'tools/list', params: {} }, { timeoutMs: opts?.timeoutMs ?? 1500 },
      );
      if (rpc.error) throw new MemoryHttpError(rpc.error.message ?? 'MCP tools/list error', 400, 'MCP_ERROR');
      const tools = Array.isArray(rpc.result?.tools) ? rpc.result.tools.map((t) => String(t?.name ?? '')).filter(Boolean).sort() : [];
      this.telemetry.recordMcpSuccess(auth, tools.length);
      return { ok: true, viaGateway, tools, toolCount: tools.length, roleKey, checkedAt };
    } catch (err) {
      this.telemetry.recordMcpError(auth, err);
      return { ok: false, viaGateway, tools: [], toolCount: 0, roleKey, error: err instanceof Error ? err.message : String(err), checkedAt };
    }
  }

  registerWork(
    input: { workId: string; alias: string; title?: string },
    auth: MemoryServiceClientAuth = { role: 'sync' }
  ): Promise<{ ok: boolean; workId: string; alias: string }> {
    return this.requestJson<{ ok: boolean; workId: string; alias: string }>('POST', '/v1/works', auth, {
      contentType: 'application/json', body: JSON.stringify(input),
    });
  }

  async uploadBlob(sha256: string, data: Uint8Array, auth: MemoryServiceClientAuth = { role: 'sync' }) {
    const clean = sha256.toLowerCase();
    if (!SHA256_RE.test(clean)) throw new MemoryHttpError(`Invalid SHA-256 digest: ${sha256}`, 400, 'INVALID_DIGEST');
    const body = data instanceof Buffer ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return this.requestJson<{ digest: string; bytes: number }>('PUT', `/v1/blobs/${encodeURIComponent(clean)}`, auth, {
      body, contentType: 'application/octet-stream',
    });
  }

  async syncEvents(
    req: { sourceId: string; artifacts?: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>>; events: MemoryEventBatchItem[] },
    auth: MemoryServiceClientAuth = { role: 'sync' }
  ): Promise<MemorySyncEventsResponse> {
    try {
      const res = await this.requestJson<MemorySyncEventsResponse>('POST', '/v1/sync/events', auth, {
        contentType: 'application/json', body: JSON.stringify(req),
      });
      this.telemetry.recordSyncSuccess();
      return res;
    } catch (err) {
      this.telemetry.recordSyncError(err);
      throw err;
    }
  }

  listChanges(afterSeq: number, limit = 100, auth: MemoryServiceClientAuth = { role: 'sync' }) {
    const safeAfter = Math.max(0, Math.trunc(afterSeq));
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    return this.requestJson<{ committedSeq: number; changes: MemoryChangeEvent[] }>(
      'GET', `/v1/sync/changes?after_seq=${safeAfter}&limit=${safeLimit}`, auth
    );
  }

  listActiveConstraints(auth: MemoryServiceClientAuth = { role: 'sync' }) {
    return this.requestJson<{ committedSeq: number; constraints: MemoryActiveConstraintDto[] }>(
      'GET', '/v1/constraints/active', auth
    );
  }

  async recall(
    input: { query: string; workHint?: string; asOf?: string; knownAt?: string; limit?: number; maxChars?: number; includePlaybookHistory?: boolean; sidecarBudgetMs?: number },
    auth: MemoryServiceClientAuth = { role: 'supervisor' },
    opts?: { signal?: AbortSignal }
  ): Promise<MemoryRecallResultDto> {
    const res = await this.callMcpTool<MemoryRecallResultDto>('memory_recall', {
      query: input.query,
      ...(input.workHint ? { work_hint: input.workHint } : {}),
      ...(input.asOf ? { as_of: input.asOf } : {}),
      ...(input.knownAt ? { known_at: input.knownAt } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.maxChars !== undefined ? { max_chars: input.maxChars } : {}),
      ...(input.includePlaybookHistory ? { include_playbook_history: true } : {}),
      ...(input.sidecarBudgetMs !== undefined ? { sidecar_budget_ms: input.sidecarBudgetMs } : {}),
    }, auth, opts?.signal);
    this.telemetry.recordRecallSemantic(res);
    return res;
  }

  timeline(
    input: { workHint?: string; conversationId?: string; fromIso?: string; toIso?: string; order?: 'asc' | 'desc'; limit?: number; cursor?: string; includePlaybookHistory?: boolean },
    auth: MemoryServiceClientAuth = { role: 'supervisor' }
  ): Promise<MemoryTimelineResultDto> {
    return this.callMcpTool<MemoryTimelineResultDto>('memory_timeline', {
      ...(input.workHint ? { work_hint: input.workHint } : {}),
      ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
      ...(input.fromIso ? { from_iso: input.fromIso } : {}),
      ...(input.toIso ? { to_iso: input.toIso } : {}),
      ...(input.order ? { order: input.order } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.includePlaybookHistory ? { include_playbook_history: true } : {}),
    }, auth);
  }

  source(
    input: { targetKind: 'event' | 'memory' | 'artifact'; targetId: string; offset?: number; maxChars?: number },
    auth: MemoryServiceClientAuth = { role: 'supervisor' }
  ): Promise<MemorySourceResultDto> {
    return this.callMcpTool<MemorySourceResultDto>('memory_source', {
      target_kind: input.targetKind, target_id: input.targetId,
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
      ...(input.maxChars !== undefined ? { max_chars: input.maxChars } : {}),
    }, auth);
  }

  reflect(input: { query: string; workHint?: string; maxChars?: number }, auth: MemoryServiceClientAuth = { role: 'supervisor' }) {
    return this.callMcpTool<MemoryReflectResultDto>('memory_reflect', {
      query: input.query,
      ...(input.workHint ? { work_hint: input.workHint } : {}),
      ...(input.maxChars !== undefined ? { max_chars: input.maxChars } : {}),
    }, auth);
  }

  correct(
    input: {
      memoryId: string; expectedRevision: number; value: string; basis: 'user_explicit' | 'verified_receipt' | 'model_inferred';
      effectiveFrom: string; retroactive?: boolean; sourceEventIds: string[];
    },
    auth: MemoryServiceClientAuth = { role: 'mutator' }
  ): Promise<unknown> {
    return this.callMcpTool<unknown>('memory_correct', {
      memory_id: input.memoryId, expected_revision: input.expectedRevision, value: input.value,
      basis: input.basis, effective_from: input.effectiveFrom,
      ...(input.retroactive ? { retroactive: true } : {}),
      source_event_ids: input.sourceEventIds,
    }, auth);
  }

  forget(
    input: { targetKind: 'event' | 'memory' | 'artifact'; targetId: string; operationId: string; reason?: string },
    auth: MemoryServiceClientAuth = { role: 'mutator' }
  ): Promise<unknown> {
    return this.callMcpTool<unknown>('memory_forget', {
      target_kind: input.targetKind, target_id: input.targetId, operation_id: input.operationId,
      ...(input.reason ? { reason: input.reason } : {}),
    }, auth);
  }

  async health(auth: MemoryServiceClientAuth = { role: 'sync' }): Promise<MemoryDaemonHealthDto> {
    try {
      const res = await this.requestJson<MemoryDaemonHealthDto>('GET', '/v1/health', auth);
      this.telemetry.recordHealth(res);
      return res;
    } catch (err) {
      this.telemetry.recordSyncError(err);
      throw err;
    }
  }
}

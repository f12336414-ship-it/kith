import {
  MemoryEpochMismatchError, MemoryHttpError, type MemoryActiveConstraintsResponse,
  type MemoryCheckEventsRequest, type MemoryCheckEventsResponse,
  type MemoryClientTelemetrySnapshot, type MemoryDaemonHealthDto, type MemoryEventBatchItem,
  type MemoryIngestMode, type MemoryLineageFields, type MemoryMcpProbeResult,
  type MemoryOutboxArtifactRef, type MemoryRecallResultDto, type MemoryReflectResultDto,
  type MemoryServiceClientAuth, type MemoryServiceClientPort, type MemorySourceResultDto,
  type MemorySyncChangesResponse, type MemorySyncEventsResponse, type MemoryTimelineResultDto,
} from '../../contracts/memory-service-ports.js';
import type { SecretsPort } from '../../contracts/ports.js';
import {
  MemoryHttpTelemetry, memoryRoleKey, normalizeAndValidateBaseUrl, parseMcpBody,
  resolveMemoryMcpEndpoint, resolveMemoryTokenEnvKey,
} from './memory-http-telemetry.js';
import {
  attachParsedLineage, buildChangesPath, buildCorrectArgs, buildForgetArgs,
  buildRecallArgs, buildSourceArgs, buildTimelineArgs, maybeBuildEpochMismatchError,
  parseCheckEventsResponse, sanitizeSyncEventForWire,
} from './memory-lineage-http.js';

export { MemoryEpochMismatchError, MemoryHttpError };

const SHA256_RE = /^[a-f0-9]{64}$/i;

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
    if (auth.role === 'delegated') {
      const token = auth.token?.trim();
      if (!token) throw new MemoryHttpError('Missing delegated memory grant token', 401, 'MISSING_GRANT_TOKEN');
      return token;
    }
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
      extraHeaders?: Record<string, string>;
    }
  ): Promise<T> {
    opts?.signal?.throwIfAborted();
    const token = this.resolveToken(auth, Boolean(opts?.viaGateway));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, opts?.timeoutMs ?? this.timeoutMs));
    timer.unref?.();
    const signal = opts?.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...(opts?.extraHeaders ?? {}) };
    if (opts?.contentType) headers['Content-Type'] = opts.contentType;
    if (opts?.accept) headers.Accept = opts.accept;
    const targetUrl = opts?.fullUrl ? urlOrPath : `${this.baseUrl}${urlOrPath}`;
    let res: Response;
    try {
      res = await this.fetchImpl(targetUrl, { method, headers, body: opts?.body, signal, redirect:'error' });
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
      const mismatch = maybeBuildEpochMismatchError(res.status, parsed);
      if (mismatch) throw mismatch;
      const errObj = parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : undefined;
      const errMsg = typeof parsed.error === 'string'
        ? parsed.error
        : typeof errObj?.message === 'string' ? errObj.message : `HTTP ${res.status}`;
      const errCode = typeof parsed.code === 'string'
        ? parsed.code
        : typeof errObj?.code === 'string' ? errObj.code : undefined;
      throw new MemoryHttpError(errMsg, res.status, errCode);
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

  registerWork(input: { workId: string; alias: string; title?: string }, auth: MemoryServiceClientAuth = { role: 'sync' }) {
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
    req: { sourceId: string; artifacts?: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>>; events: MemoryEventBatchItem[]; ingestMode?: MemoryIngestMode },
    auth: MemoryServiceClientAuth = { role: 'sync' },
    opts?: { expectedGenerationId?: string;signal?:AbortSignal }
  ): Promise<MemorySyncEventsResponse> {
    try {
      const normalizedReq = { ...req, events: req.events.map(sanitizeSyncEventForWire) };
      const payload = normalizedReq.ingestMode ? { ...normalizedReq, ingest_mode: normalizedReq.ingestMode } : normalizedReq;
      const extraHeaders = opts?.expectedGenerationId?.trim()
        ? { 'X-Memory-Expected-Generation': opts.expectedGenerationId.trim() }
        : undefined;
      const res = await this.requestJson<MemorySyncEventsResponse>('POST', '/v1/sync/events', auth, {
        contentType: 'application/json', body: JSON.stringify(payload), extraHeaders, signal:opts?.signal,
      });
      this.telemetry.recordSyncSuccess();
      return attachParsedLineage(res);
    } catch (err) {
      this.telemetry.recordSyncError(err);
      throw err;
    }
  }

  async listChanges(
    afterSeq: number,
    limit = 100,
    auth: MemoryServiceClientAuth = { role: 'sync' },
    lineage?: MemoryLineageFields
  ): Promise<MemorySyncChangesResponse> {
    const res = await this.requestJson<MemorySyncChangesResponse>('GET', buildChangesPath(afterSeq, limit, lineage), auth);
    return attachParsedLineage(res);
  }

  async checkEvents(
    req: MemoryCheckEventsRequest,
    auth: MemoryServiceClientAuth = { role: 'sync' },
  ): Promise<MemoryCheckEventsResponse | null> {
    const body = {
      ...(req.ownerId ? { ownerId: req.ownerId } : {}),
      sourceId: req.sourceId,
      ...(req.sourceEventIds ? { sourceEventIds: req.sourceEventIds } : {}),
      ...(req.items ? { items: req.items } : {}),
    };
    try {
      const res = await this.requestJson<Record<string, unknown>>('POST', '/v1/sync/check-events', auth, {
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
      return parseCheckEventsResponse(res);
    } catch (err) {
      if (err instanceof MemoryHttpError && err.statusCode === 404) return null;
      throw err;
    }
  }

  async listActiveConstraints(auth: MemoryServiceClientAuth = { role: 'sync' }): Promise<MemoryActiveConstraintsResponse> {
    return attachParsedLineage(await this.requestJson<MemoryActiveConstraintsResponse>('GET', '/v1/constraints/active', auth));
  }

  async recall(
    input: Parameters<MemoryServiceClientPort['recall']>[0],
    auth: MemoryServiceClientAuth = { role: 'supervisor' },
    opts?: { signal?: AbortSignal }
  ): Promise<MemoryRecallResultDto> {
    const res = await this.callMcpTool<MemoryRecallResultDto>('memory_recall', buildRecallArgs(input), auth, opts?.signal);
    this.telemetry.recordRecallSemantic(res);
    return res;
  }

  timeline(input: Parameters<MemoryServiceClientPort['timeline']>[0], auth: MemoryServiceClientAuth = { role: 'supervisor' }, opts?: { signal?: AbortSignal }) {
    return this.callMcpTool<MemoryTimelineResultDto>('memory_timeline', buildTimelineArgs(input), auth, opts?.signal);
  }

  source(input: Parameters<MemoryServiceClientPort['source']>[0], auth: MemoryServiceClientAuth = { role: 'supervisor' },opts?:{signal?:AbortSignal}) {
    return this.callMcpTool<MemorySourceResultDto>('memory_source', buildSourceArgs(input), auth,opts?.signal);
  }

  reflect(input: { query: string; workHint?: string; maxChars?: number }, auth: MemoryServiceClientAuth = { role: 'supervisor' }) {
    return this.callMcpTool<MemoryReflectResultDto>('memory_reflect', {
      query: input.query,
      ...(input.workHint ? { work_hint: input.workHint } : {}),
      ...(input.maxChars !== undefined ? { max_chars: input.maxChars } : {}),
    }, auth);
  }

  correct(input: Parameters<MemoryServiceClientPort['correct']>[0], auth: MemoryServiceClientAuth = { role: 'mutator' },opts?:{signal?:AbortSignal}) {
    return this.callMcpTool<unknown>('memory_correct', buildCorrectArgs(input), auth,opts?.signal);
  }

  forget(input: Parameters<MemoryServiceClientPort['forget']>[0], auth: MemoryServiceClientAuth = { role: 'mutator' },opts?:{signal?:AbortSignal}) {
    return this.callMcpTool<unknown>('memory_forget', buildForgetArgs(input), auth,opts?.signal);
  }

  async health(auth: MemoryServiceClientAuth = { role: 'sync' },opts?:{signal?:AbortSignal}): Promise<MemoryDaemonHealthDto> {
    try {
      const res = attachParsedLineage(await this.requestJson<MemoryDaemonHealthDto>('GET', '/v1/health', auth,{signal:opts?.signal}));
      this.telemetry.recordHealth(res);
      return res;
    } catch (err) {
      this.telemetry.recordSyncError(err);
      throw err;
    }
  }
}

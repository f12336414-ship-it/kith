import type {
  MemoryActiveConstraintDto, MemoryChangeEvent, MemoryEventBatchItem, MemoryOutboxArtifactRef, MemoryRecallResultDto, MemoryReflectResultDto,
  MemoryServiceClientAuth, MemoryServiceClientPort, MemorySourceResultDto, MemorySyncEventsResponse, MemoryTimelineResultDto,
} from '../../contracts/memory-service-ports.js';
import type { SecretsPort } from '../../contracts/ports.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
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

function normalizeAndValidateBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`Refusing non-loopback HTTP memory service URL: ${parsed.origin}`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function slugToEnvTokenKey(slug: string): string {
  const clean = slug.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!clean) throw new Error('workSlug is required for work-scoped memory token');
  return `MEMORY_WORK_${clean}_TOKEN`;
}

function parseMcpBody(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as Record<string, unknown>;
  const dataLines = trimmed.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  if (dataLines.length > 0) return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
  throw new SyntaxError('No JSON or SSE data payload in MCP response');
}

export class MemoryHttpClient implements MemoryServiceClientPort {
  private readonly baseUrl: string;
  private readonly mcpGatewayUrl?: string;
  private readonly secrets: Pick<SecretsPort, 'get'>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private rpcSeq = 0;

  constructor(opts: MemoryHttpClientOptions) {
    this.baseUrl = normalizeAndValidateBaseUrl(opts.baseUrl);
    this.mcpGatewayUrl = opts.mcpGatewayUrl?.trim() ? normalizeAndValidateBaseUrl(opts.mcpGatewayUrl) : undefined;
    this.secrets = opts.secrets;
    this.timeoutMs = Math.max(1000, opts.timeoutMs ?? 15_000);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  private resolveToken(auth: MemoryServiceClientAuth, viaGateway = false): string {
    if (auth.token?.trim()) return auth.token.trim();
    const envKey = viaGateway
      ? (auth.role === 'supervisor' ? 'GW_KEY_KITH_MEM_SUPERVISOR'
        : auth.role === 'mutator' ? 'GW_KEY_KITH_MEM_MUTATOR'
          : auth.role === 'work' ? `GW_KEY_KITH_MEM_${slugToEnvTokenKey(auth.workSlug ?? '').replace(/^MEMORY_/, '').replace(/_TOKEN$/, '')}`
            : 'MEMORY_SYNC_TOKEN')
      : (auth.role === 'sync' ? 'MEMORY_SYNC_TOKEN'
        : auth.role === 'supervisor' ? 'MEMORY_SUPERVISOR_TOKEN'
          : auth.role === 'mutator' ? 'MEMORY_MUTATOR_TOKEN'
            : slugToEnvTokenKey(auth.workSlug ?? ''));
    const token = this.secrets.get(envKey)?.trim();
    if (!token) throw new MemoryHttpError(`Missing memory service credential: ${envKey}`, 401, 'MISSING_TOKEN');
    return token;
  }

  private resolveMcpEndpoint(auth: MemoryServiceClientAuth): { url: string; viaGateway: boolean } {
    if (!this.mcpGatewayUrl || auth.role === 'sync') return { url: `${this.baseUrl}/mcp`, viaGateway: false };
    if (auth.role === 'supervisor') return { url: `${this.mcpGatewayUrl}/supervisor`, viaGateway: true };
    if (auth.role === 'mutator') return { url: `${this.mcpGatewayUrl}/mutator`, viaGateway: true };
    const slug = auth.workSlug?.trim();
    if (!slug) throw new Error('workSlug is required for work-scoped memory route');
    return { url: `${this.mcpGatewayUrl}/work/${encodeURIComponent(slug)}`, viaGateway: true };
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT',
    urlOrPath: string,
    auth: MemoryServiceClientAuth,
    opts?: { body?: BodyInit; contentType?: string; accept?: string; signal?: AbortSignal; fullUrl?: boolean; viaGateway?: boolean; parseSse?: boolean }
  ): Promise<T> {
    const token = this.resolveToken(auth, Boolean(opts?.viaGateway));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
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

  private async callMcpTool<T>(name: string, args: Record<string, unknown>, auth: MemoryServiceClientAuth, signal?: AbortSignal): Promise<T> {
    const id = ++this.rpcSeq;
    const { url, viaGateway } = this.resolveMcpEndpoint(auth);
    const rpc = await this.requestJson<{
      error?: { code?: number; message?: string };
      result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
    }>('POST', url, auth, {
      fullUrl: true, viaGateway, parseSse: true,
      contentType: 'application/json',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      signal,
    });
    if (rpc.error) throw new MemoryHttpError(rpc.error.message ?? `MCP tool error: ${name}`, 400, 'MCP_ERROR');
    if (rpc.result?.isError === true) {
      const errText = rpc.result.content
        ?.map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim()
        .slice(0, 500);
      throw new MemoryHttpError(errText || `MCP tool error: ${name}`, 400, 'MCP_TOOL_ERROR');
    }
    const text = rpc.result?.content?.[0]?.text;
    if (typeof text !== 'string') throw new MemoryHttpError(`MCP tool returned empty content: ${name}`, 502, 'MCP_EMPTY');
    return JSON.parse(text) as T;
  }

  async uploadBlob(sha256: string, data: Uint8Array, auth: MemoryServiceClientAuth = { role: 'sync' }) {
    const clean = sha256.toLowerCase();
    if (!SHA256_RE.test(clean)) throw new MemoryHttpError(`Invalid SHA-256 digest: ${sha256}`, 400, 'INVALID_DIGEST');
    const body = data instanceof Buffer ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return this.requestJson<{ digest: string; bytes: number }>('PUT', `/v1/blobs/${encodeURIComponent(clean)}`, auth, {
      body, contentType: 'application/octet-stream',
    });
  }

  syncEvents(
    req: { sourceId: string; artifacts?: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>>; events: MemoryEventBatchItem[] },
    auth: MemoryServiceClientAuth = { role: 'sync' }
  ): Promise<MemorySyncEventsResponse> {
    return this.requestJson<MemorySyncEventsResponse>('POST', '/v1/sync/events', auth, {
      contentType: 'application/json', body: JSON.stringify(req),
    });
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

  recall(
    input: { query: string; workHint?: string; asOf?: string; knownAt?: string; limit?: number; maxChars?: number; includePlaybookHistory?: boolean },
    auth: MemoryServiceClientAuth = { role: 'supervisor' },
    opts?: { signal?: AbortSignal }
  ): Promise<MemoryRecallResultDto> {
    return this.callMcpTool<MemoryRecallResultDto>('memory_recall', {
      query: input.query,
      ...(input.workHint ? { work_hint: input.workHint } : {}),
      ...(input.asOf ? { as_of: input.asOf } : {}),
      ...(input.knownAt ? { known_at: input.knownAt } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.maxChars !== undefined ? { max_chars: input.maxChars } : {}),
      ...(input.includePlaybookHistory ? { include_playbook_history: true } : {}),
    }, auth, opts?.signal);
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

  health(auth: MemoryServiceClientAuth = { role: 'sync' }) {
    return this.requestJson<{
      ok: boolean; committedSeq: number; indexedThrough?: number; extractedThrough?: number; indexLagSeq?: number; engineStatus?: string;
    }>('GET', '/v1/health', auth);
  }
}

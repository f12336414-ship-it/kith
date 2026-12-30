import type {
  MemoryContextAttachRequest,
  MemoryContextForkRequest,
  MemoryContextGrantResponse,
  MemoryContextOpenRequest,
  MemoryDelegationPort,
  MemoryGrantRevokeResponse,
} from '../../contracts/memory-delegation-types.js';
import { MemoryHttpError } from '../../contracts/memory-lineage-types.js';
import type { SecretsPort } from '../../contracts/ports.js';
import { normalizeAndValidateBaseUrl } from './memory-http-telemetry.js';

const GRANT_TOKEN_RE = /\bkms_g_[A-Za-z0-9._~+/=-]+\b/g;
const BEARER_RE = /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi;

function sanitizeErrorText(raw: string): string {
  return raw
    .replace(GRANT_TOKEN_RE, '[REDACTED_MEMORY_GRANT]')
    .replace(BEARER_RE, '$1[REDACTED_BEARER]')
    .slice(0, 300);
}

function isValidGrantResponse(raw: Record<string, unknown>): raw is Record<string, unknown> & MemoryContextGrantResponse {
  const ctx = raw.context as Record<string, unknown> | undefined;
  const inv = raw.invocation as Record<string, unknown> | undefined;
  const grant = raw.grant as Record<string, unknown> | undefined;
  return Boolean(
    ctx && typeof ctx.contextId === 'string' && ctx.contextId.trim() &&
    inv && typeof inv.invocationId === 'string' && inv.invocationId.trim() &&
    grant && typeof grant.grantId === 'string' && grant.grantId.trim() &&
    typeof grant.token === 'string' && grant.token.trim()
  );
}

export interface MemoryDelegationClientOptions {
  baseUrl: string;
  secrets: Pick<SecretsPort, 'get'>;
  tokenSecretKey?: string;
  token?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class MemoryDelegationClient implements MemoryDelegationPort {
  private readonly baseUrl: string;
  private readonly secrets: Pick<SecretsPort, 'get'>;
  private readonly tokenSecretKey: string;
  private readonly explicitToken?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: MemoryDelegationClientOptions) {
    this.baseUrl = normalizeAndValidateBaseUrl(opts.baseUrl);
    this.secrets = opts.secrets;
    this.tokenSecretKey = opts.tokenSecretKey?.trim() || 'MEMORY_SYNC_TOKEN';
    this.explicitToken = opts.token?.trim() || undefined;
    this.timeoutMs = Math.max(500, opts.timeoutMs ?? 10_000);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  private resolveSyncToken(): string {
    const token = this.explicitToken || this.secrets.get(this.tokenSecretKey)?.trim();
    if (!token) {
      throw new MemoryHttpError(`Missing memory service credential: ${this.tokenSecretKey}`, 401, 'MISSING_TOKEN');
    }
    return token;
  }

  private async postJson<T extends Record<string, unknown>>(
    endpointPath: string,
    body: object,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    const token = this.resolveSyncToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, opts?.timeoutMs ?? this.timeoutMs));
    timer.unref?.();
    const signal = opts?.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${endpointPath}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw new MemoryHttpError(
        `Memory delegation request failed: ${sanitizeErrorText(err instanceof Error ? err.message : String(err))}`,
        0,
        'NETWORK_ERROR',
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        if (!res.ok) throw new MemoryHttpError(sanitizeErrorText(text), res.status);
        throw new MemoryHttpError('Invalid JSON response from memory delegation service', 502, 'BAD_JSON');
      }
    }

    if (!res.ok) {
      const msg = typeof parsed.error === 'string' ? sanitizeErrorText(parsed.error) : `HTTP ${res.status}`;
      throw new MemoryHttpError(msg, res.status, typeof parsed.code === 'string' ? parsed.code : undefined);
    }
    return parsed as T;
  }

  async openContext(req: MemoryContextOpenRequest, opts?: { signal?: AbortSignal }): Promise<MemoryContextGrantResponse> {
    const res = await this.postJson<Record<string, unknown>>('/v1/contexts/open', req, opts);
    if (!isValidGrantResponse(res)) {
      throw new MemoryHttpError('Invalid context open grant response from memory service', 502, 'BAD_GRANT_RESPONSE');
    }
    return res;
  }

  async attachContext(req: MemoryContextAttachRequest, opts?: { signal?: AbortSignal }): Promise<MemoryContextGrantResponse> {
    const res = await this.postJson<Record<string, unknown>>('/v1/contexts/attach', req, opts);
    if (!isValidGrantResponse(res)) {
      throw new MemoryHttpError('Invalid context attach grant response from memory service', 502, 'BAD_GRANT_RESPONSE');
    }
    return res;
  }

  async forkContext(req: MemoryContextForkRequest, opts?: { signal?: AbortSignal }): Promise<MemoryContextGrantResponse> {
    const res = await this.postJson<Record<string, unknown>>('/v1/contexts/fork', req, opts);
    if (!isValidGrantResponse(res)) {
      throw new MemoryHttpError('Invalid context fork grant response from memory service', 502, 'BAD_GRANT_RESPONSE');
    }
    return res;
  }

  async revokeGrant(grantId: string, opts?: { signal?: AbortSignal }): Promise<MemoryGrantRevokeResponse> {
    const clean = grantId.trim();
    if (!clean) throw new MemoryHttpError('grantId is required', 400, 'INVALID_GRANT_ID');
    const res = await this.postJson<Record<string, unknown>>('/v1/grants/revoke', { grantId: clean }, opts);
    return {
      ok: true,
      grantId: typeof res.grantId === 'string' && res.grantId ? res.grantId : clean,
      revokedAt: typeof res.revokedAt === 'string' && res.revokedAt ? res.revokedAt : new Date().toISOString(),
    };
  }
}

import type {
  MemoryClientTelemetrySnapshot,
  MemoryDaemonHealthDto,
  MemoryRecallResultDto,
  MemoryRoleTelemetry,
  MemoryServiceClientAuth,
} from '../../contracts/memory-service-ports.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DEGRADED_SIDECAR_STATUSES = new Set(['timeout', 'error', 'quarantined', 'offline', 'degraded']);
const GRANT_TOKEN_RE = /\bkms_g_[A-Za-z0-9._~+/=-]+\b/g;
const BEARER_TOKEN_RE = /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi;

export function normalizeAndValidateBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`Refusing non-loopback HTTP memory service URL: ${parsed.origin}`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function slugToEnvTokenKey(slug: string): string {
  const clean = slug.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!clean) throw new Error('workSlug is required for work-scoped memory token');
  return `MEMORY_WORK_${clean}_TOKEN`;
}

export function parseMcpBody(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as Record<string, unknown>;
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  if (dataLines.length > 0) return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
  throw new SyntaxError('No JSON or SSE data payload in MCP response');
}

export function memoryRoleKey(auth: MemoryServiceClientAuth): string {
  if (auth.role === 'work') return `work:${auth.workSlug?.trim() || 'unknown'}`;
  return auth.role;
}

export function resolveMemoryTokenEnvKey(auth: MemoryServiceClientAuth, viaGateway: boolean): string {
  if (auth.role === 'delegated') {
    throw new Error('Delegated memory auth requires an explicit grant token');
  }
  if (viaGateway) {
    if (auth.role === 'supervisor') return 'GW_KEY_KITH_MEM_SUPERVISOR';
    if (auth.role === 'mutator') return 'GW_KEY_KITH_MEM_MUTATOR';
    if (auth.role === 'work') {
      return `GW_KEY_KITH_MEM_${slugToEnvTokenKey(auth.workSlug ?? '').replace(/^MEMORY_/, '').replace(/_TOKEN$/, '')}`;
    }
    return 'MEMORY_SYNC_TOKEN';
  }
  if (auth.role === 'sync') return 'MEMORY_SYNC_TOKEN';
  if (auth.role === 'supervisor') return 'MEMORY_SUPERVISOR_TOKEN';
  if (auth.role === 'mutator') return 'MEMORY_MUTATOR_TOKEN';
  return slugToEnvTokenKey(auth.workSlug ?? '');
}

export function resolveMemoryMcpEndpoint(
  baseUrl: string,
  mcpGatewayUrl: string | undefined,
  auth: MemoryServiceClientAuth,
): { url: string; viaGateway: boolean } {
  if (!mcpGatewayUrl || auth.role === 'sync') return { url: `${baseUrl}/mcp`, viaGateway: false };
  if (auth.role === 'delegated') {
    return { url: `${new URL(mcpGatewayUrl).origin}/mcp/memory/delegated`, viaGateway: true };
  }
  if (auth.role === 'supervisor') return { url: `${mcpGatewayUrl}/supervisor`, viaGateway: true };
  if (auth.role === 'mutator') return { url: `${mcpGatewayUrl}/mutator`, viaGateway: true };
  const slug = auth.workSlug?.trim();
  if (!slug) throw new Error('workSlug is required for work-scoped memory route');
  return { url: `${mcpGatewayUrl}/work/${encodeURIComponent(slug)}`, viaGateway: true };
}

function errMsg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err))
    .replace(GRANT_TOKEN_RE, '[REDACTED_MEMORY_GRANT]')
    .replace(BEARER_TOKEN_RE, '$1[REDACTED_BEARER]')
    .slice(0, 300);
}

export class MemoryHttpTelemetry {
  private syncState: { ok: boolean; lastSuccessAt?: string; lastErrorAt?: string; lastError?: string } = {
    ok: false,
  };
  private readonly mcpRoles = new Map<string, MemoryRoleTelemetry>();
  private semanticState: {
    ok: boolean;
    status: string;
    engineStatus?: string;
    lastSuccessAt?: string;
    lastErrorAt?: string;
    lastError?: string;
    lastLatencyMs?: number;
  } = { ok: false, status: 'unknown' };

  recordSyncSuccess(): void {
    this.syncState = { ok: true, lastSuccessAt: new Date().toISOString() };
  }

  recordSyncError(err: unknown): void {
    this.syncState = {
      ...this.syncState,
      ok: false,
      lastErrorAt: new Date().toISOString(),
      lastError: errMsg(err),
    };
  }

  recordHealth(health: MemoryDaemonHealthDto): void {
    const now = new Date().toISOString();
    if (health.ok) {
      this.syncState = { ok: true, lastSuccessAt: now };
    } else {
      this.syncState = { ...this.syncState, ok: false, lastErrorAt: now, lastError: 'daemon reported ok=false' };
    }
    const sc = health.sidecar;
    if (sc) {
      const status = sc.status ?? (sc.configured === false ? 'disabled' : health.engineStatus ?? 'unknown');
      const healthy = sc.configured !== false && !DEGRADED_SIDECAR_STATUSES.has(status) && status !== 'disabled';
      this.semanticState = {
        ok: healthy,
        status,
        engineStatus: health.engineStatus,
        lastSuccessAt: sc.lastSuccessAt ?? (healthy ? now : this.semanticState.lastSuccessAt),
        lastErrorAt: sc.lastErrorAt ?? (!healthy ? now : this.semanticState.lastErrorAt),
        lastError: sc.lastError ?? (healthy ? undefined : this.semanticState.lastError),
        lastLatencyMs: sc.lastLatencyMs ?? this.semanticState.lastLatencyMs,
      };
    } else if (health.engineStatus) {
      const healthy = !DEGRADED_SIDECAR_STATUSES.has(health.engineStatus);
      this.semanticState = {
        ...this.semanticState,
        ok: healthy,
        status: health.engineStatus,
        engineStatus: health.engineStatus,
      };
    }
  }

  recordMcpSuccess(auth: MemoryServiceClientAuth, toolCount?: number): void {
    const key = memoryRoleKey(auth);
    const prev = this.mcpRoles.get(key);
    this.mcpRoles.set(key, {
      ok: true,
      toolCount: toolCount ?? prev?.toolCount,
      lastSuccessAt: new Date().toISOString(),
    });
  }

  recordMcpError(auth: MemoryServiceClientAuth, err: unknown): void {
    const key = memoryRoleKey(auth);
    const prev = this.mcpRoles.get(key);
    this.mcpRoles.set(key, {
      ...prev,
      ok: false,
      lastErrorAt: new Date().toISOString(),
      lastError: errMsg(err),
    });
  }

  recordRecallSemantic(res: MemoryRecallResultDto): void {
    const now = new Date().toISOString();
    const status = res.sidecarStatus ?? (res.degraded ? 'degraded' : res.engineStatus || 'ok');
    const healthy = !res.degraded && !DEGRADED_SIDECAR_STATUSES.has(status) && status !== 'disabled';
    this.semanticState = {
      ok: healthy,
      status,
      engineStatus: res.engineStatus,
      lastSuccessAt: healthy ? now : this.semanticState.lastSuccessAt,
      lastErrorAt: healthy ? this.semanticState.lastErrorAt : now,
      lastError: healthy ? undefined : `sidecar=${status}`,
      lastLatencyMs: res.sidecarLatencyMs ?? this.semanticState.lastLatencyMs,
    };
  }

  getSnapshot(): MemoryClientTelemetrySnapshot {
    const mcpRead: Record<string, MemoryRoleTelemetry> = {};
    for (const [key, val] of this.mcpRoles.entries()) {
      mcpRead[key] = { ...val };
    }
    return {
      sync: { ...this.syncState },
      mcpRead,
      semantic: { ...this.semanticState },
    };
  }
}

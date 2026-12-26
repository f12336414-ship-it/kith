import type {
  MemoryDaemonHealthDto,
  MemoryHealthSubsystems,
  MemoryMcpProbeResult,
  MemoryRoleTelemetry,
  MemoryServiceClientPort,
  MemorySyncStats,
} from '../../contracts/memory-service-ports.js';
import type { WebRouteModule } from './web-http.js';

export interface MemoryServiceRoutesDeps {
  isEnabled: () => boolean;
  getClient: () => MemoryServiceClientPort | undefined;
  syncNow: () => Promise<unknown>;
  getOutboxStats?: () => MemorySyncStats;
  getPermissionAudit?: () => unknown;
  syncWorkstreams?: () => Promise<unknown>;
}

const PREFIX = '/api/memory/v2/';
const DEGRADED_ENGINE_STATES = new Set(['timeout', 'error', 'quarantined', 'offline', 'degraded']);

function parseOptionalInt(raw: string | null): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) ? n : undefined;
}

function parseBool(raw: string | null): boolean | undefined {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return undefined;
}

function parseTargetKind(raw: unknown): 'event' | 'memory' | 'artifact' | null {
  return raw === 'event' || raw === 'memory' || raw === 'artifact' ? raw : null;
}

function errorPayload(err: unknown): { status: number; message: string } {
  const status = typeof (err as { statusCode?: unknown })?.statusCode === 'number'
    ? (err as { statusCode: number }).statusCode
    : 502;
  const safeStatus = status >= 400 && status < 600 ? status : 502;
  return { status: safeStatus, message: err instanceof Error ? err.message : String(err) };
}

function buildHealthPayload(
  client: MemoryServiceClientPort,
  healthSettled: PromiseSettledResult<MemoryDaemonHealthDto>,
  probeSettled: PromiseSettledResult<MemoryMcpProbeResult> | null,
  outbox: MemorySyncStats | undefined,
) {
  const telemetry = client.getTelemetry?.();
  const daemon = healthSettled.status === 'fulfilled' ? healthSettled.value : null;
  const healthErr = healthSettled.status === 'rejected'
    ? (healthSettled.reason instanceof Error ? healthSettled.reason.message : String(healthSettled.reason))
    : undefined;
  const syncOk = Boolean(daemon?.ok);
  const sync = {
    ok: syncOk,
    status: syncOk ? 'ok' : (healthSettled.status === 'rejected' ? 'offline' : 'error'),
    committedSeq: daemon?.committedSeq ?? 0,
    pending: outbox?.pending ?? 0,
    failed: outbox?.failed ?? 0,
    conflict: outbox?.conflict ?? 0,
    lastSuccessAt: telemetry?.sync.lastSuccessAt,
    lastError: healthErr ?? telemetry?.sync.lastError,
  };

  const roles: Record<string, MemoryRoleTelemetry> = {};
  if (telemetry?.mcpRead) {
    for (const [k, v] of Object.entries(telemetry.mcpRead)) {
      if (k === 'supervisor' || k.startsWith('work:')) roles[k] = { ...v };
    }
  }
  const hasProbe = probeSettled !== null;
  const probe = probeSettled?.status === 'fulfilled' ? probeSettled.value : null;
  const probeErr = probeSettled?.status === 'rejected'
    ? (probeSettled.reason instanceof Error ? probeSettled.reason.message : String(probeSettled.reason))
    : probe?.error;
  const mcpOk = hasProbe ? Boolean(probe?.ok) : syncOk;
  if (hasProbe) {
    roles.supervisor = {
      ...roles.supervisor,
      ok: mcpOk,
      toolCount: probe?.toolCount ?? roles.supervisor?.toolCount,
      lastSuccessAt: probe?.ok ? probe.checkedAt : roles.supervisor?.lastSuccessAt,
      lastErrorAt: !mcpOk ? (probe?.checkedAt ?? new Date().toISOString()) : roles.supervisor?.lastErrorAt,
      lastError: mcpOk ? undefined : probeErr,
    };
  }
  const mcpRead = {
    ok: mcpOk,
    viaGateway: probe?.viaGateway ?? false,
    degraded: !mcpOk || Object.values(roles).some((r) => !r.ok),
    roles,
  };

  const daemonSidecar = daemon?.sidecar;
  const telSemantic = telemetry?.semantic;
  const configured = daemonSidecar?.configured ?? (daemonSidecar ? true : Boolean(telSemantic && telSemantic.status !== 'unknown'));
  const semanticStatus = daemonSidecar?.status
    ?? (telSemantic && telSemantic.status !== 'unknown' ? telSemantic.status : daemon?.engineStatus ?? (syncOk ? 'ok' : 'offline'));
  const engineStatus = daemon?.engineStatus ?? telSemantic?.engineStatus;
  const semanticError = daemonSidecar?.lastError ?? (telSemantic?.ok === false ? telSemantic.lastError : undefined);
  const semanticOk = syncOk
    && (configured ? !DEGRADED_ENGINE_STATES.has(semanticStatus) && semanticStatus !== 'disabled' : true)
    && (!engineStatus || !DEGRADED_ENGINE_STATES.has(engineStatus))
    && !(telSemantic?.ok === false && DEGRADED_ENGINE_STATES.has(telSemantic.status));

  const semantic = {
    ok: semanticOk,
    configured,
    status: semanticStatus,
    engineStatus,
    indexLagSeq: daemon?.indexLagSeq ?? 0,
    lastSuccessAt: daemonSidecar?.lastSuccessAt ?? telSemantic?.lastSuccessAt,
    lastError: semanticOk ? undefined : (semanticError ?? (semanticStatus !== 'ok' ? `status=${semanticStatus}` : undefined)),
    lastLatencyMs: daemonSidecar?.lastLatencyMs ?? telSemantic?.lastLatencyMs,
  };

  const ok = sync.ok && mcpRead.ok;
  const degraded = !ok || !semantic.ok || (daemon?.indexLagSeq ?? 0) > 0;
  const subsystems: MemoryHealthSubsystems = { sync, mcpRead, semantic };
  return { enabled: true, ok, degraded, daemon, outbox, subsystems };
}

export function createMemoryServiceRoutes(deps: MemoryServiceRoutesDeps): WebRouteModule {
  return {
    name: 'memory-service-v2',
    async handle({ method, url, readJson, sendJson }) {
      const p = url.pathname;
      if (!p.startsWith(PREFIX)) return false;

      if (method === 'GET' && p === `${PREFIX}permission-audit`) {
        if (!deps.getPermissionAudit) {
          sendJson(503, { error: 'Permission audit is not configured.' });
          return true;
        }
        sendJson(200, deps.getPermissionAudit());
        return true;
      }

      const client = deps.isEnabled() ? deps.getClient() : undefined;
      if (!client) {
        sendJson(503, { enabled: false, error: 'Independent memory service is disabled.' });
        return true;
      }

      try {
        if (method === 'GET' && p === `${PREFIX}health`) {
          const healthPromise = client.health({ role: 'supervisor' });
          const probePromise = client.probeMcp
            ? client.probeMcp({ role: 'supervisor' }, { timeoutMs: 1500 })
            : null;
          const [healthSettled, probeSettled] = await Promise.all([
            Promise.allSettled([healthPromise]).then((r) => r[0]),
            probePromise ? Promise.allSettled([probePromise]).then((r) => r[0]) : Promise.resolve(null),
          ]);
          sendJson(200, buildHealthPayload(client, healthSettled, probeSettled, deps.getOutboxStats?.()));
          return true;
        }

        if (method === 'POST' && p === `${PREFIX}sync-workstreams`) {
          if (!deps.syncWorkstreams) {
            sendJson(503, { error: 'Workstream gateway sync is not configured.' });
            return true;
          }
          const result = await deps.syncWorkstreams();
          sendJson(200, result);
          return true;
        }

        if (method === 'GET' && p === `${PREFIX}timeline`) {
          const order = url.searchParams.get('order');
          const res = await client.timeline(
            {
              workHint: url.searchParams.get('workHint') ?? undefined,
              conversationId: url.searchParams.get('conversationId') ?? undefined,
              fromIso: url.searchParams.get('fromIso') ?? undefined,
              toIso: url.searchParams.get('toIso') ?? undefined,
              order: order === 'asc' || order === 'desc' ? order : undefined,
              limit: parseOptionalInt(url.searchParams.get('limit')),
              cursor: url.searchParams.get('cursor') ?? undefined,
              includePlaybookHistory: parseBool(url.searchParams.get('includePlaybookHistory')),
            },
            { role: 'supervisor' },
          );
          sendJson(200, res);
          return true;
        }

        if ((method === 'GET' || method === 'POST') && p === `${PREFIX}recall`) {
          const body = method === 'POST' ? await readJson() : {};
          const query = method === 'POST' ? String(body.query ?? '').trim() : (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim();
          if (!query) {
            sendJson(400, { error: 'query is required.' });
            return true;
          }
          const res = await client.recall(
            {
              query,
              workHint: method === 'POST' ? (typeof body.workHint === 'string' ? body.workHint : undefined) : (url.searchParams.get('workHint') ?? undefined),
              asOf: method === 'POST' ? (typeof body.asOf === 'string' ? body.asOf : undefined) : (url.searchParams.get('asOf') ?? undefined),
              knownAt: method === 'POST' ? (typeof body.knownAt === 'string' ? body.knownAt : undefined) : (url.searchParams.get('knownAt') ?? undefined),
              limit: method === 'POST' ? (typeof body.limit === 'number' ? body.limit : undefined) : parseOptionalInt(url.searchParams.get('limit')),
              maxChars: method === 'POST' ? (typeof body.maxChars === 'number' ? body.maxChars : undefined) : parseOptionalInt(url.searchParams.get('maxChars')),
              includePlaybookHistory: method === 'POST' ? (typeof body.includePlaybookHistory === 'boolean' ? body.includePlaybookHistory : undefined) : parseBool(url.searchParams.get('includePlaybookHistory')),
            },
            { role: 'supervisor' },
          );
          sendJson(200, res);
          return true;
        }

        if (method === 'GET' && p === `${PREFIX}source`) {
          const targetKind = parseTargetKind(url.searchParams.get('targetKind'));
          const targetId = (url.searchParams.get('targetId') ?? '').trim();
          if (!targetKind || !targetId) {
            sendJson(400, { error: 'Valid targetKind and targetId are required.' });
            return true;
          }
          const res = await client.source(
            {
              targetKind,
              targetId,
              offset: parseOptionalInt(url.searchParams.get('offset')),
              maxChars: parseOptionalInt(url.searchParams.get('maxChars')),
            },
            { role: 'supervisor' },
          );
          sendJson(200, res);
          return true;
        }

        if (method === 'POST' && p === `${PREFIX}correct`) {
          const body = await readJson();
          const memoryId = String(body.memoryId ?? '').trim();
          const expectedRevision = body.expectedRevision;
          const value = String(body.value ?? '').trim();
          if (!memoryId || typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 1 || !value) {
            sendJson(400, { error: 'memoryId, positive integer expectedRevision, and value are required.' });
            return true;
          }
          const basis = body.basis === 'verified_receipt' || body.basis === 'model_inferred' ? body.basis : 'user_explicit';
          const sourceEventIds = Array.isArray(body.sourceEventIds) ? body.sourceEventIds.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())) : [];
          const res = await client.correct(
            {
              memoryId,
              expectedRevision,
              value,
              basis,
              effectiveFrom: typeof body.effectiveFrom === 'string' && body.effectiveFrom.trim() ? body.effectiveFrom : new Date().toISOString(),
              retroactive: body.retroactive === true,
              sourceEventIds,
            },
            { role: 'mutator' },
          );
          sendJson(200, res);
          return true;
        }

        if (method === 'POST' && p === `${PREFIX}forget`) {
          const body = await readJson();
          const targetKind = parseTargetKind(body.targetKind);
          const targetId = String(body.targetId ?? '').trim();
          const operationId = String(body.operationId ?? '').trim();
          if (!targetKind || !targetId || !operationId) {
            sendJson(400, { error: 'Valid targetKind, targetId, and operationId are required.' });
            return true;
          }
          const res = await client.forget(
            {
              targetKind,
              targetId,
              operationId,
              reason: typeof body.reason === 'string' ? body.reason : undefined,
            },
            { role: 'mutator' },
          );
          sendJson(200, res);
          return true;
        }

        if (method === 'POST' && p === `${PREFIX}sync-now`) {
          const result = await deps.syncNow();
          sendJson(200, { ok: true, result, outbox: deps.getOutboxStats?.() });
          return true;
        }

        return false;
      } catch (err) {
        const { status, message } = errorPayload(err);
        sendJson(status, { ok: false, error: message });
        return true;
      }
    },
  };
}

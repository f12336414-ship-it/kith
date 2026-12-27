import type {
  MemoryReconcileActionResult, MemoryReconciliationPauseReason, MemoryReconciliationReport,
  MemoryReconciliationResolution, MemoryServiceClientPort, MemorySyncLineageState, MemorySyncStats,
} from '../../contracts/memory-service-ports.js';
import type { WebRouteModule } from './web-http.js';
import { buildHealthPayload } from './web-memory-health.js';

export interface MemoryServiceRoutesDeps {
  isEnabled: () => boolean;
  getClient: () => MemoryServiceClientPort | undefined;
  syncNow: () => Promise<unknown>;
  getOutboxStats?: () => MemorySyncStats;
  getSyncStatus?: () => {
    enabled: boolean;
    outboundPaused: boolean;
    pauseReason: MemoryReconciliationPauseReason | null;
    lineage: MemorySyncLineageState;
    outbox: MemorySyncStats;
    reconciliation: MemoryReconciliationReport;
  };
  reconcile?: (action: MemoryReconciliationResolution) => Promise<MemoryReconcileActionResult>;
  getPermissionAudit?: () => unknown;
  syncWorkstreams?: () => Promise<unknown>;
}

const PREFIX = '/api/memory/v2/';
const RECONCILE_PATH = '/api/memory/reconcile';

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

export function createMemoryServiceRoutes(deps: MemoryServiceRoutesDeps): WebRouteModule {
  return {
    name: 'memory-service-v2',
    async handle({ method, url, readJson, sendJson }) {
      const p = url.pathname;
      const isReconcile = p === RECONCILE_PATH;
      if (!p.startsWith(PREFIX) && !isReconcile) return false;

      if (method === 'GET' && p === `${PREFIX}permission-audit`) {
        if (!deps.getPermissionAudit) {
          sendJson(503, { error: 'Permission audit is not configured.' });
          return true;
        }
        sendJson(200, deps.getPermissionAudit());
        return true;
      }

      if (isReconcile) {
        if (!deps.isEnabled()) {
          sendJson(503, { enabled: false, error: 'Independent memory service is disabled.' });
          return true;
        }
        try {
          if (method === 'GET') {
            if (!deps.getSyncStatus) {
              sendJson(503, { error: 'Memory reconciliation is not configured.' });
              return true;
            }
            const status = deps.getSyncStatus();
            sendJson(200, {
              ok: true,
              ...status.reconciliation,
              lineage: status.lineage,
              outbox: status.outbox,
              reconciliation: status.reconciliation,
            });
            return true;
          }
          if (method === 'POST') {
            if (!deps.reconcile) {
              sendJson(503, { error: 'Memory reconciliation is not configured.' });
              return true;
            }
            const body = await readJson();
            const action = body.action;
            if (action !== 'catchup' && action !== 'accept_rollback') {
              sendJson(400, { ok: false, error: "action must be 'catchup' or 'accept_rollback'." });
              return true;
            }
            const result = await deps.reconcile(action);
            sendJson(200, result);
            return true;
          }
          return false;
        } catch (err) {
          const { status, message } = errorPayload(err);
          sendJson(status, { ok: false, error: message });
          return true;
        }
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
          sendJson(200, buildHealthPayload(
            client, healthSettled, probeSettled, deps.getOutboxStats?.(), deps.getSyncStatus?.().reconciliation,
          ));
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

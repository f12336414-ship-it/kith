import type http from 'node:http';
import { exportArchive, verifyArchive } from './archive.js';
import type { IdentityInput, IdentityKind, IdentityStatus } from './identities.js';
import type { CognitionMode } from './cognition-types.js';
import type { MemoryJobWorker } from './job-worker.js';
import type { SidecarEngineAdapter, SidecarTelemetryTracker } from './sidecar.js';
import type { MemoryCoreStore } from './store.js';
import { type AuthContext, MemoryError, type Sensitivity } from './types.js';

export interface CognitionHealthStatus {
  configured: boolean;
  mode: CognitionMode;
  model?: string;
  trustZone?: 'local' | 'cloud';
  allowedSensitivities?: Sensitivity[];
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

export async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 8 * 1024 * 1024
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new MemoryError('PAYLOAD_TOO_LARGE', 'Request body too large', 413);
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MemoryError('INVALID_JSON', 'Malformed JSON request body', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryError('INVALID_JSON', 'Request body must be a JSON object', 400);
  }
  return parsed as Record<string, unknown>;
}

export function reqBodyString(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new MemoryError('INVALID_PARAM', `Parameter "${key}" must be a non-empty string`, 400);
  }
  return val;
}

export interface AuxiliaryRouteDeps {
  store: MemoryCoreStore;
  sidecar?: SidecarEngineAdapter;
  sidecarTelemetry: SidecarTelemetryTracker;
  worker?: MemoryJobWorker;
  cognitionStatus?: CognitionHealthStatus;
  onConsolidate?: (ownerId: string) => unknown | Promise<unknown>;
  onListDigests?: (ownerId: string, category?: string) => unknown | Promise<unknown>;
}

export async function handleAuxiliaryRoute(
  method: string,
  url: URL,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  auth: AuthContext,
  deps: AuxiliaryRouteDeps
): Promise<boolean> {
  const { store, sidecar, sidecarTelemetry, worker, onConsolidate, onListDigests } = deps;
  const p = url.pathname;

  if (method === 'GET' && p === '/v1/health') {
    const state = store.getEngineState(auth.ownerId);
    const committedSeq = store.currentSeq(auth.ownerId);
    const telemetry = sidecarTelemetry.snapshot();
    sendJson(res, 200, {
      ok: true,
      ...store.getDatasetInfo(),
      committedSeq,
      ...state,
      indexLagSeq: Math.max(0, committedSeq - state.indexedThrough),
      sidecar: {
        configured: Boolean(sidecar),
        ...telemetry,
      },
      ...(deps.cognitionStatus ? { cognition: deps.cognitionStatus } : {}),
    });
    return true;
  }

  if (method === 'GET' && p === '/v1/identities') {
    if (
      auth.restrictedNoPrivate ||
      (auth.role !== 'supervisor-reader' && auth.role !== 'work-scoped-reader' && auth.role !== 'mutator' && auth.role !== 'admin')
    ) {
      throw new MemoryError('FORBIDDEN', 'Reader role required', 403);
    }
    const kind = url.searchParams.get('kind')?.trim() as IdentityKind | undefined;
    const status = url.searchParams.get('status')?.trim() as IdentityStatus | undefined;
    const queryText = (url.searchParams.get('query') ?? url.searchParams.get('q'))?.trim() || undefined;
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw !== null && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : undefined;
    const identities = store.listIdentities(auth.ownerId, { kind: kind || undefined, status: status || undefined, query: queryText, limit });
    sendJson(res, 200, { ok: true, identities });
    return true;
  }

  if (method === 'POST' && p === '/v1/identities') {
    if (auth.role !== 'sync-writer' && auth.role !== 'admin') {
      throw new MemoryError('FORBIDDEN', 'sync-writer or admin required', 403);
    }
    const body = await readJsonBody(req);
    const identity = store.upsertIdentity(auth.ownerId, body as unknown as IdentityInput);
    sendJson(res, 200, { ok: true, identity });
    return true;
  }

  if (method === 'POST' && p === '/v1/identities/merge') {
    if (auth.role !== 'sync-writer' && auth.role !== 'admin') {
      throw new MemoryError('FORBIDDEN', 'sync-writer or admin required', 403);
    }
    const body = await readJsonBody(req);
    const sourceId = reqBodyString(body, 'sourceId').trim();
    const targetId = reqBodyString(body, 'targetId').trim();
    const merged = store.mergeIdentity(auth.ownerId, sourceId, targetId);
    sendJson(res, 200, { ok: true, ...merged });
    return true;
  }

  if (method === 'POST' && p === '/v1/works') {
    if (auth.role !== 'sync-writer' && auth.role !== 'admin') {
      throw new MemoryError('FORBIDDEN', 'sync-writer or admin required', 403);
    }
    const body = await readJsonBody(req);
    const workId = reqBodyString(body, 'workId').trim();
    const alias = reqBodyString(body, 'alias').trim();
    let title: string | undefined;
    if (body.title !== undefined && body.title !== null) {
      if (typeof body.title !== 'string') {
        throw new MemoryError('INVALID_PARAM', 'Parameter "title" must be a string', 400);
      }
      title = body.title.trim() || undefined;
    }
    store.registerWork(auth.ownerId, workId, alias, title);
    sendJson(res, 200, { ok: true, workId, alias });
    return true;
  }

  if (method === 'GET' && p === '/v1/digests') {
    if (
      auth.restrictedNoPrivate ||
      (auth.role !== 'supervisor-reader' && auth.role !== 'mutator' && auth.role !== 'admin')
    ) {
      throw new MemoryError('FORBIDDEN', 'supervisor-reader, mutator, or admin required', 403);
    }
    if (!onListDigests) {
      throw new MemoryError('DIGESTS_DISABLED', 'Digests handler not configured', 400);
    }
    const category = url.searchParams.get('category')?.trim() || undefined;
    const digests = await onListDigests(auth.ownerId, category);
    sendJson(res, 200, { ok: true, digests });
    return true;
  }

  if (method === 'POST' && p === '/v1/admin/extract') {
    if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
    if (!worker) throw new MemoryError('EXTRACTOR_DISABLED', 'Extraction worker not configured', 400);
    const body = await readJsonBody(req);
    const limit = Number.isFinite(Number(body.limit)) ? Number(body.limit) : 100;
    const r = await worker.extractPendingForOwner(auth.ownerId, limit);
    sendJson(res, 200, { ok: true, ...r });
    return true;
  }

  if (method === 'POST' && p === '/v1/admin/rebuild-sidecar') {
    if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
    if (!worker || !sidecar) throw new MemoryError('SIDECAR_DISABLED', 'Sidecar engine not configured', 400);
    const r = await worker.rebuildSidecarBank(auth.ownerId);
    sendJson(res, 200, { ok: true, ...r });
    return true;
  }

  if (method === 'POST' && p === '/v1/admin/consolidate') {
    if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
    if (!onConsolidate) throw new MemoryError('CONSOLIDATE_DISABLED', 'Consolidation handler not configured', 400);
    const r = await onConsolidate(auth.ownerId);
    sendJson(res, 200, { ok: true, ...(r && typeof r === 'object' && !Array.isArray(r) ? r : { result: r }) });
    return true;
  }

  if (method === 'POST' && p === '/v1/admin/export') {
    if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
    const body = await readJsonBody(req);
    const manifest = await exportArchive(store, reqBodyString(body, 'outDir'));
    sendJson(res, 200, { ok: true, manifest });
    return true;
  }

  if (method === 'POST' && p === '/v1/admin/verify') {
    if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
    const body = await readJsonBody(req);
    sendJson(res, 200, verifyArchive(reqBodyString(body, 'archiveDir')));
    return true;
  }

  return false;
}

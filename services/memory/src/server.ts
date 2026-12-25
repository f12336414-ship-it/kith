import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { exportArchive, verifyArchive } from './archive.js';
import type { AuthStore } from './auth-store.js';
import { listApplicableActiveConstraints } from './constraints.js';
import type { MemoryJobWorker } from './job-worker.js';
import { buildMcpTools, McpParamError } from './mcp-tools.js';
import type { MemoryQueryEngine } from './query.js';
import type { SidecarEngineAdapter } from './sidecar.js';
import type { MemoryCoreStore } from './store.js';
import {
  type ArtifactInput,
  type AuthContext,
  type EventInput,
  type ForgetResult,
  MemoryError,
} from './types.js';

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i;

function matchesLoopback(re: RegExp, value: string): boolean {
  const m = re.exec(value);
  return Boolean(m && (m[1] === undefined || Number(m[1]) <= 65535));
}

function parseIntParam(raw: string | null, fallback: number, name: string, min = 0): number {
  if (raw === null) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new MemoryError('INVALID_PARAM', `Parameter "${name}" must be a non-negative integer`, 400);
  const val = Number(trimmed);
  if (!Number.isSafeInteger(val) || val < min) throw new MemoryError('INVALID_PARAM', `Parameter "${name}" out of range`, 400);
  return val;
}

function reqBodyString(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  if (typeof val !== 'string' || val.trim().length === 0) throw new MemoryError('INVALID_PARAM', `Parameter "${key}" must be a non-empty string`, 400);
  return val;
}

function validateSyncEvent(ev: unknown, idx: number): EventInput {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) throw new MemoryError('INVALID_EVENT', `events[${idx}] must be an object`, 400);
  const r = ev as Record<string, unknown>;
  for (const f of ['sourceEventId', 'kind', 'actor', 'occurredAt'] as const) {
    if (typeof r[f] !== 'string' || r[f].length === 0) throw new MemoryError('INVALID_EVENT', `events[${idx}].${f} must be a non-empty string`, 400);
  }
  if (typeof r.body !== 'string') throw new MemoryError('INVALID_EVENT', `events[${idx}].body must be a string`, 400);
  return ev as EventInput;
}

function tokenMatch(header: string | undefined, expected: string): boolean {
  if (!header) return false;
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(`Bearer ${expected}`, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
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
  try { parsed = JSON.parse(text); }
  catch { throw new MemoryError('INVALID_JSON', 'Malformed JSON request body', 400); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MemoryError('INVALID_JSON', 'Request body must be a JSON object', 400);
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

export interface MemoryServerOptions {
  store: MemoryCoreStore;
  query: MemoryQueryEngine;
  tokens?: ReadonlyMap<string, AuthContext>;
  authStore?: AuthStore;
  sidecar?: SidecarEngineAdapter;
  worker?: MemoryJobWorker;
  onForget?: (ownerId: string, result: ForgetResult) => void | Promise<void>;
}

export function createMemoryHttpServer(opts: MemoryServerOptions): http.Server {
  const { store, query, tokens, authStore, sidecar, worker, onForget } = opts;
  const mcpTools = buildMcpTools({ store, query, sidecar, onForget });

  const resolveAuth = (req: http.IncomingMessage): AuthContext | null => {
    const header = req.headers.authorization;
    if (authStore) {
      const resolved = authStore.resolveBearer(header);
      if (resolved) return resolved;
    }
    if (tokens) {
      for (const [token, ctx] of tokens.entries()) {
        if (tokenMatch(header, token)) return ctx;
      }
    }
    return null;
  };

  return http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      if (!matchesLoopback(LOOPBACK_HOST_RE, host)) {
        sendJson(res, 403, { error: 'Forbidden host' });
        return;
      }
      const origin = req.headers.origin;
      if (origin) {
        if (!matchesLoopback(LOOPBACK_ORIGIN_RE, origin)) { sendJson(res, 403, { error: 'Forbidden origin' }); return; }
        const originPort = new URL(origin).port || (origin.startsWith('https:') ? '443' : '80');
        const hostPort = new URL(`http://${host}`).port || '80';
        if (originPort !== hostPort) { sendJson(res, 403, { error: 'Forbidden origin port' }); return; }
      }
      const auth = resolveAuth(req);
      if (!auth) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';
      const p = url.pathname;

      if (method === 'GET' && p === '/v1/health') {
        const state = store.getEngineState(auth.ownerId);
        const committedSeq = store.currentSeq(auth.ownerId);
        sendJson(res, 200, { ok: true, committedSeq, ...state, indexLagSeq: Math.max(0, committedSeq - state.indexedThrough) });
        return;
      }

      if (method === 'PUT' && p.startsWith('/v1/blobs/')) {
        if (auth.role !== 'sync-writer' && auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'sync-writer required', 403);
        const digest = p.slice('/v1/blobs/'.length);
        const saved = await store.blobs.putStream(digest, req);
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (method === 'GET' && p.startsWith('/v1/blobs/')) {
        const digest = p.slice('/v1/blobs/'.length).toLowerCase();
        const art = store.db.prepare('SELECT artifact_id FROM artifacts WHERE owner_id = ? AND digest = ? AND deleted_at IS NULL').get(auth.ownerId, digest) as { artifact_id: string } | undefined;
        if (!art) throw new MemoryError('NOT_FOUND', 'Blob not found', 404);
        query.source({ targetKind: 'artifact', targetId: art.artifact_id }, auth);
        const stat = store.blobs.stat(digest);
        if (!stat) throw new MemoryError('NOT_FOUND', 'Blob bytes missing', 404);
        const rangeHeader = req.headers.range;
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
          if (!m || (!m[1] && !m[2])) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.bytes}` });
            res.end(); return;
          }
          const start = m[1] ? Number(m[1]) : Math.max(0, stat.bytes - Number(m[2]));
          const end = m[1] ? (m[2] ? Math.min(stat.bytes - 1, Number(m[2])) : stat.bytes - 1) : stat.bytes - 1;
          if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= stat.bytes) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.bytes}` });
            res.end(); return;
          }
          res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${stat.bytes}`, 'Content-Length': end - start + 1, 'Content-Type': 'application/octet-stream' });
          store.blobs.createReadStream(digest, { start, end }).pipe(res);
          return;
        }
        res.writeHead(200, { 'Content-Length': stat.bytes, 'Content-Type': 'application/octet-stream' });
        store.blobs.createReadStream(digest).pipe(res);
        return;
      }

      if (method === 'POST' && p === '/v1/sync/events') {
        if (auth.role !== 'sync-writer' && auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'sync-writer required', 403);
        const body = await readJsonBody(req);
        const sourceId = typeof body.sourceId === 'string' && body.sourceId.length > 0 ? body.sourceId : (auth.sourceId ?? 'default');
        if (body.artifacts !== undefined && !Array.isArray(body.artifacts)) throw new MemoryError('INVALID_PARAM', 'Parameter "artifacts" must be an array', 400);
        if (body.events !== undefined && !Array.isArray(body.events)) throw new MemoryError('INVALID_PARAM', 'Parameter "events" must be an array', 400);
        const artifacts = ((body.artifacts ?? []) as unknown[]).map((a, idx) => {
          if (!a || typeof a !== 'object' || Array.isArray(a)) throw new MemoryError('INVALID_ARTIFACT', `artifacts[${idx}] must be an object`, 400);
          return a as ArtifactInput;
        });
        const registeredArtifacts = artifacts.map((a) => store.registerArtifact(auth.ownerId, a));
        const events = ((body.events ?? []) as unknown[]).map((ev, idx) => validateSyncEvent(ev, idx));
        const results = store.appendEvents(auth.ownerId, sourceId, events);
        sendJson(res, 200, { ok: true, committedSeq: store.currentSeq(auth.ownerId), artifacts: registeredArtifacts, results });
        return;
      }

      if (method === 'GET' && p === '/v1/sync/changes') {
        if (auth.role !== 'sync-writer' && auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'sync-writer required', 403);
        const afterSeq = parseIntParam(url.searchParams.get('after_seq'), 0, 'after_seq', 0);
        const limit = parseIntParam(url.searchParams.get('limit'), 100, 'limit', 1);
        sendJson(res, 200, { committedSeq: store.currentSeq(auth.ownerId), changes: store.listChanges(auth.ownerId, afterSeq, limit) });
        return;
      }

      if (method === 'GET' && p === '/v1/constraints/active') {
        const workHint = url.searchParams.get('work_hint')?.trim() || undefined;
        const constraints = listApplicableActiveConstraints(store, auth.ownerId, auth, workHint);
        sendJson(res, 200, { committedSeq: store.currentSeq(auth.ownerId), constraints });
        return;
      }

      if (method === 'POST' && p === '/v1/admin/extract') {
        if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
        if (!worker) throw new MemoryError('EXTRACTOR_DISABLED', 'Extraction worker not configured', 400);
        const body = await readJsonBody(req);
        const limit = Number.isFinite(Number(body.limit)) ? Number(body.limit) : 100;
        const r = await worker.extractPendingForOwner(auth.ownerId, limit);
        sendJson(res, 200, { ok: true, ...r });
        return;
      }

      if (method === 'POST' && p === '/v1/admin/rebuild-sidecar') {
        if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
        if (!worker || !sidecar) throw new MemoryError('SIDECAR_DISABLED', 'Sidecar engine not configured', 400);
        const r = await worker.rebuildSidecarBank(auth.ownerId);
        sendJson(res, 200, { ok: true, ...r });
        return;
      }

      if (method === 'POST' && p === '/v1/admin/export') {
        if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
        const body = await readJsonBody(req);
        const manifest = await exportArchive(store, reqBodyString(body, 'outDir'));
        sendJson(res, 200, { ok: true, manifest });
        return;
      }

      if (method === 'POST' && p === '/v1/admin/verify') {
        if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
        const body = await readJsonBody(req);
        sendJson(res, 200, verifyArchive(reqBodyString(body, 'archiveDir')));
        return;
      }

      if (method === 'POST' && p === '/mcp') {
        const rpc = await readJsonBody(req);
        const id = rpc.id ?? null;
        const rpcMethod = String(rpc.method ?? '');
        if (rpcMethod === 'initialize') {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'kith-memory-service', version: '0.1.0' }, capabilities: { tools: {} } } });
          return;
        }
        if (rpcMethod === 'tools/list') {
          const allowed = mcpTools
            .filter((t) => t.roles.includes(auth.role))
            .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: allowed } });
          return;
        }
        if (rpcMethod === 'tools/call') {
          const params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as Record<string, unknown>;
          const toolName = typeof params.name === 'string' ? params.name : '';
          if (params.arguments !== undefined && (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
            sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool arguments must be an object' } });
            return;
          }
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          const tool = mcpTools.find((t) => t.name === toolName);
          if (!tool || !tool.roles.includes(auth.role)) {
            sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Tool not available for role ${auth.role}: ${toolName}` } });
            return;
          }
          try {
            const out = await tool.run(args, auth);
            sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
          } catch (toolErr) {
            if (toolErr instanceof McpParamError) {
              sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: toolErr.message } });
            } else {
              throw toolErr;
            }
          }
          return;
        }
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${rpcMethod}` } });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (err instanceof MemoryError) sendJson(res, err.statusCode, { error: err.message, code: err.code });
      else sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

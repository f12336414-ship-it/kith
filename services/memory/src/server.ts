import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { exportArchive, verifyArchive } from './archive.js';
import type { MemoryQueryEngine } from './query.js';
import type { MemoryCoreStore } from './store.js';
import {
  type AuthContext,
  type ArtifactInput,
  type EventInput,
  MemoryError,
} from './types.js';

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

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
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

interface McpToolDef {
  name: string;
  description: string;
  roles: readonly AuthContext['role'][];
  run: (args: Record<string, unknown>, auth: AuthContext) => unknown;
}

export interface MemoryServerOptions {
  store: MemoryCoreStore;
  query: MemoryQueryEngine;
  tokens: ReadonlyMap<string, AuthContext>;
}

export function createMemoryHttpServer(opts: MemoryServerOptions): http.Server {
  const { store, query, tokens } = opts;

  const mcpTools: McpToolDef[] = [
    {
      name: 'memory_recall',
      description: 'Search authorized long-term memories and evidence with bitemporal filtering and lag tail merge.',
      roles: ['supervisor-reader', 'work-scoped-reader', 'mutator', 'admin'],
      run: (args, auth) => query.recall({
        query: String(args.query ?? ''),
        workHint: typeof args.work_hint === 'string' ? args.work_hint : undefined,
        asOf: typeof args.as_of === 'string' ? args.as_of : undefined,
        knownAt: typeof args.known_at === 'string' ? args.known_at : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        maxChars: typeof args.max_chars === 'number' ? args.max_chars : undefined,
        includePlaybookHistory: args.include_playbook_history === true,
      }, auth),
    },
    {
      name: 'memory_timeline',
      description: 'Browse authorized events by occurred_at timeline order.',
      roles: ['supervisor-reader', 'work-scoped-reader', 'mutator', 'admin'],
      run: (args, auth) => query.timeline({
        workHint: typeof args.work_hint === 'string' ? args.work_hint : undefined,
        conversationId: typeof args.conversation_id === 'string' ? args.conversation_id : undefined,
        fromIso: typeof args.from_iso === 'string' ? args.from_iso : undefined,
        toIso: typeof args.to_iso === 'string' ? args.to_iso : undefined,
        order: args.order === 'asc' ? 'asc' : 'desc',
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        includePlaybookHistory: args.include_playbook_history === true,
      }, auth),
    },
    {
      name: 'memory_source',
      description: 'Read authorized verbatim event, memory, or artifact metadata.',
      roles: ['supervisor-reader', 'work-scoped-reader', 'mutator', 'admin'],
      run: (args, auth) => query.source({
        targetKind: String(args.target_kind ?? 'event') as 'event' | 'memory' | 'artifact',
        targetId: String(args.target_id ?? ''),
        offset: typeof args.offset === 'number' ? args.offset : undefined,
        maxChars: typeof args.max_chars === 'number' ? args.max_chars : undefined,
      }, auth),
    },
    {
      name: 'memory_correct',
      description: 'Create a new revision superseding an existing memory.',
      roles: ['mutator', 'admin'],
      run: (args, auth) => store.correctMemory(auth.ownerId, {
        memoryId: String(args.memory_id),
        expectedRevision: Number(args.expected_revision),
        value: String(args.value),
        basis: String(args.basis ?? 'user_explicit') as 'user_explicit' | 'verified_receipt' | 'model_inferred',
        effectiveFrom: String(args.effective_from ?? new Date().toISOString()),
        retroactive: args.retroactive === true,
        sourceEventIds: Array.isArray(args.source_event_ids) ? args.source_event_ids.map(String) : [],
      }),
    },
    {
      name: 'memory_forget',
      description: 'Delete/tombstone a source event, memory, or artifact with cascade cleanup.',
      roles: ['mutator', 'admin'],
      run: (args, auth) => store.forgetSource(auth.ownerId, {
        targetKind: String(args.target_kind) as 'event' | 'memory' | 'artifact',
        targetId: String(args.target_id),
        operationId: String(args.operation_id),
        reason: typeof args.reason === 'string' ? args.reason : undefined,
      }),
    },
  ];

  const resolveAuth = (req: http.IncomingMessage): AuthContext | null => {
    for (const [token, ctx] of tokens.entries()) {
      if (tokenMatch(req.headers.authorization, token)) return ctx;
    }
    return null;
  };

  return http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      if (!LOOPBACK_HOST_RE.test(host)) {
        sendJson(res, 403, { error: 'Forbidden host' });
        return;
      }
      const origin = req.headers.origin;
      if (origin && !LOOPBACK_ORIGIN_RE.test(origin)) {
        sendJson(res, 403, { error: 'Forbidden origin' });
        return;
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
          const start = m?.[1] ? Number(m[1]) : 0;
          const end = m?.[2] ? Math.min(stat.bytes - 1, Number(m[2])) : stat.bytes - 1;
          if (!m || start > end || start >= stat.bytes) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.bytes}` });
            res.end();
            return;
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
        const sourceId = String(body.sourceId ?? auth.sourceId ?? 'default');
        const artifacts = Array.isArray(body.artifacts) ? (body.artifacts as ArtifactInput[]) : [];
        const registeredArtifacts = artifacts.map((a) => store.registerArtifact(auth.ownerId, a));
        const events = Array.isArray(body.events) ? (body.events as EventInput[]) : [];
        const results = store.appendEvents(auth.ownerId, sourceId, events);
        sendJson(res, 200, { ok: true, committedSeq: store.currentSeq(auth.ownerId), artifacts: registeredArtifacts, results });
        return;
      }

      if (method === 'GET' && p === '/v1/sync/changes') {
        if (auth.role !== 'sync-writer' && auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'sync-writer required', 403);
        const afterSeq = Number(url.searchParams.get('after_seq') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 100);
        sendJson(res, 200, { committedSeq: store.currentSeq(auth.ownerId), changes: store.listChanges(auth.ownerId, afterSeq, limit) });
        return;
      }

      if (method === 'POST' && p === '/v1/admin/export') {
        if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
        const body = await readJsonBody(req);
        const manifest = await exportArchive(store, String(body.outDir));
        sendJson(res, 200, { ok: true, manifest });
        return;
      }

      if (method === 'POST' && p === '/v1/admin/verify') {
        if (auth.role !== 'admin') throw new MemoryError('FORBIDDEN', 'admin required', 403);
        const body = await readJsonBody(req);
        sendJson(res, 200, verifyArchive(String(body.archiveDir)));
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
          const allowed = mcpTools.filter((t) => t.roles.includes(auth.role)).map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object' } }));
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: allowed } });
          return;
        }
        if (rpcMethod === 'tools/call') {
          const params = (rpc.params ?? {}) as Record<string, unknown>;
          const toolName = String(params.name ?? '');
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          const tool = mcpTools.find((t) => t.name === toolName);
          if (!tool || !tool.roles.includes(auth.role)) {
            sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Tool not available for role ${auth.role}: ${toolName}` } });
            return;
          }
          const out = tool.run(args, auth);
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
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

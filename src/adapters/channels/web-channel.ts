import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { EventBusPort, KithEventMap, KithEventName } from '../../contracts/events.js';
import type { ChannelPort } from '../../contracts/ports.js';
import {
  HttpError,
  type EventStreamSubscriber,
  type EventStreamWriter,
  type WebRouteModule,
  hasValidSessionToken,
  isAllowedLoopbackHost,
  isAllowedOrigin,
  isMutatingMethod,
  makeSessionCookie,
  readJsonBody,
  readRawBody,
  sendJson,
} from './web-http.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};

const SSE_EVENTS: KithEventName[] = [
  'chat.delta',
  'chat.thought',
  'chat.tool',
  'chat.route',
  'chat.done',
  'chat.error',
  'chat.rotated',
  'task.created',
  'task.progress',
  'task.approval_needed',
  'task.approval_resolved',
  'task.updated',
  'task.completed',
  'task.cancelled',
  'memory.updated',
  'proactive.notify',
  'proactive.drafted',
  'evolution.updated',
  'system.emergency_stop',
  'login.requested',
  'login.resolved',
  'workstream.activity',
];

function projectSsePayload<K extends KithEventName>(event: K, payload: KithEventMap[K]): unknown {
  if (event === 'task.completed') {
    const p = payload as KithEventMap['task.completed'];
    return { receipt: p.receipt };
  }
  return payload;
}

export interface WebChannelOptions {
  port?: number;
  authToken?: string;
  getHealthStatus?: () => unknown;
  isReady?: () => boolean;
}

export class WebChannel implements ChannelPort {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly port: number;
  private readonly authToken: string;
  private readonly getHealthStatus?: () => unknown;
  private readonly isReady?: () => boolean;
  private readonly sseClients = new Map<ServerResponse, () => void>();
  private readonly eventWriters = new Set<EventStreamWriter>();
  private sseHeartbeat: NodeJS.Timeout | null = null;
  private unsubscribes: Array<() => void> = [];

  constructor(
    private readonly webRootDir: string,
    private readonly routes: WebRouteModule[],
    private readonly eventBus: EventBusPort,
    options: WebChannelOptions = {}
  ) {
    this.port = options.port ?? Number(process.env.KITH_PORT || 3190);
    this.authToken = options.authToken || randomBytes(24).toString('hex');
    this.getHealthStatus = options.getHealthStatus;
    this.isReady = options.isReady;
  }

  getPort(): number {
    return this.boundPort;
  }

  getAuthToken(): string {
    return this.authToken;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        const status = err instanceof HttpError ? err.statusCode : 500;
        if (status === 413) res.setHeader('Connection', 'close');
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      });
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, '127.0.0.1', () => {
          server.off('error', reject);
          const addr = server.address();
          this.boundPort = addr && typeof addr === 'object' ? addr.port : this.port;
          resolve();
        });
      });
    } catch (err) {
      this.server = null;
      throw err;
    }

    for (const ev of SSE_EVENTS) {
      this.unsubscribes.push(this.eventBus.on(ev, (payload) => {
        const projected = projectSsePayload(ev, payload);
        for (const write of this.eventWriters) write(ev, projected);
      }));
    }
    this.sseHeartbeat = setInterval(() => {
      for (const client of this.sseClients.keys()) this.writeSseChunk(client, ': ping\n\n');
    }, 25_000);
    this.sseHeartbeat.unref();
  }

  async stop(): Promise<void> {
    if (this.sseHeartbeat) clearInterval(this.sseHeartbeat);
    this.sseHeartbeat = null;
    for (const unsub of this.unsubscribes) unsub();
    this.unsubscribes = [];
    const server = this.server;
    this.server = null;
    const closed = server && new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [client, cleanup] of this.sseClients) {
      cleanup();
      client.destroy();
    }
    await closed;
  }

  private writeSseChunk(res: ServerResponse, chunk: string): void {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 2 * 1024 * 1024) {
      res.destroy();
      return;
    }
    res.write(chunk);
  }

  private openEventStream(req: IncomingMessage, res: ServerResponse, subscribe: EventStreamSubscriber): void {
    if (!isAllowedOrigin(req, this.boundPort)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    let unsubscribe: (() => void) | undefined;
    const cleanup = () => {
      if (this.sseClients.delete(res)) unsubscribe?.();
    };
    this.sseClients.set(res, cleanup);
    res.once('close', cleanup);
    this.writeSseChunk(res, ': connected\n\n');
    unsubscribe = subscribe((event, data) => this.writeSseChunk(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.isReady && !this.isReady()) {
      sendJson(res, 503, { error: 'Starting' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    const isSignedWebhook = method === 'POST' && url.pathname === '/api/channels/qqbot/webhook';

    if (!isSignedWebhook && !isAllowedLoopbackHost(req.headers.host, this.boundPort)) {
      sendJson(res, 403, { error: 'Forbidden Host header.' });
      return;
    }

    const authenticated = hasValidSessionToken(req, this.authToken);

    if (method === 'GET' && url.pathname === '/api/health') {
      if (process.env.KITH_BOOT_ID) res.setHeader('X-Kith-Boot-Id', process.env.KITH_BOOT_ID);
      if (authenticated && this.getHealthStatus) {
        sendJson(res, 200, { ok: true, status: this.getHealthStatus() });
      } else {
        sendJson(res, 200, { ok: true });
      }
      return;
    }

    if (url.pathname === '/api/events' && method === 'GET') {
      if (!authenticated) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      this.openEventStream(req, res, (write) => {
        this.eventWriters.add(write);
        return () => this.eventWriters.delete(write);
      });
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      if (!isSignedWebhook) {
        if (!authenticated) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        if (isMutatingMethod(method) && !isAllowedOrigin(req, this.boundPort)) {
          sendJson(res, 403, { error: 'Forbidden cross-origin request.' });
          return;
        }
      }

      const ctx = {
        method,
        url,
        req,
        res,
        authenticated,
        openEventStream: (subscribe: EventStreamSubscriber) => this.openEventStream(req, res, subscribe),
        readRaw: (maxBytes?: number) => readRawBody(req, maxBytes),
        readJson: (maxBytes?: number) => readJsonBody(req, maxBytes),
        sendJson: (code: number, data: unknown) => sendJson(res, code, data),
      };
      for (const mod of this.routes) {
        if (await mod.handle(ctx)) return;
      }
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }

    this.serveStatic(url.pathname, res);
  }

  private serveStatic(reqPath: string, res: ServerResponse): void {
    const cleanRel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const target = path.resolve(this.webRootDir, cleanRel);
    const rootResolved = path.resolve(this.webRootDir);
    if (!target.startsWith(rootResolved + path.sep) && target !== rootResolved) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
    const ext = path.extname(target);
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (cleanRel === 'index.html') {
      res.setHeader('Set-Cookie', makeSessionCookie(this.authToken));
      res.setHeader('Cache-Control', 'no-store');
    }
    fs.createReadStream(target).pipe(res);
  }
}

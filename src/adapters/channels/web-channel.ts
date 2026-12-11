import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { EventBusPort, KithEventMap, KithEventName } from '../../contracts/events.js';
import type { ChannelPort } from '../../contracts/ports.js';
import {
  HttpError,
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
}

export class WebChannel implements ChannelPort {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly port: number;
  private readonly authToken: string;
  private readonly getHealthStatus?: () => unknown;
  private readonly sseClients = new Set<ServerResponse>();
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
  }

  getPort(): number {
    return this.boundPort;
  }

  getAuthToken(): string {
    return this.authToken;
  }

  async start(): Promise<void> {
    if (this.server) return;
    for (const ev of SSE_EVENTS) {
      this.unsubscribes.push(
        this.eventBus.on(ev, (payload) => {
          const projected = projectSsePayload(ev, payload);
          const line = `event: ${ev}\ndata: ${JSON.stringify(projected)}\n\n`;
          for (const client of this.sseClients) {
            client.write(line);
          }
        })
      );
    }

    this.sseHeartbeat = setInterval(() => {
      for (const client of this.sseClients) {
        try { client.write(': ping\n\n'); } catch {}
      }
    }, 25_000);
    this.sseHeartbeat.unref();

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          const status = err instanceof HttpError ? err.statusCode : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, '127.0.0.1', () => {
        const addr = this.server!.address();
        this.boundPort = addr && typeof addr === 'object' ? addr.port : this.port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.sseHeartbeat) {
      clearInterval(this.sseHeartbeat);
      this.sseHeartbeat = null;
    }
    for (const unsub of this.unsubscribes) unsub();
    this.unsubscribes = [];
    for (const client of this.sseClients) client.end();
    this.sseClients.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    const isSignedWebhook = method === 'POST' && url.pathname === '/api/channels/qqbot/webhook';

    if (!isSignedWebhook && !isAllowedLoopbackHost(req.headers.host, this.boundPort)) {
      sendJson(res, 403, { error: 'Forbidden Host header.' });
      return;
    }

    const authenticated = hasValidSessionToken(req, this.authToken);

    if (method === 'GET' && url.pathname === '/api/health') {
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
      if (!isAllowedOrigin(req, this.boundPort)) {
        sendJson(res, 403, { error: 'Forbidden cross-origin request.' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      this.sseClients.add(res);
      req.on('close', () => this.sseClients.delete(res));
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

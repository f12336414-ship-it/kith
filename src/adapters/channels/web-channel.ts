import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { EventBusPort, KithEventName } from '../../contracts/events.js';
import type { ChannelPort, WebChannelHandlers } from '../../contracts/ports.js';
import { handleWebApi, sendJson } from './web-api-router.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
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
];

export class WebChannel implements ChannelPort {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly sseClients = new Set<ServerResponse>();
  private unsubscribes: Array<() => void> = [];

  constructor(
    private readonly webRootDir: string,
    private readonly handlers: WebChannelHandlers,
    private readonly eventBus: EventBusPort,
    private readonly port = Number(process.env.KITH_PORT || 3190)
  ) {}

  getPort(): number {
    return this.boundPort;
  }

  async start(): Promise<void> {
    if (this.server) return;
    for (const ev of SSE_EVENTS) {
      this.unsubscribes.push(
        this.eventBus.on(ev, (payload) => {
          const line = `event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`;
          for (const client of this.sseClients) {
            client.write(line);
          }
        })
      );
    }

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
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
    const method = req.method ?? 'GET';

    if (url.pathname === '/api/events' && method === 'GET') {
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
      await handleWebApi(method, url, req, res, this.handlers);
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
    fs.createReadStream(target).pipe(res);
  }
}

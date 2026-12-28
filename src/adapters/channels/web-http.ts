import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export type EventStreamWriter = (event: string, data: unknown) => void;
export type EventStreamSubscriber = (emit: EventStreamWriter) => () => void;

export interface WebRouteContext {
  method: string;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  authenticated: boolean;
  /** Server-derived fingerprint of a paired human browser, never the cookie itself. */
  ownerSessionKey?: string;
  openEventStream: (subscribe: EventStreamSubscriber) => void;
  readRaw: (maxBytes?: number) => Promise<string>;
  readJson: (maxBytes?: number) => Promise<Record<string, unknown>>;
  sendJson: (statusCode: number, data: unknown) => void;
}

export interface WebRouteModule {
  name: string;
  handle: (ctx: WebRouteContext) => Promise<boolean> | boolean;
}

const SESSION_COOKIE_NAME = 'kith_session';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

export async function readRawBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  const tooLarge = () => new HttpError(413, `Request body exceeds ${Math.round(maxBytes / (1024 * 1024))}MB.`);
  if (Number(req.headers['content-length']) > maxBytes) throw tooLarge();
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw tooLarge();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req, maxBytes)).trim();
  if (!raw) return {};
  const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json.');
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'JSON request body must be an object.');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Invalid JSON body.');
  }
}

function safeTokenEquals(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function isAllowedLoopbackHost(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader) return false;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw || /[\s/\\@]/.test(raw)) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false;
    if (parsed.port && boundPort > 0 && Number(parsed.port) !== boundPort) return false;
    return true;
  } catch {
    return false;
  }
}

export function isAllowedOrigin(req: IncomingMessage, boundPort: number, required = false): boolean {
  const fetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  const origin = req.headers.origin;
  if (!origin) return !required;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' || parsed.origin !== origin || parsed.host !== req.headers.host?.toLowerCase()) return false;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    const effectivePort = parsed.port ? Number(parsed.port) : 80;
    if (boundPort > 0 && effectivePort !== boundPort) return false;
    return true;
  } catch {
    return false;
  }
}

export function hasApiToken(req: IncomingMessage, expectedToken: string): boolean {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    if (safeTokenEquals(auth.slice(7).trim(), expectedToken)) return true;
  }
  const headerToken = req.headers['x-kith-token'];
  if (typeof headerToken === 'string' && safeTokenEquals(headerToken.trim(), expectedToken)) {
    return true;
  }
  return false;
}

export function browserToken(req: IncomingMessage): string {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME] ?? '';
}

export function decodePathParam(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Invalid URL encoding.');
  }
}

export function isMutatingMethod(method: string): boolean {
  return MUTATING_METHODS.has(method.toUpperCase());
}

export function makeSessionCookie(token: string, seconds: number): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Max-Age=${seconds}; Path=/`;
}

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, isAllowedOrigin, makeSessionCookie, readJsonBody, sendJson } from './web-http.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const SESSION_SECONDS = 30 * 86400;

// Private OS state, separate from backed-up workspace data and the worker's writable roots.
export class WebSessions {
  private readonly dir: string;
  constructor(workspace: string, stateDir = path.join(os.homedir(), '.local', 'state', 'kith')) {
    this.dir = path.join(stateDir, 'web-admin', digest(path.resolve(workspace)));
  }

  // Called only by the local CLI. The server never returns a pairing code over HTTP.
  issue(): string {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(this.dir)) {
      if (/^pair-[0-9a-f]{64}$/.test(name)) fs.rmSync(path.join(this.dir, name), { force: true });
      if (/^session-[0-9a-f]{64}$/.test(name)) this.active(path.join(this.dir, name));
    }
    const code = randomBytes(12).toString('base64url');
    this.write('pair-', code, 300);
    return code;
  }

  private write(prefix: string, value: string, seconds: number): void {
    fs.writeFileSync(path.join(this.dir, prefix + digest(value)), String(Date.now() + seconds * 1000),
      { flag: 'wx', mode: 0o600 });
  }

  private active(file: string): boolean {
    try {
      const expires = Number(fs.readFileSync(file, 'utf8'));
      if (Number.isSafeInteger(expires) && expires > Date.now()) return true;
      fs.unlinkSync(file);
    } catch { /* Missing, revoked or unreadable credentials grant no access. */ }
    return false;
  }

  accepts(token: string): boolean {
    return /^[\w-]{43}$/.test(token) && this.active(path.join(this.dir, 'session-' + digest(token)));
  }

  async pair(req: IncomingMessage, res: ServerResponse, port: number): Promise<void> {
    if (!isAllowedOrigin(req, port, true)) throw new HttpError(403, '请从本机配对页面提交');
    const { code } = await readJsonBody(req, 1024);
    const file = path.join(this.dir, 'pair-' + digest(typeof code === 'string' ? code.trim() : ''));
    if (!this.active(file)) throw new HttpError(401, '配对码无效或已过期');
    try { fs.unlinkSync(file); } catch { throw new HttpError(401, '配对码已失效'); }
    const token = randomBytes(32).toString('base64url');
    this.write('session-', token, SESSION_SECONDS);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', makeSessionCookie(token, SESSION_SECONDS));
    sendJson(res, 200, { paired: true });
  }
}

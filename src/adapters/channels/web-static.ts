import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};

export function serveStatic(webRootDir: string, reqPath: string, res: ServerResponse): void {
  const cleanRel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const target = path.resolve(webRootDir, cleanRel);
  const rootResolved = path.resolve(webRootDir);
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
  res.setHeader('Cache-Control', 'no-cache');
  if (ext === '.html' || ext === '.js' || ext === '.css') {
    res.setHeader('Cache-Control', 'no-store');
  }
  if (ext === '.html') {
    res.setHeader('X-Frame-Options', 'DENY');
  }
  fs.createReadStream(target).pipe(res);
}

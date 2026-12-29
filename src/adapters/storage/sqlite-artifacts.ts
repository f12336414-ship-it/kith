import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ArtifactInspectResult, ArtifactListQuery, ArtifactReadOptions, ArtifactStorePort, ScopedArtifactInfo } from '../../contracts/repo-ports.js';
import { isOwnedArtifactPath, type ArtifactOwner } from '../../contracts/artifact-ownership.js';
import { CHAT_ATTACHMENT_LIMITS } from '../../contracts/chat-attachment-policy.js';
import { validateVideoMedia } from './media-validate.js';

const MIME_BY_EXT = new Map<string, string>();
for (const [mime, extensions] of Object.entries(CHAT_ATTACHMENT_LIMITS.mediaTypes)) {
  const served = mime.startsWith('text/') || mime === 'application/json' ? 'text/plain; charset=utf-8' : mime;
  for (const extension of extensions) MIME_BY_EXT.set('.' + extension, served);
}
for (const ext of ['.log', '.yaml', '.yml']) MIME_BY_EXT.set(ext, 'text/plain; charset=utf-8');
MIME_BY_EXT.set('.mp4', 'video/mp4');
MIME_BY_EXT.set('.m4v', 'video/mp4');
MIME_BY_EXT.set('.webm', 'video/webm');
MIME_BY_EXT.set('.mov', 'video/quicktime');

/** Resolve an existing entry without permitting symbolic links anywhere beneath the artifact root,
 * or hard-linked files. Use the canonical result for both diagnostic authorization and the read.
 * The local host filesystem itself is not an OS sandbox for arbitrary external processes. */
function canonicalContained(root: string, file: string): string | null {
  try {
    const rel = path.relative(root, file);
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return null;
    const rootStat = fs.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    let current = root;
    const parts = rel ? rel.split(path.sep) : [];
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink() || (i < parts.length - 1 ? !st.isDirectory() : !st.isDirectory() && (!st.isFile() || st.nlink !== 1))) return null;
    }
    const canonical = fs.realpathSync(file);
    const canonicalRel = path.relative(fs.realpathSync(root), canonical);
    return canonicalRel === rel ? canonical : null;
  } catch { return null; }
}

function contained(root: string, file: string): boolean { return canonicalContained(root, file) !== null; }

// trace.json is the host's reserved diagnostic filename, including existing historical traces.
// Check the resolved, canonical filename, never the untrusted URL/path spelling.
function isDiagnosticArtifact(canonical: string): boolean { return path.basename(canonical).toLowerCase() === 'trace.json'; }

function canonicalReadPath(dbPath: string, artifactsDir: string, relPath: string, options?: ArtifactReadOptions): string | null {
  const candidate = path.resolve(path.dirname(dbPath), relPath.replace(/\\/g, '/').replace(/^\/+/, ''));
  const canonical = canonicalContained(path.resolve(artifactsDir), candidate);
  return canonical && (options?.includeDiagnostics === true || !isDiagnosticArtifact(canonical)) ? canonical : null;
}

function offloadArtifactFile(
  dbPath: string,
  artifactsDir: string,
  taskOrSessionId: string,
  filename: string,
  content: string | Uint8Array
): string {
  const month = new Date().toISOString().slice(0, 7);
  const dir = path.join(artifactsDir, month, taskOrSessionId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  for (const part of [artifactsDir, path.dirname(dir), dir]) {
    if (!fs.existsSync(part)) fs.mkdirSync(part, { recursive: true });
    if (!contained(artifactsDir, part)) throw new Error('Unsafe artifact directory');
  }
  const baseName = path.basename(filename).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_') || 'artifact';
  if (baseName === '.' || baseName === '..') throw new Error('Invalid artifact name');
  const fullPath = path.join(dir, baseName);
  if (fs.lstatSync(fullPath, { throwIfNoEntry: false }) && !contained(artifactsDir, fullPath)) throw new Error('Unsafe artifact path');
  fs.writeFileSync(fullPath, content,{mode:0o600});
  return path.relative(path.dirname(dbPath), fullPath).split(path.sep).join('/');
}

function readArtifactFile(dbPath: string, artifactsDir: string, relPath: string, options?: ArtifactReadOptions): string | null {
  const candidate = canonicalReadPath(dbPath, artifactsDir, relPath, options);
  if (!candidate || !fs.statSync(candidate).isFile()) return null;
  return fs.readFileSync(candidate, 'utf8');
}

function readArtifactBinaryFile(
  dbPath: string,
  artifactsDir: string,
  relPath: string,
  options?: ArtifactReadOptions,
): { contentType: string; data: Buffer } | null {
  const candidate = canonicalReadPath(dbPath, artifactsDir, relPath, options);
  if (!candidate) return null;
  const st = fs.statSync(candidate);
  const ext = path.extname(candidate).toLowerCase();
  const rawMime = MIME_BY_EXT.get(ext);
  const maxBytes = rawMime?.startsWith('video/') ? 100 * 1024 * 1024 : 10 * 1024 * 1024;
  const mime = st.isFile() && st.size <= maxBytes ? rawMime : undefined;
  return mime ? { contentType: mime, data: fs.readFileSync(candidate) } : null;
}

function listScopedArtifactFiles(
  dbPath: string,
  artifactsDir: string,
  query: ArtifactListQuery
): ScopedArtifactInfo[] {
  const workspaceDir = path.dirname(dbPath);
  const root = path.resolve(artifactsDir);
  const seen = new Map<string, ScopedArtifactInfo & { mtimeMs: number }>();

  const addFile = (fullPath: string) => {
    const canonical = canonicalContained(root, fullPath);
    if (!canonical || isDiagnosticArtifact(canonical)) return;
    const st = fs.statSync(canonical);
    if (!st.isFile()) return;
    const relPath = path.relative(workspaceDir, fullPath).split(path.sep).join('/');
    if (seen.has(relPath)) return;
    const ext = path.extname(fullPath).toLowerCase();
    seen.set(relPath, {
      name: path.basename(fullPath),
      relPath,
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
      mtimeMs: st.mtimeMs,
      kind: MIME_BY_EXT.get(ext)?.startsWith('image/') ? 'image' : MIME_BY_EXT.get(ext)?.startsWith('video/') ? 'video' : MIME_BY_EXT.get(ext)?.startsWith('text/') ? 'doc' : 'file',
    });
  };

  const scanDir = (dir: string, depth: number) => {
    if (depth > 2 || !contained(root, dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) scanDir(full, depth + 1);
      else if (e.isFile()) addFile(full);
    }
  };

  if (query.explicitDir) {
    const cleanDir = query.explicitDir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^artifacts\//, '');
    const target = path.resolve(root, cleanDir);
    if ((target === root || target.startsWith(root + path.sep)) && fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      scanDir(target, 0);
    }
  } else if (query.matchTokens?.length && fs.existsSync(root)) {
    const tokens = query.matchTokens.map((t) => t.toLowerCase()).filter(Boolean);
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory() || /^\d{4}-\d{2}$/.test(e.name)) continue;
      const d = e.name.toLowerCase();
      if (tokens.some((t) => d === t || (t.length >= 3 && (d.includes(t) || t.includes(d))))) {
        scanDir(path.join(root, e.name), 0);
      }
    }
  }

  for (const rel of query.extraRelPaths ?? []) {
    const full = path.resolve(workspaceDir, rel);
    if (full.startsWith(root + path.sep) && fs.existsSync(full)) addFile(full);
  }

  return [...seen.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, query.limit ?? 30)
    .map(({ mtimeMs: _m, ...rest }) => rest);
}

export function readDbStats(
  db: DatabaseSync,
  dbPath: string
): { dbSizeBytes: number; messageCount: number; taskCount: number; lessonCount: number } {
  const dbSizeBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
  const msgRow = db.prepare('SELECT COUNT(*) AS c FROM messages').get() as Record<string, unknown>;
  const taskRow = db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as Record<string, unknown>;
  const lessonRow = db.prepare('SELECT COUNT(*) AS c FROM lessons WHERE superseded_by IS NULL').get() as Record<string, unknown>;
  return {
    dbSizeBytes,
    messageCount: Number(msgRow.c),
    taskCount: Number(taskRow.c),
    lessonCount: Number(lessonRow.c),
  };
}

export class SqliteArtifactStore implements ArtifactStorePort {
  constructor(
    private readonly dbPath: string,
    private readonly artifactsDir: string
  ) {
    fs.mkdirSync(artifactsDir, { recursive: true });
  }

  offloadArtifact(taskOrSessionId: string, filename: string, content: string): string {
    return offloadArtifactFile(this.dbPath, this.artifactsDir, taskOrSessionId, filename, content);
  }

  offloadArtifactBinary(taskOrSessionId: string, filename: string, data: Uint8Array): string {
    return offloadArtifactFile(this.dbPath, this.artifactsDir, taskOrSessionId, filename, data);
  }

  readArtifact(relPath: string, options?: ArtifactReadOptions): string | null {
    return readArtifactFile(this.dbPath, this.artifactsDir, relPath, options);
  }

  readArtifactBinary(relPath: string, options?: ArtifactReadOptions): { contentType: string; data: Buffer } | null {
    return readArtifactBinaryFile(this.dbPath, this.artifactsDir, relPath, options);
  }

  listScopedArtifacts(query: ArtifactListQuery): ScopedArtifactInfo[] {
    return listScopedArtifactFiles(this.dbPath, this.artifactsDir, query);
  }

  hashArtifact(relPath: string): string | null {
    const bin = this.readArtifactBinary(relPath);
    if (bin) return createHash('sha256').update(bin.data).digest('hex');
    const txt = this.readArtifact(relPath);
    return txt !== null ? createHash('sha256').update(txt).digest('hex') : null;
  }

  /** Check the configured artifact tree without traversing any symlinked descendant.
   * Verifies current path ownership/existence, not contents or OS-enforced worker isolation. */
  verifyOwnedArtifact(relPath: string, owner: ArtifactOwner): boolean {
    if (!isOwnedArtifactPath(relPath,owner)) return false;
    const root = path.resolve(this.artifactsDir);
    const candidate = path.resolve(path.dirname(this.dbPath),relPath);
    const relative = path.relative(root,candidate);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..'+path.sep)) return false;
    try {
      const rootStat = fs.lstatSync(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
      let current = root;
      const parts = relative.split(path.sep);
      for (let i = 0; i < parts.length; i++) {
        current = path.join(current,parts[i]);
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink() || (i < parts.length-1 ? !st.isDirectory() : !st.isFile() || st.nlink !== 1 || st.size <= 0)) return false;
      }
      const canonical=fs.realpathSync(candidate);
      return !isDiagnosticArtifact(canonical) && canonical === path.join(fs.realpathSync(root),relative);
    } catch { return false; }
  }

  inspectArtifact(relPath: string): ArtifactInspectResult | null {
    const candidate = canonicalReadPath(this.dbPath, this.artifactsDir, relPath);
    if (!candidate) return null;
    const st = fs.statSync(candidate);
    if (!st.isFile()) return null;
    const buf = fs.readFileSync(candidate);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const ext = path.extname(candidate).toLowerCase();
    if (buf.length === 0) return { exists: true, sizeBytes: 0, sha256, kind: 'other', validMedia: false, reason: '产物文件为空' };
    if (['.mp4', '.m4v', '.mov', '.webm'].includes(ext)) {
      const check = validateVideoMedia(candidate, buf, ext);
      return { exists: true, sizeBytes: buf.length, sha256, kind: 'video', validMedia: check.valid, ...(check.reason ? { reason: check.reason } : {}) };
    }
    if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      const valid = ext === '.png'
        ? buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        : ext === '.webp'
          ? buf.length >= 16 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
          : buf.length >= 16 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      return { exists: true, sizeBytes: buf.length, sha256, kind: 'image', validMedia: valid, ...(!valid ? { reason: '图片文件头无效' } : {}) };
    }
    if (ext === '.md' || ext === '.txt') {
      return { exists: true, sizeBytes: buf.length, sha256, kind: 'script', validMedia: false };
    }
    return { exists: true, sizeBytes: buf.length, sha256, kind: 'other', validMedia: false, reason: '不支持作为预览媒体格式' };
  }
}

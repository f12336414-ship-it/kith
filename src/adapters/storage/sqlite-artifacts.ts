import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ArtifactListQuery, ArtifactStorePort, ScopedArtifactInfo } from '../../contracts/ports.js';

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const BINARY_MIME: Record<string, string> = {
  ...IMAGE_MIME,
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
  '.pdf': 'application/pdf',
};
const DOC_EXTS = new Set(['.md', '.txt', '.json', '.log', '.csv', '.yml', '.yaml', '.html']);

function offloadArtifactFile(
  dbPath: string,
  artifactsDir: string,
  taskOrSessionId: string,
  filename: string,
  content: string | Uint8Array
): string {
  const month = new Date().toISOString().slice(0, 7);
  const dir = path.join(artifactsDir, month, taskOrSessionId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const baseName = path.basename(filename).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_') || 'artifact';
  const fullPath = path.join(dir, baseName);
  if (typeof content === 'string') fs.writeFileSync(fullPath, content, 'utf8');
  else fs.writeFileSync(fullPath, content);
  return path.relative(path.dirname(dbPath), fullPath).split(path.sep).join('/');
}

function readArtifactFile(dbPath: string, artifactsDir: string, relPath: string): string | null {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const candidate = path.resolve(path.dirname(dbPath), cleaned);
  const root = path.resolve(artifactsDir);
  if (!candidate.startsWith(root + path.sep) && candidate !== root) return null;
  if (!fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) return null;
  return fs.readFileSync(candidate, 'utf8');
}

function readArtifactBinaryFile(
  dbPath: string,
  artifactsDir: string,
  relPath: string
): { contentType: string; data: Buffer } | null {
  const candidate = path.resolve(path.dirname(dbPath), relPath.replace(/\\/g, '/').replace(/^\/+/, ''));
  const root = path.resolve(artifactsDir);
  if (!candidate.startsWith(root + path.sep) || !fs.existsSync(candidate)) return null;
  const st = fs.statSync(candidate);
  const mime = st.isFile() && st.size <= 10 * 1024 * 1024 ? BINARY_MIME[path.extname(candidate).toLowerCase()] : undefined;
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
    const st = fs.statSync(fullPath);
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
      kind: IMAGE_MIME[ext] ? 'image' : DOC_EXTS.has(ext) ? 'doc' : 'file',
    });
  };

  const scanDir = (dir: string, depth: number) => {
    if (depth > 2 || !fs.existsSync(dir)) return;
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

  readArtifact(relPath: string): string | null {
    return readArtifactFile(this.dbPath, this.artifactsDir, relPath);
  }

  readArtifactBinary(relPath: string): { contentType: string; data: Buffer } | null {
    return readArtifactBinaryFile(this.dbPath, this.artifactsDir, relPath);
  }

  listScopedArtifacts(query: ArtifactListQuery): ScopedArtifactInfo[] {
    return listScopedArtifactFiles(this.dbPath, this.artifactsDir, query);
  }
}

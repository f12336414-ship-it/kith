import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export function offloadArtifactFile(
  dbPath: string,
  artifactsDir: string,
  taskOrSessionId: string,
  filename: string,
  content: string
): string {
  const month = new Date().toISOString().slice(0, 7);
  const dir = path.join(artifactsDir, month, taskOrSessionId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const fullPath = path.join(dir, path.basename(filename));
  fs.writeFileSync(fullPath, content, 'utf8');
  return path.relative(path.dirname(dbPath), fullPath).split(path.sep).join('/');
}

export function readArtifactFile(dbPath: string, artifactsDir: string, relPath: string): string | null {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const candidate = path.resolve(path.dirname(dbPath), cleaned);
  const root = path.resolve(artifactsDir);
  if (!candidate.startsWith(root + path.sep) && candidate !== root) return null;
  if (!fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) return null;
  return fs.readFileSync(candidate, 'utf8');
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

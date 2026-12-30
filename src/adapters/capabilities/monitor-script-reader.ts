import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createMonitorScriptReader(workspaceDir: string) {
  const toolsDir = path.resolve(workspaceDir, 'tools');
  return (relPath: string): { content: string; sha256: string } | null => {
    const abs = path.resolve(toolsDir, relPath);
    const rel = path.relative(toolsDir, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    try {
      const content = fs.readFileSync(abs, 'utf8');
      const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
      return { content, sha256 };
    } catch {
      return null;
    }
  };
}

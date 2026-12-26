import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KITH_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function resolveMemoryServiceRoot() {
  const candidates = [
    process.env.KITH_MEMORY_SERVICE_ROOT?.trim(),
    path.resolve(KITH_ROOT, '..', 'kith-memory-service'),
    path.join(os.homedir(), 'project', 'kith-memory-service'),
  ].filter(Boolean);

  for (const cand of candidates) {
    if (fs.existsSync(path.join(cand, 'dist', 'daemon.js'))) {
      return cand;
    }
  }
  throw new Error(
    `Standalone kith-memory-service dist/ not found. Checked: ${candidates.join(', ')}. ` +
      'Set KITH_MEMORY_SERVICE_ROOT or build kith-memory-service first.'
  );
}

export function resolveMemoryServicePath(relPath) {
  return path.join(resolveMemoryServiceRoot(), relPath);
}

export function resolveMemoryServiceDist(relPath) {
  return pathToFileURL(path.join(resolveMemoryServiceRoot(), 'dist', relPath)).href;
}

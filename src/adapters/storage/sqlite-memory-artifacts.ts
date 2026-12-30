import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryArtifactCategory, MemoryOutboxArtifactRef } from '../../contracts/memory-service-ports.js';

const EPHEMERAL_RE = /(?:^|[\s._/-])(?:qr|qrcode|login|captcha|screenshot)(?:[\s._/-]|$)/i;
const ARTIFACT_LINK_RE = /\/api\/artifacts\?[^)\s"']*path=([^&\s)"'#]+)/gi;
const EXT_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.pdf': 'application/pdf', '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json',
  '.csv': 'text/csv', '.log': 'text/plain',
};

export function classifyArtifactCategory(relPath: string, hint: 'user_attachment' | 'deliverable' = 'deliverable'): MemoryArtifactCategory {
  const norm = relPath.replace(/\\/g, '/');
  return EPHEMERAL_RE.test(norm) || EPHEMERAL_RE.test(path.basename(norm)) ? 'ephemeral_ui' : hint;
}

function safeResolveWorkspaceFile(workspaceDir: string, rawRelPath: string): { abs: string; rel: string } | null {
  try {
    const cleaned = decodeURIComponent(rawRelPath).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('\0') || path.isAbsolute(cleaned)) return null;
    const rootAbs = path.resolve(workspaceDir);
    if (!fs.existsSync(rootAbs) || fs.lstatSync(rootAbs).isSymbolicLink()) return null;
    const candidate = path.resolve(rootAbs, cleaned);
    if (!candidate.startsWith(rootAbs + path.sep)) return null;
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return null;
    const rootReal = fs.realpathSync(rootAbs);
    const fileReal = fs.realpathSync(candidate);
    const relReal = path.relative(rootReal, fileReal);
    if (path.isAbsolute(relReal) || relReal === '..' || relReal.startsWith('..' + path.sep)) return null;
    return { abs: fileReal, rel: relReal.split(path.sep).join('/') };
  } catch {
    return null;
  }
}

export function extractArtifactRefs(
  workspaceDir: string | undefined,
  opts: { artifactPath?: string; text?: string; defaultCategory?: 'user_attachment' | 'deliverable' }
): MemoryOutboxArtifactRef[] {
  if (!workspaceDir) return [];
  const candidates = new Set<string>();
  if (opts.artifactPath?.trim()) candidates.add(opts.artifactPath.trim());
  if (opts.text) {
    ARTIFACT_LINK_RE.lastIndex = 0;
    for (let m: RegExpExecArray | null; (m = ARTIFACT_LINK_RE.exec(opts.text)) !== null;) {
      if (m[1]) candidates.add(m[1]);
    }
  }
  const refs: MemoryOutboxArtifactRef[] = [];
  const seenDigests = new Set<string>();
  for (const raw of candidates) {
    const category = classifyArtifactCategory(raw, opts.defaultCategory ?? 'deliverable');
    if (category === 'ephemeral_ui') continue;
    const resolved = safeResolveWorkspaceFile(workspaceDir, raw);
    if (!resolved || classifyArtifactCategory(resolved.rel, category) === 'ephemeral_ui') continue;
    try {
      const st = fs.statSync(resolved.abs);
      const mediaType = EXT_MIME[path.extname(resolved.abs).toLowerCase()] ?? 'application/octet-stream';
      const maxBytes = mediaType.startsWith('video/') ? 100 * 1024 * 1024 : 10 * 1024 * 1024;
      if (st.size > maxBytes) continue;
      const data = fs.readFileSync(resolved.abs);
      const digest = createHash('sha256').update(data).digest('hex');
      if (seenDigests.has(digest)) continue;
      seenDigests.add(digest);
      refs.push({ relPath: resolved.rel, digest, bytes: data.byteLength, mediaType, filename: path.basename(resolved.rel), category });
    } catch {}
  }
  return refs;
}

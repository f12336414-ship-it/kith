import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryCoreStore } from './store.js';

export const EPHEMERAL_UI_RE = /(?:qr|login|captcha|screenshot)/i;
const API_ARTIFACT_RE = /\/api\/artifacts\?[^\s)"'>]*?path=([^&\s)\]}>"'`“”‘’\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]+)/gi;
const WORKSPACE_ARTIFACT_RE = /(?:^|[\s([{`"'=:>（【《“‘，。、；：！？])(artifacts\/[^\s)\]}>"'`<>,;“”‘’\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]+)/gi;

export interface ImporterGaps {
  missingFiles: Array<{ path: string; sourceEventId: string }>;
  missingColumns: Array<{ db: string; table: string; column: string }>;
  missingTables: Array<{ db: string; table: string }>;
  rejectedPaths: Array<{ path: string; reason: string; sourceEventId: string }>;
}

export function stripYamlFrontmatter(content: string): { body: string; stripped: boolean } {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(content);
  if (!m) return { body: content, stripped: false };
  return { body: content.slice(m[0].length), stripped: true };
}

function normalizeArtifactRef(raw: string): string | null {
  const cleaned = raw.replace(/[.,;:!?]+$/, '');
  if (!cleaned || cleaned.includes('*') || cleaned.includes('?') || cleaned.endsWith('/')) return null;
  return cleaned;
}

export function extractAttachmentRefs(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(API_ARTIFACT_RE)) {
    let decoded = m[1];
    try { decoded = decodeURIComponent(m[1]); } catch { /* keep raw */ }
    const cleaned = normalizeArtifactRef(decoded);
    if (cleaned) found.add(cleaned);
  }
  for (const m of text.matchAll(WORKSPACE_ARTIFACT_RE)) {
    const cleaned = normalizeArtifactRef(m[1]);
    if (cleaned) found.add(cleaned);
  }
  return [...found];
}

export function guessMediaType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.gif': 'image/gif', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
    '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json',
    '.csv': 'text/csv', '.html': 'text/html', '.mp4': 'video/mp4', '.webm': 'video/webm',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.zip': 'application/zip',
  };
  return map[ext] ?? 'application/octet-stream';
}

export function safeResolveContainedFile(
  workspaceRoot: string,
  rawRef: string
): { ok: true; fullPath: string; relPath: string } | { ok: false; reason: 'invalid' | 'outside' | 'symlink' | 'missing' | 'not_file' } {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.includes('\0')) return { ok: false, reason: 'invalid' };
  const resolvedRoot = path.resolve(workspaceRoot);
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedRoot, trimmed);
  const rel = path.relative(resolvedRoot, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, reason: 'outside' };

  let rootReal: string;
  try { rootReal = fs.realpathSync(resolvedRoot); } catch { return { ok: false, reason: 'missing' }; }

  // Walk every segment from root using lstatSync to reject symlinks before following them.
  const segments = rel.split(path.sep).filter(Boolean);
  let cur = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    let lst: fs.Stats;
    try { lst = fs.lstatSync(cur); } catch { return { ok: false, reason: 'missing' }; }
    if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (i === segments.length - 1 && !lst.isFile()) return { ok: false, reason: 'not_file' };
  }

  return { ok: true, fullPath: cur, relPath: rel.split(path.sep).join('/') };
}

export function isEphemeralUiArtifact(rawPath: string): boolean {
  return EPHEMERAL_UI_RE.test(rawPath);
}

export function ingestAttachmentRef(opts: {
  workspaceRoot: string;
  rawRef: string;
  sourceEventId: string;
  ownerId: string;
  store: MemoryCoreStore;
  gaps: ImporterGaps;
  category?: 'user_attachment' | 'deliverable';
}): { status: 'imported' | 'ephemeral' | 'missing' | 'rejected'; artifactId?: string } {
  const { workspaceRoot, rawRef, sourceEventId, ownerId, store, gaps } = opts;
  if (isEphemeralUiArtifact(rawRef)) return { status: 'ephemeral' };
  const check = safeResolveContainedFile(workspaceRoot, rawRef);
  if (!check.ok) {
    if (check.reason === 'missing') gaps.missingFiles.push({ path: rawRef, sourceEventId });
    else gaps.rejectedPaths.push({ path: rawRef, reason: check.reason, sourceEventId });
    return { status: check.reason === 'missing' ? 'missing' : 'rejected' };
  }
  if (isEphemeralUiArtifact(check.relPath)) return { status: 'ephemeral' };
  const data = fs.readFileSync(check.fullPath);
  const digest = createHash('sha256').update(data).digest('hex');
  store.blobs.putBuffer(digest, data);
  const category = opts.category ?? (check.relPath.startsWith('artifacts/missions/') ? 'deliverable' : 'user_attachment');
  const art = store.registerArtifact(ownerId, {
    digest,
    bytes: data.byteLength,
    mediaType: guessMediaType(check.fullPath),
    filename: path.basename(check.fullPath),
    category,
  });
  return { status: 'imported', artifactId: art.artifactId };
}

export interface ScannedDoc {
  sourceEventId: string;
  relPath: string;
  slug?: string;
  body: string;
  occurredAt: string;
  frontmatterStripped: boolean;
}

export function scanKithMarkdownDocs(workspaceRoot: string): ScannedDoc[] {
  const docs: ScannedDoc[] = [];
  const fixed: Array<{ rel: string; key: string }> = [
    { rel: path.join('memory', 'core.md'), key: 'doc:core.md' },
    { rel: path.join('memory', 'inbox.md'), key: 'doc:inbox.md' },
  ];
  for (const item of fixed) {
    const check = safeResolveContainedFile(workspaceRoot, item.rel);
    if (!check.ok) continue;
    const raw = fs.readFileSync(check.fullPath, 'utf8');
    const st = fs.statSync(check.fullPath);
    const { body, stripped } = stripYamlFrontmatter(raw);
    docs.push({
      sourceEventId: item.key, relPath: check.relPath, body: body.trim(),
      occurredAt: st.mtime.toISOString(), frontmatterStripped: stripped,
    });
  }
  const projDir = path.join(path.resolve(workspaceRoot), 'memory', 'projects');
  if (fs.existsSync(projDir) && fs.lstatSync(projDir).isDirectory()) {
    for (const file of fs.readdirSync(projDir).sort()) {
      if (!file.endsWith('.md')) continue;
      const slug = file.slice(0, -3);
      const rel = path.join('memory', 'projects', file);
      const check = safeResolveContainedFile(workspaceRoot, rel);
      if (!check.ok) continue;
      const raw = fs.readFileSync(check.fullPath, 'utf8');
      const st = fs.statSync(check.fullPath);
      const { body, stripped } = stripYamlFrontmatter(raw);
      docs.push({
        sourceEventId: `doc:project:${slug}`, relPath: check.relPath, slug,
        body: body.trim(), occurredAt: st.mtime.toISOString(), frontmatterStripped: stripped,
      });
    }
  }
  return docs;
}

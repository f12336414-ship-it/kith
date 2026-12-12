import fs from 'node:fs';
import path from 'node:path';
import type { SqliteArtifactStore } from './sqlite-artifacts.js';
import { canonicalPath } from './canonical-path.js';

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const API_IMG_RE = /(!?)\[([^\]]*)\]\((\/api\/artifacts\?path=([^)&\s]+)(?:&[^)\s]*)?)\)/g;
const LOCAL_IMG_RE = /!?\[([^\]]*)\]\((file:\/\/\/[^\s)]+|\/[^\s)]+|[a-zA-Z]:[\\/][^\s)]+|(?:artifacts|sandbox|auth-profiles)[\\/][^\s)]+)\)/gi;
const BRAIN_REL_RE = /^auth-profiles\/[^/]+\/[^/]+\/\.gemini\/antigravity-cli\/brain\//;

function decodeSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function resolveLocalImagePath(rawUrl: string, workspaceDir: string): string | null {
  let target = rawUrl.trim();
  if (/^file:\/\//i.test(target)) {
    target = decodeSafe(target.replace(/^file:\/\//i, ''));
    if (/^\/[a-zA-Z]:/.test(target)) target = target.slice(1);
  } else {
    target = decodeSafe(target);
  }
  if (!target || /[\0\r\n]/.test(target)) return null;
  const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(workspaceDir, target);
  if (!ALLOWED_IMAGE_EXTS.has(path.extname(resolved).toLowerCase())) return null;
  return resolved;
}

function isRegularSingleFile(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_INLINE_IMAGE_BYTES) {
      return null;
    }
    return st;
  } catch {
    return null;
  }
}

function toArtifactUrl(alt: string, relPath: string): string {
  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return `![${alt}](/api/artifacts?path=${encodeURIComponent(cleanRel)}&raw=1)`;
}

export function rewriteInlineImageLinks(
  text: string,
  ctx: { workspaceDir: string; artifacts: Pick<SqliteArtifactStore, 'offloadArtifactBinary'>; ownerId: string }
): string {
  if (!text) return text;
  const wsCanon = canonicalPath(ctx.workspaceDir);
  const copiedByCanon = new Map<string, string>();

  const stageLocalImage = (alt: string, rawPath: string): string | null => {
    const candidate = resolveLocalImagePath(rawPath, ctx.workspaceDir);
    if (!candidate || !isRegularSingleFile(candidate)) return null;
    let canon: string;
    try {
      canon = canonicalPath(candidate);
    } catch {
      return null;
    }
    if (!isRegularSingleFile(canon)) return null;

    const relFromWs = path.relative(wsCanon, canon);
    if (!relFromWs || path.isAbsolute(relFromWs) || relFromWs === '..' || relFromWs.startsWith('..' + path.sep)) {
      return null;
    }
    const normRel = toPosix(relFromWs);
    if (normRel.startsWith('artifacts/')) {
      return toArtifactUrl(alt, normRel);
    }
    if (!normRel.startsWith('sandbox/') && !BRAIN_REL_RE.test(normRel)) {
      return null;
    }
    let stagedRel = copiedByCanon.get(canon);
    if (!stagedRel) {
      const data = fs.readFileSync(canon);
      stagedRel = ctx.artifacts.offloadArtifactBinary(ctx.ownerId, path.basename(canon), data);
      copiedByCanon.set(canon, stagedRel);
    }
    return toArtifactUrl(alt, stagedRel);
  };

  let out = text.replace(API_IMG_RE, (full, bang, alt, _url, encodedPath) => {
    const decoded = decodeSafe(encodedPath).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!ALLOWED_IMAGE_EXTS.has(path.extname(decoded).toLowerCase())) return full;
    if (bang === '!' && /[&?]raw=1(?:&|$)/.test(full)) return full;
    return toArtifactUrl(alt, decoded);
  });

  out = out.replace(LOCAL_IMG_RE, (full, alt, rawTarget) => {
    if (!ALLOWED_IMAGE_EXTS.has(path.extname(decodeSafe(rawTarget)).toLowerCase())) return full;
    return stageLocalImage(alt, rawTarget) ?? full;
  });

  return out;
}
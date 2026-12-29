import fs from 'node:fs';
import path from 'node:path';
import { validateHttpUrl } from './browser-launch-config.js';
import { resolveBrowserWsUrl } from './cdp-profile.js';
import { CdpSessionClient } from './cdp-session.js';
import { hideProfileWindow } from './mac-background.js';

export interface CdpPageTarget {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

export interface EvalResponse {
  result?: { value?: unknown; objectId?: string; description?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

const FORBIDDEN_UPLOAD_ROOTS = new Set([
  'config', 'auth-profiles', 'browser-profile', 'browser-profiles', 'web-admin',
  '.git', 'archive', 'channels', 'secrets.env', 'kith.db', 'kith.db-wal', 'kith.db-shm',
  'kith.db.permissions', 'kith.db.permissions-wal', 'kith.db.permissions-shm',
]);
const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg']);
const SAFE_ARTIFACT_REL_RE = /^[\p{L}\p{N}._/\- ]+$/u;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function assertSafeNavigationUrl(rawUrl: string, allowLoopbackForTest = false): string {
  const safe = validateHttpUrl(rawUrl);
  if (allowLoopbackForTest) return safe;
  const host = new URL(safe).hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (
    host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' ||
    host === '::1' || host === '::' || /^127\./.test(host) ||
    /^169\.254\./.test(host) || /^::ffff:127\./.test(host)
  ) {
    throw new Error(`Blocked navigation to local or link-local host: ${host}`);
  }
  return safe;
}

function insideDir(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function resolveArtifactSavePath(
  workspaceDir: string | undefined,
  rawPath: string
): { absPath: string; relPath: string } {
  if (!workspaceDir) throw new Error('KITH_WORKSPACE_DIR is required to save screenshots.');
  const stripped = rawPath.trim().replace(/\\/g, '/').replace(/^(?:workspace\/)?artifacts\/+/i, '');
  if (!stripped || stripped.startsWith('/') || stripped.startsWith('~') || !SAFE_ARTIFACT_REL_RE.test(stripped)) {
    throw new Error(`Invalid screenshot path: ${rawPath}`);
  }
  const ext = path.extname(stripped).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext)) throw new Error('Screenshot path must end in .png, .jpg, or .jpeg.');
  const artifactsRoot = path.resolve(workspaceDir, 'artifacts');
  const absPath = path.resolve(artifactsRoot, stripped);
  if (absPath === artifactsRoot || !insideDir(absPath, artifactsRoot)) {
    throw new Error('Screenshot path must stay inside workspace/artifacts/.');
  }
  fs.mkdirSync(artifactsRoot, { recursive: true });
  const realRoot = fs.realpathSync(artifactsRoot);
  let ancestor = path.dirname(absPath);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!insideDir(fs.realpathSync(ancestor), realRoot)) {
    throw new Error('Screenshot path escapes workspace/artifacts/ via symlink.');
  }
  return { absPath, relPath: path.relative(artifactsRoot, absPath).split(path.sep).join('/') };
}

export function resolveUploadFilePath(workspaceDir: string | undefined, rawPath: string): string {
  if (!workspaceDir) throw new Error('KITH_WORKSPACE_DIR is required for file uploads.');
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith('~')) throw new Error(`Disallowed upload path: ${rawPath}`);
  const root = path.resolve(workspaceDir);
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(root, trimmed);
  const checkInside = (target: string, base: string) => {
    const rel = path.relative(base, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Upload path outside workspace: ${rawPath}`);
    }
    const top = rel.split(/[\\/]/)[0]?.toLowerCase() ?? '';
    if (!top || FORBIDDEN_UPLOAD_ROOTS.has(top)) {
      throw new Error(`Upload from protected path denied: ${top}`);
    }
  };
  checkInside(resolved, root);
  const actual = fs.realpathSync(resolved);
  checkInside(actual, fs.realpathSync(root));
  if (!fs.statSync(actual).isFile()) throw new Error(`Upload path is not a regular file: ${rawPath}`);
  return actual;
}

export async function fetchCdpTargets(cdpUrl: string): Promise<CdpPageTarget[]> {
  const res = await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`CDP endpoint unavailable (${res.status}): ${cdpUrl}`);
  const list = (await res.json()) as CdpPageTarget[];
  return list.filter((t) => t.type === 'page' && Boolean(t.webSocketDebuggerUrl) && !(t.url || '').startsWith('devtools://'));
}

export async function hideWindowBestEffort(cdpUrl: string, profileDir?: string): Promise<void> {
  if (!profileDir) return;
  try {
    const port = Number(new URL(cdpUrl).port || 9222);
    await hideProfileWindow(profileDir, port);
  } catch {}
}

export async function createBackgroundCdpTab(cdpUrl: string, url: string, profileDir?: string): Promise<string> {
  let targetId = '';
  try {
    const verRes = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(3000) });
    const wsUrl = verRes.ok ? await resolveBrowserWsUrl(verRes) : null;
    if (wsUrl) {
      const browserCdp = await CdpSessionClient.connect(wsUrl);
      try {
        const created = (await browserCdp.send('Target.createTarget', { url, background: true }, 5000)) as { targetId?: string };
        if (created?.targetId) targetId = created.targetId;
      } finally {
        browserCdp.close();
      }
    }
  } catch {}
  if (!targetId) {
    const endpoint = `${cdpUrl}/json/new?${encodeURIComponent(url)}`;
    let res = await fetch(endpoint, { method: 'PUT', signal: AbortSignal.timeout(4000) });
    if (res.status === 405) res = await fetch(endpoint, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error('Failed to open a new browser tab via CDP.');
    const tab = (await res.json()) as { id?: string };
    if (!tab?.id) throw new Error('CDP did not return a targetId for the new tab.');
    targetId = tab.id;
  }
  await hideWindowBestEffort(cdpUrl, profileDir);
  return targetId;
}

export async function evalCdpValue<T>(
  cdp: Pick<CdpSessionClient,'send'>,
  expression: string,
  timeoutMs = 10_000,
  awaitPromise = false
): Promise<T> {
  const res = (await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, timeoutMs)) as EvalResponse;
  if (res?.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Page evaluation failed.');
  }
  return res?.result?.value as T;
}

export async function readCdpMeta(cdp: Pick<CdpSessionClient,'send'>, targetId: string) {
  try {
    const meta = await evalCdpValue<{ url: string; title: string }>(
      cdp,
      '({ url: location.href, title: document.title || "" })',
      3000
    );
    return { tabId: targetId, url: meta?.url ?? '', title: meta?.title ?? '' };
  } catch {
    return { tabId: targetId, url: '', title: '' };
  }
}

export async function waitForCdpReady(cdp: Pick<CdpSessionClient,'send'>, waitMs: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      if ((await evalCdpValue<string>(cdp, 'document.readyState', 2000)) === 'complete') break;
    } catch {}
    await sleep(150);
  }
  const extra = Math.min(Math.max(0, waitMs), 15_000);
  if (extra > 0) await sleep(extra);
}

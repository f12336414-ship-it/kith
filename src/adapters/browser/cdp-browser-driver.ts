import fs from 'node:fs';
import path from 'node:path';
import {
  assertSafeNavigationUrl, createBackgroundCdpTab, evalCdpValue, fetchCdpTargets,
  hideWindowBestEffort, readCdpMeta, resolveArtifactSavePath, resolveUploadFilePath,
  sleep, waitForCdpReady, type CdpPageTarget, type EvalResponse,
} from './cdp-browser-guards.js';
import {
  buildCheckConditionScript, buildExtractScript, buildGetStateScript,
  buildResolveElementScript, buildScrollScript, buildSelectOptionScript, buildWrapEvalScript,
} from './cdp-browser-scripts.js';
import { CdpSessionClient, dispatchCdpAction } from './cdp-session.js';

export { assertSafeNavigationUrl } from './cdp-browser-guards.js';

export interface CdpBrowserDriverOptions {
  cdpUrl: string;
  workspaceDir?: string;
  profileDir?: string;
  allowLoopbackForTest?: boolean;
}

export class CdpBrowserDriver {
  private readonly cdpUrl: string;
  private readonly workspaceDir?: string;
  private readonly profileDir?: string;
  private readonly allowLoopback: boolean;
  private activeTargetId: string | null = null;
  private readonly ownedTargetIds = new Set<string>();

  constructor(opts: CdpBrowserDriverOptions) {
    this.cdpUrl = opts.cdpUrl.trim().replace(/\/+$/, '');
    this.workspaceDir = opts.workspaceDir ? path.resolve(opts.workspaceDir) : undefined;
    this.profileDir = opts.profileDir ? path.resolve(opts.profileDir) : undefined;
    this.allowLoopback = Boolean(opts.allowLoopbackForTest);
  }

  private async openBackground(url: string): Promise<string> {
    const id = await createBackgroundCdpTab(this.cdpUrl, url, this.profileDir);
    this.ownedTargetIds.add(id);
    this.activeTargetId = id;
    return id;
  }

  private async ensureTarget(preferredUrl?: string): Promise<CdpPageTarget> {
    const tabs = await fetchCdpTargets(this.cdpUrl);
    if (this.activeTargetId) {
      const match = tabs.find((t) => t.id === this.activeTargetId);
      if (match) return match;
      this.activeTargetId = null;
    }
    if (preferredUrl) {
      const id = await this.openBackground(preferredUrl);
      const created = (await fetchCdpTargets(this.cdpUrl)).find((t) => t.id === id);
      if (created) return created;
    }
    const chosen = tabs.find((t) => t.url && t.url !== 'about:blank') ?? tabs[0];
    if (chosen) { this.activeTargetId = chosen.id; return chosen; }
    const id = await this.openBackground('about:blank');
    const created = (await fetchCdpTargets(this.cdpUrl)).find((t) => t.id === id);
    if (!created) throw new Error('Created browser tab could not be attached.');
    return created;
  }

  private async withPage<T>(fn: (cdp: CdpSessionClient, target: CdpPageTarget) => Promise<T>, preferredUrl?: string): Promise<T> {
    const target = await this.ensureTarget(preferredUrl);
    const cdp = await CdpSessionClient.connect(target.webSocketDebuggerUrl!);
    try { return await fn(cdp, target); }
    finally { cdp.close(); }
  }

  async listTabs() {
    const tabs = await fetchCdpTargets(this.cdpUrl);
    return { tabs: tabs.map((t, index) => ({ index, id: t.id, title: t.title || '', url: t.url || '', active: t.id === this.activeTargetId })) };
  }

  async newTab(url?: string) {
    const safeUrl = url?.trim() ? assertSafeNavigationUrl(url, this.allowLoopback) : 'about:blank';
    const id = await this.openBackground(safeUrl);
    if (safeUrl === 'about:blank') return { tabId: id, url: safeUrl, title: '' };
    return this.withPage(async (cdp) => { await waitForCdpReady(cdp, 800); return readCdpMeta(cdp, id); });
  }

  async selectTab(targetId?: string, index?: number) {
    const tabs = await fetchCdpTargets(this.cdpUrl);
    const target = targetId ? tabs.find((t) => t.id === targetId) : index !== undefined ? tabs[index] : undefined;
    if (!target) throw new Error('Requested tab was not found.');
    this.activeTargetId = target.id;
    return { tabId: target.id, url: target.url || '', title: target.title || '' };
  }

  async closeTab(targetId?: string, index?: number) {
    const tabs = await fetchCdpTargets(this.cdpUrl);
    if (tabs.length <= 1) throw new Error('Refusing to close the last remaining browser tab.');
    const target = targetId
      ? tabs.find((t) => t.id === targetId)
      : index !== undefined ? tabs[index] : tabs.find((t) => t.id === this.activeTargetId);
    if (!target) throw new Error('Requested tab was not found.');
    const res = await fetch(`${this.cdpUrl}/json/close/${encodeURIComponent(target.id)}`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error('Failed to close browser tab.');
    this.ownedTargetIds.delete(target.id);
    if (this.activeTargetId === target.id) this.activeTargetId = null;
    return { closed: true, targetId: target.id, remaining: tabs.length - 1 };
  }

  async navigate(url: string, waitMs = 1200) {
    const safeUrl = assertSafeNavigationUrl(url, this.allowLoopback);
    if (!this.activeTargetId || !this.ownedTargetIds.has(this.activeTargetId)) {
      const id = await this.openBackground(safeUrl);
      return this.withPage(async (cdp) => { await waitForCdpReady(cdp, waitMs); return readCdpMeta(cdp, id); });
    }
    return this.withPage(async (cdp, target) => {
      await cdp.send('Page.navigate', { url: safeUrl }, 15_000);
      await waitForCdpReady(cdp, waitMs);
      return readCdpMeta(cdp, target.id);
    }, safeUrl);
  }

  async goBack(waitMs = 800) {
    return this.withPage(async (cdp, target) => {
      await dispatchCdpAction(cdp, { action: 'back' });
      await waitForCdpReady(cdp, waitMs);
      return readCdpMeta(cdp, target.id);
    });
  }

  async getState(maxElements = 100) {
    return this.withPage(async (cdp, target) => ({ tabId: target.id, ...(await evalCdpValue<Record<string, unknown>>(cdp, buildGetStateScript(maxElements), 10_000)) }));
  }

  async extract(opts: { selector?: string; includeLinks?: boolean; maxChars?: number; maxLinks?: number } = {}) {
    const script = buildExtractScript(opts.selector, opts.includeLinks ?? true, opts.maxChars ?? 12_000, opts.maxLinks ?? 80);
    return this.withPage(async (cdp, target) => ({ tabId: target.id, ...(await evalCdpValue<Record<string, unknown>>(cdp, script, 10_000)) }));
  }

  async snapshot(opts: { maxChars?: number; maxElements?: number } = {}) {
    return this.withPage(async (cdp, target) => {
      const content = await evalCdpValue<Record<string, unknown>>(cdp, buildExtractScript(undefined, true, opts.maxChars ?? 10_000, 60), 10_000);
      const state = await evalCdpValue<Record<string, unknown>>(cdp, buildGetStateScript(opts.maxElements ?? 80), 10_000);
      return {
        tabId: target.id, url: state.url, title: state.title, scroll: state.scroll,
        text: content.text, totalChars: content.totalChars, truncated: content.truncated,
        links: content.links, elements: state.elements,
      };
    });
  }

  async scroll(opts: { direction?: 'up' | 'down' | 'top' | 'bottom'; amount?: number; selector?: string } = {}) {
    return this.withPage(async (cdp, target) => {
      const metrics = await evalCdpValue<Record<string, unknown>>(
        cdp, buildScrollScript(opts.direction ?? 'down', opts.amount ?? 600, opts.selector), 8000
      );
      await sleep(250);
      return { tabId: target.id, ...metrics };
    });
  }

  async wait(opts: { ms?: number; selector?: string; text?: string; timeoutMs?: number } = {}) {
    return this.withPage(async (cdp, target) => {
      if (opts.selector || opts.text) {
        const deadline = Date.now() + Math.min(Math.max(200, opts.timeoutMs ?? 10_000), 15_000);
        const script = buildCheckConditionScript(opts.selector, opts.text);
        let matched = false;
        while (Date.now() < deadline) {
          if (await evalCdpValue<boolean>(cdp, script, 3000)) { matched = true; break; }
          await sleep(200);
        }
        return { ok: matched, matched, ...(await readCdpMeta(cdp, target.id)) };
      }
      await sleep(Math.min(Math.max(50, opts.ms ?? 1000), 15_000));
      return { ok: true, matched: true, ...(await readCdpMeta(cdp, target.id)) };
    });
  }

  async screenshot(opts: { fullPage?: boolean; format?: 'jpeg' | 'png'; quality?: number; path?: string } = {}) {
    const format = opts.format ?? 'jpeg';
    const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
    const params: Record<string, unknown> = { format, captureBeyondViewport: Boolean(opts.fullPage) };
    if (format === 'jpeg') params.quality = Math.max(10, Math.min(100, Math.round(opts.quality ?? 70)));
    const savedPath = opts.path ? resolveArtifactSavePath(this.workspaceDir, opts.path) : undefined;
    return this.withPage(async (cdp, target) => {
      const cap = (await cdp.send('Page.captureScreenshot', params, 15_000)) as { data?: string };
      if (!cap?.data) throw new Error('CDP returned empty screenshot data.');
      const meta = await readCdpMeta(cdp, target.id);
      if (savedPath) {
        fs.mkdirSync(path.dirname(savedPath.absPath), { recursive: true });
        fs.writeFileSync(savedPath.absPath, Buffer.from(cap.data, 'base64'));
        return {
          ...meta, mimeType, base64: cap.data, artifactPath: savedPath.relPath,
          markdown: `![screenshot](/api/artifacts?path=${encodeURIComponent(savedPath.relPath)}&raw=1)`,
        };
      }
      return { ...meta, mimeType, base64: cap.data };
    });
  }

  async click(opts: { index?: number; selector?: string; x?: number; y?: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }) {
    const beforeIds = new Set((await fetchCdpTargets(this.cdpUrl)).map((t) => t.id));
    const res = await this.withPage(async (cdp, target) => {
      let cx = opts.x, cy = opts.y;
      if (opts.index !== undefined || opts.selector) {
        const hit = await evalCdpValue<{ found: boolean; x?: number; y?: number; error?: string }>(
          cdp, buildResolveElementScript(opts.index, opts.selector)
        );
        if (!hit?.found || hit.x === undefined || hit.y === undefined) throw new Error(hit?.error || 'Click target not found.');
        cx = hit.x; cy = hit.y;
      }
      if (cx === undefined || cy === undefined) throw new Error('Provide index, selector, or x/y coordinates.');
      await dispatchCdpAction(cdp, { action: 'click', x: cx, y: cy, button: opts.button, clickCount: opts.clickCount });
      await sleep(400);
      return { prevId: target.id };
    });
    const spawned = (await fetchCdpTargets(this.cdpUrl)).find((t) => !beforeIds.has(t.id));
    if (spawned) {
      this.ownedTargetIds.add(spawned.id);
      this.activeTargetId = spawned.id;
      await hideWindowBestEffort(this.cdpUrl, this.profileDir);
      const meta = await this.withPage(async (cdp) => { await waitForCdpReady(cdp, 600); return readCdpMeta(cdp, spawned.id); });
      return { ok: true, ...meta, openedNewTab: true };
    }
    return { ok: true, ...(await this.withPage((cdp) => readCdpMeta(cdp, res.prevId))), openedNewTab: false };
  }

  async type(opts: { index?: number; selector?: string; text: string; clear?: boolean; submit?: boolean }) {
    return this.withPage(async (cdp, target) => {
      if (opts.index !== undefined || opts.selector) {
        const hit = await evalCdpValue<{ found: boolean; x?: number; y?: number; clearedViaDom?: boolean; error?: string }>(
          cdp, buildResolveElementScript(opts.index, opts.selector, true, Boolean(opts.clear))
        );
        if (!hit?.found) throw new Error(hit?.error || 'Type target not found.');
        if (hit.x !== undefined && hit.y !== undefined) await dispatchCdpAction(cdp, { action: 'click', x: hit.x, y: hit.y });
        if (opts.clear && !hit.clearedViaDom) await dispatchCdpAction(cdp, { action: 'key', key: 'Backspace' });
      }
      await cdp.send('Input.insertText', { text: opts.text.slice(0, 20_000) }, 10_000);
      if (opts.submit) { await dispatchCdpAction(cdp, { action: 'key', key: 'Enter' }); await sleep(350); }
      return { ok: true, ...(await readCdpMeta(cdp, target.id)) };
    });
  }

  async pressKey(key: string) {
    return this.withPage(async (cdp) => {
      await dispatchCdpAction(cdp, { action: 'key', key });
      return { ok: true, key };
    });
  }

  async select(opts: { index?: number; selector?: string; value?: string; label?: string }) {
    return this.withPage(async (cdp) => {
      const res = await evalCdpValue<{ ok: boolean; value?: string; label?: string; error?: string }>(
        cdp, buildSelectOptionScript(opts.index, opts.selector, opts.value, opts.label)
      );
      if (!res?.ok) throw new Error(res?.error || 'Failed to select option.');
      return res;
    });
  }

  async upload(opts: { index?: number; selector?: string; filePath?: string; files?: string[] }) {
    const rawList = [...(opts.files ?? []), ...(opts.filePath ? [opts.filePath] : [])];
    if (!rawList.length) throw new Error('Provide filePath or files.');
    const validated = rawList.map((f) => resolveUploadFilePath(this.workspaceDir, f));
    const query = opts.index !== undefined ? `[data-kith-idx="${Math.floor(opts.index)}"]` : (opts.selector ?? 'input[type="file"]');
    return this.withPage(async (cdp) => {
      await cdp.send('DOM.enable');
      const evalRes = (await cdp.send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(query)})` })) as EvalResponse;
      const objectId = evalRes?.result?.objectId;
      if (!objectId) throw new Error(`File input element not found: ${query}`);
      const desc = (await cdp.send('DOM.describeNode', { objectId })) as { node?: { backendNodeId?: number } };
      const backendNodeId = desc?.node?.backendNodeId;
      if (!backendNodeId) throw new Error('Could not resolve backendNodeId for file input.');
      await cdp.send('DOM.setFileInputFiles', { backendNodeId, files: validated }, 10_000);
      return { ok: true, files: validated.length };
    });
  }

  async evaluate(expression: string) {
    return this.withPage(async (cdp) => ({
      ok: true,
      value: await evalCdpValue<unknown>(cdp, buildWrapEvalScript(expression), 15_000, true),
    }));
  }
}

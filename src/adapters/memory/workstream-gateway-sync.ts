import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkstreamGatewaySyncResult, WorkstreamReadinessRecord } from '../../contracts/memory-health-types.js';
import type { MemoryServiceClientPort } from '../../contracts/memory-service-ports.js';
import type { SecretsPort } from '../../contracts/ports.js';
import { resolveMcpGatewayRoot } from './gateway-root-resolver.js';
import {
  checkReadinessRecordForTarget, normalizeEndpointUrl, WorkstreamReadinessStore,
  type WorkstreamReadinessContext, type WorkstreamReadinessTarget,
} from './workstream-readiness-store.js';

const execFileAsync = promisify(execFile);
const EXPECTED_WORK_TOOLS = ['memory_recall', 'memory_source', 'memory_timeline'] as const;
const SECRET_PATTERN = /\b(?:mgw|kms|medge|sk|ghp|xox[abp])_[A-Za-z0-9._-]{6,}\b|Bearer\s+[A-Za-z0-9._-]+/gi;

export interface WorkstreamSyncTarget {
  slug: string;
  workId?: string;
  title?: string;
  status?: string;
}

export interface WorkstreamGatewaySyncDeps {
  rootDir: string;
  workspaceDir: string;
  gatewayRoot?: string;
  gatewayUrl?: string;
  memoryBaseUrl?: string;
  gatewayEnabled?: boolean;
  client: MemoryServiceClientPort;
  secrets: Pick<SecretsPort, 'get'> & { reload?(): void };
  execFileImpl?: (
    file: string,
    args: string[],
    opts: { timeout: number; cwd: string },
  ) => Promise<{ stdout: string; stderr: string }>;
  redact?: (text: string) => string;
}

function defaultRedact(text: string): string {
  return text.replace(SECRET_PATTERN, '[REDACTED]').slice(0, 400);
}

function hasExactWorkTools(tools: readonly string[]): boolean {
  const sorted = [...new Set(tools)].sort();
  return sorted.length === EXPECTED_WORK_TOOLS.length
    && EXPECTED_WORK_TOOLS.every((t, i) => sorted[i] === t);
}

export class WorkstreamGatewaySync {
  private queue: Promise<void> = Promise.resolve();
  private readonly execFn: NonNullable<WorkstreamGatewaySyncDeps['execFileImpl']>;
  private readonly redact: (text: string) => string;
  private readonly readiness: WorkstreamReadinessStore;

  constructor(private readonly deps: WorkstreamGatewaySyncDeps) {
    this.execFn = deps.execFileImpl ?? (async (file, args, opts) => {
      const res = await execFileAsync(file, args, { ...opts, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
      return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
    });
    this.redact = deps.redact ?? defaultRedact;
    this.readiness = new WorkstreamReadinessStore(deps.workspaceDir);
  }

  private resolveGateway() {
    return resolveMcpGatewayRoot({ explicitRoot: this.deps.gatewayRoot, rootDir: this.deps.rootDir });
  }

  private currentContext(): WorkstreamReadinessContext {
    const gatewayEnabled = this.isGatewayEnabled();
    return {
      mode: gatewayEnabled ? 'gateway' : 'direct',
      gatewayUrl: gatewayEnabled ? normalizeEndpointUrl(this.deps.gatewayUrl) : undefined,
      gatewayRoot: gatewayEnabled ? path.resolve(this.resolveGateway().root) : undefined,
      memoryBaseUrl: normalizeEndpointUrl(this.deps.memoryBaseUrl),
    };
  }

  private recordResult(res: WorkstreamGatewaySyncResult): WorkstreamGatewaySyncResult {
    const stamped = { ...this.currentContext(), ...res, checkedAt: res.checkedAt ?? new Date().toISOString() };
    this.readiness.record(stamped);
    return stamped;
  }

  listReadiness(): WorkstreamReadinessRecord[] {
    return this.readiness.list();
  }

  isGatewayEnabled(): boolean {
    return this.deps.gatewayEnabled !== false;
  }

  isRecordReadyForCurrentMode(rec: WorkstreamReadinessRecord | undefined, target?: WorkstreamReadinessTarget): boolean {
    return checkReadinessRecordForTarget(rec, target ?? { slug: rec?.slug ?? '' }, this.currentContext()).ready;
  }

  getUnreadyActiveWorkstreams(activeTargets: readonly (string | WorkstreamReadinessTarget)[]): Array<{ slug: string; state: string }> {
    const bySlug = this.readiness.readAll();
    const ctx = this.currentContext();
    const out: Array<{ slug: string; state: string }> = [];
    for (const entry of activeTargets) {
      const target = typeof entry === 'string' ? { slug: entry } : entry;
      const check = checkReadinessRecordForTarget(bySlug[target.slug], target, ctx);
      if (!check.ready) out.push({ slug: target.slug, state: check.reason });
    }
    return out;
  }

  async retryPending(targets: readonly WorkstreamSyncTarget[]) {
    const bySlug = this.readiness.readAll();
    const ctx = this.currentContext();
    const stale: WorkstreamSyncTarget[] = [];
    const cachedReady: WorkstreamSyncTarget[] = [];
    for (const t of targets) {
      if (t.status && t.status !== 'active') continue;
      if (checkReadinessRecordForTarget(bySlug[t.slug], t, ctx).ready) cachedReady.push(t);
      else stale.push(t);
    }
    if (ctx.mode === 'gateway') {
      for (const t of cachedReady) {
        const probe = await this.verifyRestrictedRead(t);
        if (!probe.ok) {
          this.recordResult(probe);
          stale.push(t);
        }
      }
    }
    if (stale.length === 0) return { ok: true, synced: false, results: [] as WorkstreamGatewaySyncResult[], detail: 'all workstreams verified ready' };
    return this.syncAll(stale);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  syncWorkstream(target: WorkstreamSyncTarget): Promise<WorkstreamGatewaySyncResult> {
    return this.enqueue(() => this.runSingle(target));
  }

  syncAll(targets: readonly WorkstreamSyncTarget[]): Promise<{
    ok: boolean;
    synced: boolean;
    results: WorkstreamGatewaySyncResult[];
    detail: string;
  }> {
    return this.enqueue(async () => {
      const results: WorkstreamGatewaySyncResult[] = [];
      const failedRegister = new Set<string>();
      for (const target of targets) {
        if (target.workId && this.deps.client.registerWork) {
          try {
            await this.deps.client.registerWork({ workId: target.workId, alias: target.slug, title: target.title }, { role: 'sync' });
          } catch (err) {
            failedRegister.add(target.slug);
            results.push(this.recordResult({
              ok: false, state: 'failed', synced: false, verifiedRead: false,
              slug: target.slug, workId: target.workId,
              detail: 'registerWork failed', error: this.redact(err instanceof Error ? err.message : String(err)),
            }));
          }
        }
      }
      const pendingTargets = targets.filter((t) => !failedRegister.has(t.slug));
      if (this.deps.gatewayEnabled === false) {
        for (const target of pendingTargets) {
          results.push(this.recordResult({
            ok: true, state: 'skipped_direct', synced: false, verifiedRead: false,
            slug: target.slug, workId: target.workId, detail: 'gateway mode disabled (direct HTTP)',
          }));
        }
        const allOk = results.every((r) => r.ok);
        return { ok: allOk, synced: false, results, detail: allOk ? 'gateway mode disabled (direct HTTP)' : 'registerWork failed' };
      }
      const resolved = this.resolveGateway();
      if (!resolved.exists) {
        for (const target of pendingTargets) {
          results.push(this.recordResult({
            ok: false, state: 'pending_sync', synced: false, verifiedRead: false,
            slug: target.slug, workId: target.workId,
            detail: 'gateway sync script not found; workstream pending sync',
            error: `missing sync script: ${resolved.scriptPath}`,
          }));
        }
        return { ok: false, synced: false, results, detail: 'gateway sync script not found; workstream(s) pending sync' };
      }
      try {
        await this.execFn('bash', [
          resolved.scriptPath, '--kith-root', this.deps.rootDir, '--kith-workspace', this.deps.workspaceDir, '--reload',
        ], { timeout: 60_000, cwd: resolved.root });
      } catch (err) {
        const msg = this.redact(this.formatExecError(err));
        for (const target of pendingTargets) {
          results.push(this.recordResult({
            ok: false, state: 'failed', synced: false, verifiedRead: false,
            slug: target.slug, workId: target.workId, detail: 'sync-workstreams.sh failed', error: msg,
          }));
        }
        return { ok: false, synced: false, results, detail: `sync-workstreams.sh failed: ${msg}` };
      }
      this.deps.secrets.reload?.();
      for (const target of pendingTargets) {
        if (target.status && target.status !== 'active') {
          results.push(this.recordResult({ ok: true, state: 'ready', synced: true, verifiedRead: false, slug: target.slug, workId: target.workId, detail: `synced (status=${target.status})` }));
          continue;
        }
        results.push(this.recordResult(await this.verifyRestrictedRead(target)));
      }
      const allOk = results.every((r) => r.ok);
      return {
        ok: allOk, synced: true, results,
        detail: allOk ? `synced and verified ${results.length} workstream(s)` : 'one or more workstreams failed verification',
      };
    });
  }

  private async runSingle(target: WorkstreamSyncTarget): Promise<WorkstreamGatewaySyncResult> {
    const { slug, workId, title, status } = target;
    if (workId && this.deps.client.registerWork) {
      try {
        await this.deps.client.registerWork({ workId, alias: slug, title }, { role: 'sync' });
      } catch (err) {
        return this.recordResult({
          ok: false, state: 'failed', synced: false, verifiedRead: false, slug, workId,
          detail: 'registerWork failed', error: this.redact(err instanceof Error ? err.message : String(err)),
        });
      }
    }
    if (this.deps.gatewayEnabled === false) {
      return this.recordResult({
        ok: true, state: 'skipped_direct', synced: false, verifiedRead: false, slug, workId,
        detail: 'gateway mode disabled (direct HTTP)',
      });
    }
    const resolved = this.resolveGateway();
    if (!resolved.exists) {
      return this.recordResult({
        ok: false, state: 'pending_sync', synced: false, verifiedRead: false, slug, workId,
        detail: 'gateway sync script not found; workstream pending sync',
        error: `missing sync script: ${resolved.scriptPath}`,
      });
    }
    try {
      await this.execFn('bash', [
        resolved.scriptPath, '--kith-root', this.deps.rootDir, '--kith-workspace', this.deps.workspaceDir, '--reload',
      ], { timeout: 60_000, cwd: resolved.root });
    } catch (err) {
      return this.recordResult({
        ok: false, state: 'failed', synced: false, verifiedRead: false, slug, workId,
        detail: 'sync-workstreams.sh failed', error: this.redact(this.formatExecError(err)),
      });
    }
    this.deps.secrets.reload?.();
    if (status && status !== 'active') {
      return this.recordResult({ ok: true, state: 'ready', synced: true, verifiedRead: false, slug, workId, detail: `synced (status=${status})` });
    }
    return this.recordResult(await this.verifyRestrictedRead(target));
  }

  private async verifyRestrictedRead(target: WorkstreamSyncTarget): Promise<WorkstreamGatewaySyncResult> {
    const { slug, workId } = target;
    const auth = { role: 'work' as const, workSlug: slug };
    let tools: string[] = [];
    if (this.deps.client.probeMcp) {
      const probe = await this.deps.client.probeMcp(auth, { timeoutMs: 5_000 });
      tools = [...probe.tools].sort();
      if (!probe.ok) {
        return {
          ok: false, state: 'failed', synced: true, verifiedRead: false, slug, workId, tools,
          detail: 'restricted-read MCP probe failed', error: this.redact(probe.error ?? 'probe failed'),
        };
      }
      if (!hasExactWorkTools(tools)) {
        return {
          ok: false, state: 'failed', synced: true, verifiedRead: false, slug, workId, tools,
          detail: `RBAC tool set mismatch: got [${tools.join(', ')}]`,
          error: `expected exact [${EXPECTED_WORK_TOOLS.join(', ')}]`,
        };
      }
    }
    try {
      await this.deps.client.recall({ query: 'workstream-init-probe', workHint: workId, limit: 1 }, auth);
    } catch (err) {
      return {
        ok: false, state: 'failed', synced: true, verifiedRead: false, slug, workId, tools,
        detail: 'restricted-read recall probe failed', error: this.redact(err instanceof Error ? err.message : String(err)),
      };
    }
    return { ok: true, state: 'ready', synced: true, verifiedRead: true, slug, workId, tools, detail: 'synced and restricted-read verified' };
  }

  private formatExecError(err: unknown): string {
    const e = err as { message?: string; stderr?: string; stdout?: string };
    return [e?.message, e?.stderr, e?.stdout].filter(Boolean).join(' | ').trim() || String(err);
  }
}

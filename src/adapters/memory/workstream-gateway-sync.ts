import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkstreamGatewaySyncResult } from '../../contracts/memory-health-types.js';
import type { MemoryServiceClientPort } from '../../contracts/memory-service-ports.js';
import type { SecretsPort } from '../../contracts/ports.js';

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

  constructor(private readonly deps: WorkstreamGatewaySyncDeps) {
    this.execFn = deps.execFileImpl ?? (async (file, args, opts) => {
      const res = await execFileAsync(file, args, { ...opts, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
      return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
    });
    this.redact = deps.redact ?? defaultRedact;
  }

  private resolveScriptPath(): string {
    const gatewayRoot = this.deps.gatewayRoot?.trim()
      || process.env.KITH_MCP_GATEWAY_ROOT?.trim()
      || path.resolve(this.deps.rootDir, '../mcp-gateway');
    return path.join(gatewayRoot, 'scripts', 'sync-workstreams.sh');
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
      for (const target of targets) {
        if (target.workId && this.deps.client.registerWork) {
          try {
            await this.deps.client.registerWork(
              { workId: target.workId, alias: target.slug, title: target.title },
              { role: 'sync' },
            );
          } catch (err) {
            results.push({
              ok: false, synced: false, verifiedRead: false,
              slug: target.slug, workId: target.workId,
              detail: 'registerWork failed', error: this.redact(err instanceof Error ? err.message : String(err)),
            });
          }
        }
      }
      const scriptPath = this.resolveScriptPath();
      if (!fs.existsSync(scriptPath)) {
        return { ok: results.every((r) => r.ok), synced: false, results, detail: 'gateway script not installed (skipped)' };
      }
      try {
        await this.execFn('bash', [
          scriptPath, '--kith-root', this.deps.rootDir, '--kith-workspace', this.deps.workspaceDir, '--reload',
        ], { timeout: 60_000, cwd: path.dirname(path.dirname(scriptPath)) });
      } catch (err) {
        const msg = this.redact(this.formatExecError(err));
        return { ok: false, synced: false, results, detail: `sync-workstreams.sh failed: ${msg}` };
      }
      this.deps.secrets.reload?.();
      const failedRegister = new Set(results.filter((r) => !r.ok).map((r) => r.slug));
      for (const target of targets) {
        if (failedRegister.has(target.slug)) continue;
        if (target.status && target.status !== 'active') {
          results.push({ ok: true, synced: true, verifiedRead: false, slug: target.slug, workId: target.workId, detail: `synced (status=${target.status})` });
          continue;
        }
        results.push(await this.verifyRestrictedRead(target));
      }
      const allOk = results.every((r) => r.ok);
      return {
        ok: allOk,
        synced: true,
        results,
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
        return {
          ok: false, synced: false, verifiedRead: false, slug, workId,
          detail: 'registerWork failed',
          error: this.redact(err instanceof Error ? err.message : String(err)),
        };
      }
    }
    const scriptPath = this.resolveScriptPath();
    if (!fs.existsSync(scriptPath)) {
      return {
        ok: true, synced: false, verifiedRead: false, slug, workId,
        detail: 'gateway script not installed (skipped)',
      };
    }
    try {
      await this.execFn('bash', [
        scriptPath, '--kith-root', this.deps.rootDir, '--kith-workspace', this.deps.workspaceDir, '--reload',
      ], { timeout: 60_000, cwd: path.dirname(path.dirname(scriptPath)) });
    } catch (err) {
      const msg = this.redact(this.formatExecError(err));
      return {
        ok: false, synced: false, verifiedRead: false, slug, workId,
        detail: 'sync-workstreams.sh failed',
        error: msg,
      };
    }
    this.deps.secrets.reload?.();
    if (status && status !== 'active') {
      return { ok: true, synced: true, verifiedRead: false, slug, workId, detail: `synced (status=${status})` };
    }
    return this.verifyRestrictedRead(target);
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
          ok: false, synced: true, verifiedRead: false, slug, workId, tools,
          detail: 'restricted-read MCP probe failed',
          error: this.redact(probe.error ?? 'probe failed'),
        };
      }
      if (!hasExactWorkTools(tools)) {
        return {
          ok: false, synced: true, verifiedRead: false, slug, workId, tools,
          detail: `RBAC tool set mismatch: got [${tools.join(', ')}]`,
          error: `expected exact [${EXPECTED_WORK_TOOLS.join(', ')}]`,
        };
      }
    }
    try {
      await this.deps.client.recall(
        { query: 'workstream-init-probe', workHint: workId, limit: 1 },
        auth,
      );
    } catch (err) {
      return {
        ok: false, synced: true, verifiedRead: false, slug, workId, tools,
        detail: 'restricted-read recall probe failed',
        error: this.redact(err instanceof Error ? err.message : String(err)),
      };
    }
    return {
      ok: true, synced: true, verifiedRead: true, slug, workId, tools,
      detail: 'synced and restricted-read verified',
    };
  }

  private formatExecError(err: unknown): string {
    const e = err as { message?: string; stderr?: string; stdout?: string };
    return [e?.message, e?.stderr, e?.stdout].filter(Boolean).join(' | ').trim() || String(err);
  }
}

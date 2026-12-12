import { createHash } from 'node:crypto';
import path from 'node:path';
import type { EmailPort } from '../contracts/email-types.js';
import type { ProactiveRepo, SandboxPort, WorkstreamMetaRow } from '../contracts/ports.js';
import { redactSecrets } from '../kernel/dlp.js';
import { isBuiltinEmailMonitor, runBuiltinEmailMonitor } from './builtin-email-monitor.js';
import { extractMonitorJsonError, parseMonitorOutput, resolveMonitorCommand } from './workstream-protocol.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export type MonitorTarget = WorkstreamMetaRow & { isRunning: boolean };

export interface WorkstreamMonitorRunnerDeps {
  workspaceDir: string;
  sandbox: SandboxPort;
  proactiveRepo: ProactiveRepo;
  email?: EmailPort;
  listMonitorTargets: () => MonitorTarget[];
  onTrigger: (slug: string, summary: string, data?: unknown) => boolean;
  onDirectNotify?: (slug: string, title: string, body: string) => void;
  onMonitorTick?: (slug: string, info: { script: string; ok: boolean; triggered: boolean; summary: string; durationMs: number; at: string }) => void;
}

export class WorkstreamMonitorRunner {
  private readonly lastMonitorAt = new Map<string, number>();
  private readonly activeMonitors = new Set<string>();

  constructor(private readonly deps: WorkstreamMonitorRunnerDeps) {}

  async tick(nowMs = Date.now()): Promise<number> {
    let triggered = 0;
    for (const ws of this.deps.listMonitorTargets()) {
      const monitor = ws.monitor;
      if (ws.status !== 'active' || ws.autonomy === 'manual' || !monitor) continue;
      if (ws.isRunning || ws.waitFor === 'user' || ws.waitFor === 'circuit_open' || this.activeMonitors.has(ws.slug)) continue;
      if (!isBuiltinEmailMonitor(monitor) && ws.waitFor && ws.waitFor !== 'monitor') continue;
      const last = this.lastMonitorAt.get(ws.slug);
      if (last !== undefined && nowMs - last < (ws.monitorIntervalSec ?? 300) * 1000) continue;

      this.lastMonitorAt.set(ws.slug, nowMs);
      this.activeMonitors.add(ws.slug);
      const startedAt = Date.now();
      const report = (ok: boolean, didTrigger: boolean, summary: string) => {
        this.deps.onMonitorTick?.(ws.slug, {
          script: isBuiltinEmailMonitor(monitor) ? monitor : path.basename(monitor),
          ok, triggered: didTrigger, summary, durationMs: Date.now() - startedAt, at: new Date().toISOString(),
        });
      };
      try {
        const outcome = isBuiltinEmailMonitor(monitor)
          ? await this.pollEmail(ws.slug, monitor)
          : await this.pollScript(ws, monitor);
        if (outcome.didTrigger) triggered += 1;
        report(outcome.ok, outcome.observed, outcome.summary);
      } catch (error) {
        report(false, false, '巡检异常 ' + redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 80));
      } finally {
        this.activeMonitors.delete(ws.slug);
      }
    }
    return triggered;
  }

  private async pollEmail(slug: string, monitor: string) {
    const { email, proactiveRepo, onTrigger, onDirectNotify } = this.deps;
    const outcome = await runBuiltinEmailMonitor(slug, monitor, email, proactiveRepo);
    if (!outcome.triggered) return { ok: outcome.ok, observed: false, didTrigger: false, summary: outcome.summary };

    const notify = () => {
      if (outcome.notifyTitle && outcome.notifyBody && onDirectNotify) {
        onDirectNotify(slug, outcome.notifyTitle, outcome.notifyBody);
        return true;
      }
      return false;
    };
    const wakeWorker = outcome.shouldWakeWorker !== false;
    const accepted = wakeWorker ? onTrigger(slug, outcome.summary, outcome.data) : notify();
    if (accepted) {
      outcome.acknowledge?.();
      if (wakeWorker) notify();
    }
    return {
      ok: outcome.ok, observed: accepted, didTrigger: accepted && wakeWorker,
      summary: accepted ? outcome.summary : outcome.summary + '（待受理，将重试）',
    };
  }

  private async pollScript(ws: MonitorTarget, monitor: string) {
    const idle = { ok: true, observed: false, didTrigger: false };
    const failed = { ...idle, ok: false };
    const resolved = resolveMonitorCommand(monitor);
    if (!resolved) return { ...failed, summary: '巡检脚本路径无效' };

    const workspaceRoot = this.deps.workspaceDir;
    const res = await this.deps.sandbox.exec({
      workspaceRoot,
      workDir: path.join(workspaceRoot, 'sandbox', 'workstreams', ws.slug, 'monitor'),
      command: resolved.command,
      timeoutMs: 15_000,
      allowNetwork: Boolean(ws.monitorNetwork),
      image: resolved.image,
      readOnlyMounts: [
        { hostDir: path.join(workspaceRoot, 'tools'), containerDir: '/work/tools' },
        { hostDir: path.join(workspaceRoot, 'artifacts'), containerDir: '/work/artifacts' },
      ],
    });
    if (res.timedOut || res.exitCode !== 0) {
      const reason = res.timedOut ? '巡检超时' : '巡检退出码 ' + res.exitCode;
      const hint = redactSecrets(res.stderr.trim()).slice(0, 80);
      return { ...failed, summary: hint ? reason + ' · ' + hint : reason };
    }
    const jsonErr = extractMonitorJsonError(res.stdout);
    if (jsonErr) return { ...failed, summary: '巡检脚本报错 ' + redactSecrets(jsonErr) };

    const parsed = parseMonitorOutput(res.stdout, sha256);
    if (!parsed) return { ...idle, summary: '静默巡检完成，暂无新动态' };

    const signalKey = 'wsmon:' + ws.slug;
    if (this.deps.proactiveRepo.getSignalCursor(signalKey) === parsed.cursor) {
      return { ...idle, summary: '静默巡检完成，状态未变更' };
    }
    const didTrigger = this.deps.onTrigger(ws.slug, parsed.summary, parsed.data);
    if (!didTrigger) return { ...idle, summary: '新状态待受理，将重试' };

    this.deps.proactiveRepo.recordSignalIfNew(signalKey, 'monitor', parsed.cursor);
    return { ok: true, observed: true, didTrigger, summary: '巡检触发推进 · ' + parsed.summary };
  }
}

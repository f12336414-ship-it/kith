import { createHash } from 'node:crypto';
import path from 'node:path';
import type { EmailPort } from '../contracts/email-types.js';
import type { ProactiveRepo, SandboxPort, WorkstreamMetaRow } from '../contracts/ports.js';
import { redactSecrets } from '../kernel/dlp.js';
import { isBuiltinEmailMonitor, runBuiltinEmailMonitor } from './builtin-email-monitor.js';
import { extractMonitorJsonError, parseMonitorOutput, resolveMonitorCommand } from './workstream-protocol.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export type MonitorTarget = WorkstreamMetaRow & { isRunning: boolean };

interface PollResult {
  ok: boolean;
  observed: boolean;
  didTrigger: boolean;
  summary: string;
  failedAccounts?: string[];
}

export interface WorkstreamMonitorRunnerDeps {
  workspaceDir: string;
  sandbox: SandboxPort;
  proactiveRepo: ProactiveRepo;
  email?: EmailPort;
  listMonitorTargets: () => MonitorTarget[];
  onTrigger: (slug: string, summary: string, data?: unknown) => boolean;
  onDirectNotify: (slug: string, title: string, body: string) => void;
  onMonitorTick?: (slug: string, info: { script: string; ok: boolean; triggered: boolean; summary: string; durationMs: number; at: string }) => void;
}

export class WorkstreamMonitorRunner {
  private readonly lastMonitorAt = new Map<string, number>();
  private readonly activeMonitors = new Set<string>();
  private readonly pendingHealth = new Map<string, string>();

  constructor(private readonly deps: WorkstreamMonitorRunnerDeps) {}

  // Intervals follow the process clock even when the host adjusts wall time.
  async tick(nowMs = Math.floor(performance.now())): Promise<number> {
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
      const startedAt = performance.now();
      try {
        const outcome = await this.poll(ws, monitor);
        if (outcome.didTrigger) triggered += 1;
        this.reportHealth(ws, monitor, outcome);
        this.deps.onMonitorTick?.(ws.slug, {
          script: isBuiltinEmailMonitor(monitor) ? monitor : path.basename(monitor),
          ok: outcome.ok, triggered: outcome.observed, summary: outcome.summary,
          durationMs: Math.round(performance.now() - startedAt), at: new Date().toISOString(),
        });
      } finally {
        this.activeMonitors.delete(ws.slug);
      }
    }
    return triggered;
  }

  private async poll(ws: MonitorTarget, monitor: string): Promise<PollResult> {
    try {
      return isBuiltinEmailMonitor(monitor) ? await this.pollEmail(ws.slug, monitor) : await this.pollScript(ws, monitor);
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 120);
      return { ok: false, observed: false, didTrigger: false, summary: '巡检异常 ' + detail };
    }
  }

  private reportHealth(ws: MonitorTarget, monitor: string, outcome: PollResult): void {
    // Keep health separate from mail UIDs and script cursors. Changing error text is not a new outage.
    const key = 'monitor-health:' + ws.slug;
    const { proactiveRepo, onDirectNotify } = this.deps;
    let previous = this.pendingHealth.get(key);
    if (previous === undefined) {
      try {
        previous = proactiveRepo.getSignalCursor(key) ?? '';
      } catch {
        console.warn('[kith] Could not read monitor health', ws.slug);
        if (outcome.ok) return;
        previous = '';
      }
    }
    try {
      const prior = new Set(previous.split(','));
      const subjects = outcome.failedAccounts?.length ? outcome.failedAccounts : [''];
      const failed = outcome.ok ? [] : subjects.map(id => sha256(JSON.stringify([monitor, id]))).sort();
      const state = failed.join(',');
      if (previous === state && !this.pendingHealth.has(key)) return;
      const name = ws.title || ws.slug;
      if (outcome.ok && previous !== state) {
        onDirectNotify(ws.slug, '巡检恢复 · ' + name, '最近一次巡检已通过，将继续按计划监控。');
      } else if (failed.some(id => !prior.has(id))) {
        const action = isBuiltinEmailMonitor(monitor)
          ? '请检查邮箱绑定、授权或网络。未成功读取的邮箱会保留同步进度。'
          : '请检查巡检脚本和运行环境。';
        const reason = redactSecrets(outcome.summary).slice(0, 480);
        onDirectNotify(ws.slug, '巡检异常 · ' + name, reason + '\n' + action + '下次巡检将自动重试。');
      }
      this.pendingHealth.set(key, state);
      proactiveRepo.recordSignalIfNew(key, 'monitor-health', state);
      this.pendingHealth.delete(key);
    } catch (error) {
      console.warn('[kith] Could not record monitor health', ws.slug, error instanceof Error ? error.name : 'unknown');
    }
  }

  private async pollEmail(slug: string, monitor: string): Promise<PollResult> {
    const { email, proactiveRepo, onTrigger, onDirectNotify } = this.deps;
    const outcome = await runBuiltinEmailMonitor(slug, monitor, email, proactiveRepo);
    if (!outcome.triggered) {
      return { ok: outcome.ok, observed: false, didTrigger: false, summary: outcome.summary, failedAccounts: outcome.failedAccounts };
    }

    const notify = () => {
      if (outcome.notifyTitle && outcome.notifyBody) {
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
    const summary = outcome.ok ? outcome.summary : '邮箱巡检异常：' + outcome.data?.errors.join('；');
    return {
      ok: outcome.ok, observed: accepted, didTrigger: accepted && wakeWorker, failedAccounts: outcome.failedAccounts,
      summary: accepted ? summary : summary + '（待受理，将重试）',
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
      scopeId: 'ws:' + ws.slug,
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

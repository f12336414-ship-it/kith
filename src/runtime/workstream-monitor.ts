import { createHash } from 'node:crypto';
import path from 'node:path';
import type { EmailPort } from '../contracts/email-types.js';
import type { ProactiveRepo, SandboxPort, WorkstreamMetaRow } from '../contracts/ports.js';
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

  constructor(private readonly deps: WorkstreamMonitorRunnerDeps) {}

  async tick(nowMs = Date.now()): Promise<number> {
    let triggered = 0;
    const toolsDir = path.join(this.deps.workspaceDir, 'tools');
    const artifactsDir = path.join(this.deps.workspaceDir, 'artifacts');

    for (const ws of this.deps.listMonitorTargets()) {
      if (ws.status !== 'active' || ws.autonomy === 'manual' || !ws.monitor) continue;
      if (ws.isRunning || ws.waitFor === 'user' || ws.waitFor === 'circuit_open') continue;
      if (!isBuiltinEmailMonitor(ws.monitor) && ws.waitFor && ws.waitFor !== 'monitor') continue;
      const last = this.lastMonitorAt.get(ws.slug) ?? 0;
      if (nowMs - last < (ws.monitorIntervalSec ?? 300) * 1000) continue;
      this.lastMonitorAt.set(ws.slug, nowMs);

      if (isBuiltinEmailMonitor(ws.monitor)) {
        const startedAt = Date.now();
        const res = await runBuiltinEmailMonitor(ws.slug, ws.monitor, this.deps.email, this.deps.proactiveRepo);
        const durationMs = Date.now() - startedAt;
        const at = new Date(startedAt + durationMs).toISOString();
        if (res.triggered && res.notifyTitle && res.notifyBody) {
          this.deps.onDirectNotify?.(ws.slug, res.notifyTitle, res.notifyBody);
        }
        const didTrigger = res.triggered && res.shouldWakeWorker !== false && this.deps.onTrigger(ws.slug, res.summary, res.data);
        this.deps.onMonitorTick?.(ws.slug, {
          script: ws.monitor,
          ok: res.ok,
          triggered: res.triggered,
          summary: res.summary,
          durationMs,
          at,
        });
        if (didTrigger) triggered += 1;
        continue;
      }

      const resolved = resolveMonitorCommand(ws.monitor);
      if (!resolved) continue;

      const startedAt = Date.now();
      const script = path.basename(ws.monitor);
      try {
        const res = await this.deps.sandbox.exec({
          workDir: this.deps.workspaceDir,
          command: resolved.command,
          timeoutMs: 15_000,
          allowNetwork: Boolean(ws.monitorNetwork),
          image: resolved.image,
          readOnlyMounts: [
            { hostDir: toolsDir, containerDir: '/work/tools' },
            { hostDir: artifactsDir, containerDir: '/work/artifacts' },
          ],
        });
        const durationMs = Date.now() - startedAt;
        const at = new Date(startedAt + durationMs).toISOString();
        if (res.timedOut || res.exitCode !== 0) {
          const reason = res.timedOut ? '巡检超时' : `退出码 ${res.exitCode}`;
          const errHint = res.stderr.trim().slice(0, 80);
          this.deps.onMonitorTick?.(ws.slug, {
            script, ok: false, triggered: false, durationMs, at,
            summary: errHint ? `巡检异常 (${reason})：${errHint}` : `巡检异常 (${reason})`,
          });
          continue;
        }
        const jsonErr = extractMonitorJsonError(res.stdout);
        if (jsonErr) {
          this.deps.onMonitorTick?.(ws.slug, {
            script, ok: false, triggered: false, durationMs, at,
            summary: `巡检脚本报错：${jsonErr}`,
          });
          continue;
        }
        const parsed = parseMonitorOutput(res.stdout, sha256);
        if (!parsed) {
          this.deps.onMonitorTick?.(ws.slug, {
            script, ok: true, triggered: false, durationMs, at,
            summary: '静默巡检完成，暂无新动态',
          });
          continue;
        }
        const isNew = this.deps.proactiveRepo.recordSignalIfNew(`wsmon:${ws.slug}`, 'monitor', parsed.cursor);
        const didTrigger = isNew && this.deps.onTrigger(ws.slug, parsed.summary, parsed.data);
        this.deps.onMonitorTick?.(ws.slug, {
          script, ok: true, triggered: didTrigger, durationMs, at,
          summary: didTrigger ? `巡检触发推进：${parsed.summary}` : '静默巡检完成，状态未变更',
        });
        if (didTrigger) triggered += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.onMonitorTick?.(ws.slug, {
          script, ok: false, triggered: false, durationMs: Date.now() - startedAt, at: new Date().toISOString(),
          summary: `巡检出错：${msg.slice(0, 80)}`,
        });
      }
    }
    return triggered;
  }
}

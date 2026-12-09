import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ProactiveRepo, SandboxPort, WorkstreamMetaRow } from '../contracts/ports.js';
import { parseMonitorOutput, resolveMonitorCommand } from './workstream-protocol.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export type MonitorTarget = WorkstreamMetaRow & { isRunning: boolean };

export interface WorkstreamMonitorRunnerDeps {
  workspaceDir: string;
  sandbox: SandboxPort;
  proactiveRepo: ProactiveRepo;
  listMonitorTargets: () => MonitorTarget[];
  onTrigger: (slug: string, summary: string, data?: unknown) => boolean;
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
      const last = this.lastMonitorAt.get(ws.slug) ?? 0;
      if (nowMs - last < (ws.monitorIntervalSec ?? 300) * 1000) continue;
      this.lastMonitorAt.set(ws.slug, nowMs);

      const resolved = resolveMonitorCommand(ws.monitor);
      if (!resolved) continue;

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
        if (res.timedOut || res.exitCode !== 0) continue;
        const parsed = parseMonitorOutput(res.stdout, sha256);
        if (!parsed) continue;
        if (!this.deps.proactiveRepo.recordSignalIfNew(`wsmon:${ws.slug}`, 'monitor', parsed.cursor)) continue;
        if (this.deps.onTrigger(ws.slug, parsed.summary, parsed.data)) triggered += 1;
      } catch {
        // Non-fatal monitor error.
      }
    }
    return triggered;
  }
}

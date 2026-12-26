import fs from 'node:fs';
import os from 'node:os';
import type {
  AgentEnginePort,
  MaintenancePort,
  SandboxPort,
  SettingsPort,
} from '../contracts/ports.js';
import type { DoctorCheckItem, DoctorReport } from '../contracts/settings-types.js';
import { ResourceLockManager } from './tasks/resource-lock.js';

export class DoctorService {
  constructor(
    private readonly settings: SettingsPort,
    private readonly chatEngine: AgentEnginePort,
    private readonly taskEngine: AgentEnginePort,
    private readonly sandbox: SandboxPort,
    private readonly maintenance: MaintenancePort,
    private readonly locks: ResourceLockManager,
    private readonly extraChecks?: () => Promise<DoctorCheckItem[]>,
  ) {}

  async run(): Promise<DoctorReport> {
    const cfg = this.settings.get();
    const clis = this.settings.detectAcpClis();
    const checks: DoctorCheckItem[] = [];

    const chatProbe = this.chatEngine.testConnection
      ? await this.chatEngine.testConnection()
      : { ok: true, engine: this.chatEngine.name, latencyMs: 0, detail: 'Engine ready' };
    checks.push({
      id: 'chat-engine',
      label: `Chat Engine (${chatProbe.engine})`,
      ok: chatProbe.ok,
      detail: `${chatProbe.detail} (${chatProbe.latencyMs}ms)`,
      actionHint: chatProbe.actionHint,
    });

    if (JSON.stringify(cfg.models.defaults.task) !== JSON.stringify(cfg.models.defaults.chat)) {
      const taskProbe = this.taskEngine.testConnection
        ? await this.taskEngine.testConnection()
        : { ok: true, engine: this.taskEngine.name, latencyMs: 0, detail: 'Engine ready' };
      checks.push({
        id: 'task-engine',
        label: `Task Engine (${taskProbe.engine})`,
        ok: taskProbe.ok,
        detail: `${taskProbe.detail} (${taskProbe.latencyMs}ms)`,
        actionHint: taskProbe.actionHint,
      });
    }

    const availableClis = clis.filter((c) => c.available).map((c) => c.name);
    checks.push({
      id: 'acp-clis',
      label: 'Installed ACP CLIs',
      ok: availableClis.length > 0 || cfg.models.connections.some(c => c.id === cfg.models.defaults.chat?.connectionId && c.kind === 'api'),
      detail: availableClis.length ? availableClis.join(', ') : 'None found in PATH',
      actionHint: availableClis.length ? undefined : 'Install Gemini/Codex/Claude CLI or switch to Model Provider.',
    });

    const tmpSbx = fs.mkdtempSync(`${os.tmpdir()}/kith-doc-`);
    const sbxHint = process.platform === 'win32'
      ? 'Check WSL2 Ubuntu Docker daemon and sandbox image.'
      : process.platform === 'darwin'
        ? 'Check Docker Desktop / OrbStack / Colima daemon and sandbox image.'
        : 'Check local Docker daemon and sandbox image.';
    const sbxDownHint = process.platform === 'win32'
      ? 'Ensure Docker is running inside WSL2 Ubuntu.'
      : process.platform === 'darwin'
        ? 'Ensure Docker Desktop / OrbStack / Colima is running.'
        : 'Ensure local Docker daemon is running.';
    try {
      const sbxRes = await this.sandbox.exec({ workDir: tmpSbx, workspaceRoot: tmpSbx, command: 'echo doctor-ok', timeoutMs: 10_000, allowNetwork: false });
      checks.push({
        id: 'sandbox',
        label: `Sandbox (${this.sandbox.name})`,
        ok: sbxRes.exitCode === 0 && !sbxRes.timedOut,
        detail: sbxRes.exitCode === 0 ? 'Docker container isolation healthy' : sbxRes.stderr.slice(0, 200),
        actionHint: sbxRes.exitCode === 0 ? undefined : sbxHint,
      });
    } catch (err) {
      checks.push({
        id: 'sandbox',
        label: `Sandbox (${this.sandbox.name})`,
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        actionHint: sbxDownHint,
      });
    } finally {
      fs.rmSync(tmpSbx, { recursive: true, force: true });
    }

    const activeLocks = this.locks.listActive();
    checks.push({
      id: 'resource-locks',
      label: 'Resource Locks',
      ok: true,
      detail: `${activeLocks.length} active lock(s)`,
    });

    if (this.extraChecks) {
      try {
        const extras = await this.extraChecks();
        if (Array.isArray(extras)) checks.push(...extras);
      } catch (err) {
        checks.push({
          id: 'extra-checks',
          label: 'Additional Stack Checks',
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const dbStats = this.maintenance.getDbStats();
    return {
      checkedAt: new Date().toISOString(),
      overallOk: checks.every((c) => c.ok),
      checks,
      dbStats,
    };
  }
}

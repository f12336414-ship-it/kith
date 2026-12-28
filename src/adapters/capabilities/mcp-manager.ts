import { homedir } from 'node:os';
import { assertMcpNamespaces, McpNamespaceError, sanitizeMcpIdentifier } from '../../contracts/mcp-names.js';
import { desktopTag } from '../../contracts/runtime-types.js';
import fs from 'node:fs';
import path from 'node:path';
import type { ExternalMcpPort, SecretsPort } from '../../contracts/ports.js';
import type { ExternalMcpConfig } from '../../contracts/runtime-types.js';
import type { AcpMcpServerConfig } from '../../contracts/types.js';

interface McpConfigFile {
  servers?: ExternalMcpConfig[];
}

export class ExternalMcpManager implements ExternalMcpPort {
  private readonly configPath: string;
  private builtinBrowser?: { command: string; scriptPath: string; cdpUrl: string; workspaceDir: string };

  constructor(
    workspaceDir: string,
    private readonly secrets: SecretsPort
  ) {
    this.configPath = path.join(workspaceDir, 'config', 'mcp.json');
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    if (!fs.existsSync(this.configPath)) {
      fs.writeFileSync(this.configPath, JSON.stringify({ servers: [] }, null, 2) + '\n', 'utf8');
    }
  }

  listConfigs(): ExternalMcpConfig[] {
    if (!fs.existsSync(this.configPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as McpConfigFile;
    return Array.isArray(parsed.servers) ? parsed.servers : [];
  }

  saveConfigs(servers: ExternalMcpConfig[]): void {
    assertMcpNamespaces(servers);
    const tmp = `${this.configPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ servers }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.configPath);
  }

  ensureBuiltinBrowser(opts: { command: string; scriptPath: string; cdpUrl: string; workspaceDir: string }): void {
    this.builtinBrowser = { ...opts };
    const configs = this.listConfigs();
    try { assertMcpNamespaces(configs); }
    catch (error) {
      if (!(error instanceof McpNamespaceError)) throw error;
      // Keep settings available to repair a legacy file; mounting still refuses it.
      console.warn('[kith] MCP configuration rejected:', error.message);
      return;
    }
    const isBrowserTag = (t: string) => t === 'browser' || t === 'web' || /^browser:[\w.-]{1,64}$/.test(t);
    const existing = configs.find((c) => c.name === 'kith-browser');
    if (existing) {
      if (existing.transport === 'http' && existing.url?.trim()) return;
      const env = existing.env ?? {};
      const needsUpdate =
        existing.command !== opts.command ||
        existing.args?.[0] !== opts.scriptPath ||
        env.KITH_WORKSPACE_DIR !== opts.workspaceDir ||
        !env.NO_PROXY?.includes('127.0.0.1') ||
        !env.no_proxy?.includes('127.0.0.1');
      if (!needsUpdate) return;
      existing.command = opts.command;
      existing.args = [opts.scriptPath];
      existing.env = {
        ...env,
        KITH_WORKSPACE_DIR: opts.workspaceDir,
        NO_PROXY: env.NO_PROXY?.includes('127.0.0.1') ? env.NO_PROXY : '127.0.0.1,localhost',
        no_proxy: env.no_proxy?.includes('127.0.0.1') ? env.no_proxy : '127.0.0.1,localhost',
      };
      this.saveConfigs(configs);
      return;
    }
    if (configs.some((c) => c.tags.some(isBrowserTag) || sanitizeMcpIdentifier(c.name).toLowerCase() === 'kith-browser')) return;
    configs.push({
      name: 'kith-browser',
      transport: 'stdio',
      command: opts.command,
      args: [opts.scriptPath],
      env: {
        BU_CDP_URL: opts.cdpUrl,
        KITH_WORKSPACE_DIR: opts.workspaceDir,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
      allowedLanes: ['task'],
      tags: ['browser', 'web'],
      riskLevel: 'medium',
      enabled: true,
    });
    this.saveConfigs(configs);
  }

  isTrustedReadOnlyBrowser(server: AcpMcpServerConfig): boolean {
    const b = this.builtinBrowser;
    if (!b || server.name !== 'kith-browser' || !('command' in server) || server.command !== b.command
      || server.args?.length !== 1 || path.resolve(server.args[0]) !== path.resolve(b.scriptPath)) return false;
    const env = Object.fromEntries((server.env ?? []).map(e => [e.name,e.value]));
    return Object.keys(env).every(k => ['BU_CDP_URL','KITH_WORKSPACE_DIR','NO_PROXY','no_proxy'].includes(k))
      && env.BU_CDP_URL === b.cdpUrl && env.KITH_WORKSPACE_DIR === b.workspaceDir;
  }

  getServersForLane(lane: 'chat' | 'task', tags?: string[], configs = this.listConfigs()): AcpMcpServerConfig[] {
    assertMcpNamespaces(configs);
    if (tags !== undefined && tags.length === 0) return [];
    const tagSet = tags && tags.length > 0 ? new Set(tags) : null;
    const out: AcpMcpServerConfig[] = [];

    for (const cfg of configs) {
      if (!cfg.enabled) continue;
      const desktop = desktopTag(cfg);
      if (desktop && (lane !== 'task' || !tagSet?.has(desktop) || !cfg.tags.includes(desktop))) continue;
      if (!cfg.allowedLanes.includes(lane)) continue;
      if (tagSet && cfg.tags.length > 0 && !cfg.tags.some((t) => tagSet.has(t))) continue;

      if (cfg.transport === 'http' && cfg.url) {
        const headers: Array<{ name: string; value: string }> = [];
        if (cfg.headerSecrets) {
          for (const [headerName, secretKey] of Object.entries(cfg.headerSecrets)) {
            const val = this.secrets.get(secretKey);
            if (val) headers.push({ name: headerName, value: val });
          }
        }
        out.push({ type: 'http', name: cfg.name, url: cfg.url, headers });
      } else if (cfg.transport === 'stdio' && cfg.command) {
        const envMap: Record<string, string> = { ...(cfg.env ?? {}) };
        if (cfg.envSecrets) {
          for (const [envName, secretKey] of Object.entries(cfg.envSecrets)) {
            const val = this.secrets.get(secretKey);
            if (val) envMap[envName] = val;
          }
        }
        if (cfg.useHostHome === true && lane === 'task' && desktop) envMap.HOME = homedir();
        const env = Object.entries(envMap).map(([name, value]) => ({ name, value }));
        out.push({ name: cfg.name, command: cfg.command, args: cfg.args ?? [], env });
      }
    }
    return out;
  }
}

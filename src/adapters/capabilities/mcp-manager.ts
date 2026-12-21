import { homedir } from 'node:os';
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
    const tmp = `${this.configPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ servers }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.configPath);
  }

  getServersForLane(lane: 'chat' | 'task', tags?: string[], configs = this.listConfigs()): AcpMcpServerConfig[] {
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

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

  getServersForLane(lane: 'chat' | 'task', tags?: string[]): AcpMcpServerConfig[] {
    const configs = this.listConfigs();
    const tagSet = tags && tags.length > 0 ? new Set(tags) : null;
    const out: AcpMcpServerConfig[] = [];

    for (const cfg of configs) {
      if (!cfg.enabled || cfg.transport !== 'http') continue;
      if (!cfg.allowedLanes.includes(lane)) continue;
      if (tagSet && cfg.tags.length > 0 && !cfg.tags.some((t) => tagSet.has(t))) continue;

      const headers: Array<{ name: string; value: string }> = [];
      if (cfg.headerSecrets) {
        for (const [headerName, secretKey] of Object.entries(cfg.headerSecrets)) {
          const val = this.secrets.get(secretKey);
          if (val) headers.push({ name: headerName, value: val });
        }
      }
      out.push({ type: 'http', name: cfg.name, url: cfg.url, headers });
    }
    return out;
  }
}

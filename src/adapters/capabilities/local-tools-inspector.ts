import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalToolsPort, SkillLoaderPort } from '../../contracts/ports.js';
import type { InstalledCliToolInfo, InstalledToolsSnapshot } from '../../contracts/settings-types.js';

interface KnownCliMeta {
  category: string;
  versionArgs: string[];
}

const KNOWN_CLI_META: Record<string, KnownCliMeta> = {
  rclone: { category: '云盘同步', versionArgs: ['version'] },
  gh: { category: 'GitHub', versionArgs: ['--version'] },
  gws: { category: 'Google Workspace', versionArgs: ['--version'] },
  colab: { category: 'Colab', versionArgs: ['--version'] },
  uv: { category: 'Python 工具', versionArgs: ['--version'] },
  agy: { category: 'AI CLI', versionArgs: ['--version'] },
  ffmpeg: { category: '音视频处理', versionArgs: ['-version'] },
  'yt-dlp': { category: '媒体下载', versionArgs: ['--version'] },
  jq: { category: 'JSON 处理', versionArgs: ['--version'] },
  pandoc: { category: '文档转换', versionArgs: ['--version'] },
  docker: { category: '容器沙箱', versionArgs: ['--version'] },
  git: { category: '版本控制', versionArgs: ['--version'] },
  python3: { category: 'Python', versionArgs: ['--version'] },
  node: { category: 'Node.js', versionArgs: ['--version'] },
};

const KNOWN_CLI_NAMES = Object.keys(KNOWN_CLI_META);
const SKIP_USER_BIN_RE = /\.(?:old|bak|tmp|log)$|^python3(?:\.\d+)?$|^wsl_proxy_bridge\.py$/i;

function runProbe(binPath: string, args: string[], timeoutMs = 1500): string {
  try {
    return execFileSync(binPath, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

function firstLine(text: string, maxLen = 48): string | undefined {
  const line = text.split(/\r?\n/)[0]?.trim();
  if (!line) return undefined;
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

function resolveOnPath(cmd: string): string | null {
  const locator = process.platform === 'win32' ? 'where' : 'which';
  const out = runProbe(locator, [cmd]);
  return out.split(/\r?\n/)[0]?.trim() || null;
}

export class LocalToolsInspector implements LocalToolsPort {
  private readonly homeDir: string;
  private readonly cacheTtlMs: number;
  private cached?: { expiresAt: number; snapshot: InstalledToolsSnapshot };

  constructor(
    private readonly workspaceDir: string,
    private readonly skillLoader: SkillLoaderPort,
    options?: { homeDir?: string; cacheTtlMs?: number }
  ) {
    this.homeDir = options?.homeDir ?? os.homedir();
    this.cacheTtlMs = options?.cacheTtlMs ?? 30_000;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  inspect(forceRefresh = false): InstalledToolsSnapshot {
    const now = Date.now();
    if (!forceRefresh && this.cached && this.cached.expiresAt > now) {
      return this.cached.snapshot;
    }
    const snapshot = this.scan();
    this.cached = { expiresAt: now + this.cacheTtlMs, snapshot };
    return snapshot;
  }

  formatSummary(): string {
    const snap = this.inspect();
    if (!snap.cliTools.length) return 'none';
    const parts: string[] = [];
    let len = 0;
    for (const t of snap.cliTools) {
      const meta = [t.version, t.detail, t.source === 'user-bin' ? t.path : undefined].filter(Boolean).join(', ');
      const item = meta ? `${t.name}(${meta})` : t.name;
      const nextLen = len + (parts.length ? 2 : 0) + item.length;
      if (nextLen > 318 && parts.length > 0) break;
      parts.push(item);
      len = nextLen;
    }
    return parts.join('; ');
  }

  private scan(): InstalledToolsSnapshot {
    const byName = new Map<string, InstalledCliToolInfo>();
    const userBinDir = path.join(this.homeDir, '.local', 'bin');
    this.scanUserBin(userBinDir, byName);
    for (const name of KNOWN_CLI_NAMES) {
      if (byName.has(name)) continue;
      const resolved = resolveOnPath(name);
      if (!resolved) continue;
      byName.set(name, this.inspectCli(name, resolved, resolved.startsWith(userBinDir) ? 'user-bin' : 'system'));
    }
    const cliTools = [...byName.values()].sort((a, b) => {
      if (a.source !== b.source) return a.source === 'user-bin' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return {
      scannedAt: new Date().toISOString(),
      cliTools,
      workspaceTools: this.scanWorkspaceTools(),
      skills: this.skillLoader.listSkills().map((s) => ({
        id: s.id,
        name: s.name,
        scope: s.scope,
        description: s.description,
      })),
    };
  }

  private scanUserBin(userBinDir: string, byName: Map<string, InstalledCliToolInfo>): void {
    try {
      for (const ent of fs.readdirSync(userBinDir, { withFileTypes: true })) {
        if (ent.name.startsWith('.') || SKIP_USER_BIN_RE.test(ent.name)) continue;
        const fullPath = path.join(userBinDir, ent.name);
        try {
          const st = fs.statSync(fullPath);
          if (!st.isFile()) continue;
          if (process.platform !== 'win32' && (st.mode & 0o111) === 0) continue;
        } catch {
          continue;
        }
        const key = process.platform === 'win32' ? ent.name.replace(/\.(?:exe|cmd|bat)$/i, '') : ent.name;
        if (!byName.has(key)) byName.set(key, this.inspectCli(key, fullPath, 'user-bin'));
      }
    } catch {
      // Ignore missing ~/.local/bin directory.
    }
  }

  private inspectCli(name: string, binPath: string, source: 'user-bin' | 'system'): InstalledCliToolInfo {
    const meta = KNOWN_CLI_META[name];
    const shouldProbeVersion = Boolean(meta || source === 'user-bin');
    const verArgs = meta?.versionArgs ?? ['--version'];
    const version = shouldProbeVersion ? firstLine(runProbe(binPath, verArgs)) : undefined;
    let detail: string | undefined;
    if (name === 'rclone') {
      const remotes = runProbe(binPath, ['listremotes']).split(/\r?\n/).map((r) => r.replace(/:$/, '').trim()).filter(Boolean);
      detail = remotes.length ? `已配置远端: ${remotes.join(', ')}` : '已安装 · 暂未配置远端';
    } else if (name === 'gh') {
      detail = fs.existsSync(path.join(this.homeDir, '.config', 'gh', 'hosts.yml')) ? '已登录 GitHub' : '未登录';
    }
    return {
      name,
      path: binPath,
      source,
      version,
      detail,
      category: meta?.category ?? (source === 'user-bin' ? '用户安装工具' : '系统工具'),
    };
  }

  private scanWorkspaceTools(): Array<{ name: string; path: string; kind: 'dir' | 'file' }> {
    const toolsDir = path.join(this.workspaceDir, 'tools');
    try {
      return fs
        .readdirSync(toolsDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.'))
        .map((e) => ({ name: e.name, path: `tools/${e.name}`, kind: (e.isDirectory() ? 'dir' : 'file') as 'dir' | 'file' }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  }
}
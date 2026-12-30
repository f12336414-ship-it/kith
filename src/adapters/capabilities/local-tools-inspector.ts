import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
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

const KNOWN_CLI_NAMES = [...Object.keys(KNOWN_CLI_META), 'gcloud', 'hf', 'curl', 'wget', 'aria2c'];
const SKIP_USER_BIN_RE = /\.(?:old|bak|tmp|log)$|^python3(?:\.\d+)?$|^wsl_proxy_bridge\.py$/i;

const execFileAsync = promisify(execFile);
const PROBE_BUDGET_MS = 1500;

async function runProbe(binPath: string, args: string[], deadline: number): Promise<string> {
  const timeout = deadline - Date.now();
  if (timeout <= 0) return '';
  try {
    const { stdout } = await execFileAsync(binPath, args, {
      encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024, windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return '';
  }
}

function firstLine(text: string, maxLen = 48): string | undefined {
  const line = text.split(/\r?\n/)[0]?.trim();
  if (!line) return undefined;
  return line.length > maxLen ? line.slice(0, maxLen - 1) + '…' : line;
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function resolveOnPath(cmd: string): string | null {
  const suffixes = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')
    : [''];
  for (const rawDir of (process.env.PATH || '').split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir)) continue;
    for (const suffix of suffixes) {
      const file = path.join(dir, cmd + suffix);
      try {
        if (!fs.statSync(file).isFile()) continue;
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {}
    }
  }
  return null;
}

export class LocalToolsInspector implements LocalToolsPort {
  private readonly homeDir: string;
  private readonly cacheTtlMs: number;
  private cached?: { expiresAt: number; snapshot: InstalledToolsSnapshot };
  private pending?: Promise<InstalledToolsSnapshot>;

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
    this.pending = undefined;
  }

  async inspect(forceRefresh = false): Promise<InstalledToolsSnapshot> {
    if (this.pending) return this.pending;
    if (!forceRefresh && this.cached && this.cached.expiresAt > Date.now()) return this.cached.snapshot;

    return this.refresh(this.scan());
  }

  private refresh(snapshot: InstalledToolsSnapshot): Promise<InstalledToolsSnapshot> {
    const deadline = Date.now() + PROBE_BUDGET_MS;
    const job = Promise.all(snapshot.cliTools.map((tool) => this.probe(tool, deadline))).then((cliTools) => {
      const completed = { ...snapshot, cliTools };
      if (this.pending === job) this.cached = { expiresAt: Date.now() + this.cacheTtlMs, snapshot: completed };
      return completed;
    }).finally(() => {
      if (this.pending === job) this.pending = undefined;
    });
    this.pending = job;
    return job;
  }

  formatSummary(): string {
    const cached = this.cached;
    const snap = cached?.snapshot ?? this.scan();
    if (!this.pending && (!cached || cached.expiresAt <= Date.now())) {
      void this.refresh(cached ? this.scan() : snap).catch(() => undefined);
    }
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
      byName.set(name, this.describeCli(name, resolved, inside(userBinDir, resolved) ? 'user-bin' : 'system'));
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
        if (!byName.has(key)) byName.set(key, this.describeCli(key, fullPath, 'user-bin'));
      }
    } catch {
      // Ignore missing ~/.local/bin directory.
    }
  }

  private describeCli(name: string, binPath: string, source: 'user-bin' | 'system'): InstalledCliToolInfo {
    const meta = KNOWN_CLI_META[name];
    return {
      name,
      path: binPath,
      source,
      category: meta?.category ?? (source === 'user-bin' ? '用户安装工具' : '系统工具'),
      ...(name === 'gh' && {
        detail: fs.existsSync(path.join(this.homeDir, '.config', 'gh', 'hosts.yml')) ? '已登录 GitHub' : '未登录',
      }),
    };
  }

  private async probe(tool: InstalledCliToolInfo, deadline: number): Promise<InstalledCliToolInfo> {
    const meta = KNOWN_CLI_META[tool.name];
    if (!meta || tool.source === 'user-bin') return tool;
    let executable: string;
    try {
      executable = fs.realpathSync(tool.path);
    } catch {
      return tool;
    }
    if (inside(this.homeDir, executable) || inside(this.workspaceDir, executable)) return tool;
    const version = firstLine(await runProbe(executable, meta.versionArgs, deadline));
    if (tool.name !== 'rclone') return { ...tool, version };

    const remotes = (await runProbe(executable, ['listremotes'], deadline)).split(/\r?\n/)
      .map((remote) => remote.replace(/:$/, '').trim()).filter(Boolean);
    const detail = remotes.length ? '已配置远端 · ' + remotes.join(', ') : undefined;
    return { ...tool, version, detail };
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

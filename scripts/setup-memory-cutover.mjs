#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_LIVE_ROOT = '/Volumes/SSD/Projects/kith';
const DEFAULT_ROOT_DIR = fs.existsSync(path.join(DEFAULT_LIVE_ROOT, 'services/memory/dist/cli.js'))
  ? DEFAULT_LIVE_ROOT
  : REPO_ROOT;
const DEFAULT_LIVE_NODE = '/Volumes/SSD/Projects/kith/.git/bin/node';

function usage() {
  console.log(`Usage: node scripts/setup-memory-cutover.mjs [options]

Idempotent cutover setup for Kith's independent memory service.
Never logs secret/token values to stdout or stderr.

Options:
  --workspace <dir>    Kith workspace dir (default: /Volumes/SSD/Projects/kith/workspace)
  --memory-dir <dir>   Independent memory data dir (default: /Volumes/SSD/Projects/kith-memory)
  --port <port>        Loopback daemon port (default: 3195)
  --backup-dir <dir>   Backup destination dir (default: <workspace>/backups/memory-cutover-<ts>)
  --owner <id>         Owner ID (default: settings.memoryService.ownerId or owner_default)
  --source <id>        Source ID (default: settings.memoryService.sourceId or kith_local)
  --plist-path <path>  LaunchAgent plist path (default: ~/Library/LaunchAgents/com.kith.memory.plist)
  --log-path <path>    Daemon stdout/stderr log path (default: ~/Library/Logs/kith-memory.log)
  --root-dir <dir>           Kith repo root for LaunchAgent WorkingDirectory
  --node-bin <path>          Node 24 binary path
  --sidecar-url <url>        Optional sidecar engine URL (e.g. http://127.0.0.1:8888)
  --sidecar-timeout-ms <ms>  Optional sidecar HTTP timeout in ms (>= 50)
  -h, --help                 Show help
`);
}

function parseArgs(argv) {
  const opts = {
    workspace: '/Volumes/SSD/Projects/kith/workspace',
    memoryDir: '/Volumes/SSD/Projects/kith-memory',
    port: 3195,
    backupDir: undefined,
    owner: undefined,
    source: undefined,
    plistPath: path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.kith.memory.plist'),
    logPath: path.join(os.homedir(), 'Library', 'Logs', 'kith-memory.log'),
    rootDir: DEFAULT_ROOT_DIR,
    nodeBin: fs.existsSync(DEFAULT_LIVE_NODE) ? DEFAULT_LIVE_NODE : process.execPath,
    sidecarUrl: undefined,
    sidecarTimeoutMs: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') { usage(); process.exit(0); }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--workspace') opts.workspace = path.resolve(next());
    else if (arg === '--memory-dir') opts.memoryDir = path.resolve(next());
    else if (arg === '--port') {
      const p = Number(next());
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid port: ${p}`);
      opts.port = p;
    } else if (arg === '--backup-dir') opts.backupDir = path.resolve(next());
    else if (arg === '--owner') opts.owner = next().trim();
    else if (arg === '--source') opts.source = next().trim();
    else if (arg === '--plist-path') opts.plistPath = path.resolve(next());
    else if (arg === '--log-path') opts.logPath = path.resolve(next());
    else if (arg === '--root-dir') opts.rootDir = path.resolve(next());
    else if (arg === '--node-bin') opts.nodeBin = path.resolve(next());
    else if (arg === '--sidecar-url') {
      const u = next().trim();
      if (!/^https?:\/\/.+/.test(u)) throw new Error(`Invalid sidecar URL: ${u}`);
      opts.sidecarUrl = u;
    } else if (arg === '--sidecar-timeout-ms') {
      const ms = Number(next());
      if (!Number.isInteger(ms) || ms < 50) throw new Error(`Invalid sidecar timeout ms: ${ms}`);
      opts.sidecarTimeoutMs = ms;
    }
    else throw new Error(`Unknown option: ${arg}`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (!opts.backupDir) opts.backupDir = path.join(opts.workspace, 'backups', `memory-cutover-${stamp}`);
  return opts;
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode, flag: 'wx', flush: true });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, filePath);
    fs.chmodSync(filePath, mode);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function slugToEnvTokenKey(slug) {
  const clean = slug.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!clean) throw new Error(`Invalid workstream slug for token env key: ${slug}`);
  return `MEMORY_WORK_${clean}_TOKEN`;
}

function parseSecretsEnv(raw) {
  const map = new Map();
  const lines = raw ? raw.split(/\r?\n/) : [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    map.set(key, val);
  }
  return { lines, map };
}

function updateSecretsEnv(raw, updates) {
  const lines = raw ? raw.split(/\r?\n/) : [];
  if (lines.length === 1 && lines[0] === '') lines.length = 0;
  const remaining = new Map(updates);
  const out = lines.map((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!match || !remaining.has(match[1])) return line;
    const key = match[1];
    const value = remaining.get(key);
    remaining.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of remaining.entries()) {
    out.push(`${key}=${value}`);
  }
  return out.join('\n') + '\n';
}

function loadActiveTokenMap(tokensPath) {
  const byHash = new Map();
  if (!fs.existsSync(tokensPath)) return byHash;
  const parsed = JSON.parse(fs.readFileSync(tokensPath, 'utf8'));
  const list = Array.isArray(parsed.tokens) ? parsed.tokens : [];
  for (const rec of list) {
    if (rec.revokedAt || typeof rec.tokenHash !== 'string' || !rec.auth) continue;
    byHash.set(rec.tokenHash, rec.auth);
  }
  return byHash;
}

function authMatches(auth, spec, ownerId) {
  if (!auth || auth.ownerId !== ownerId || auth.role !== spec.role) return false;
  if (spec.sourceId && auth.sourceId !== spec.sourceId) return false;
  if (spec.workId && auth.workId !== spec.workId) return false;
  if (auth.restrictedNoPrivate) return false;
  return true;
}

function renderLaunchdPlist({ nodeBin, rootDir, memoryDir, port, logPath, sidecarUrl, sidecarTimeoutMs }) {
  const nodeDir = path.dirname(nodeBin);
  const envPath = `${nodeDir}:/opt/homebrew/bin:/usr/local/bin:${os.homedir()}/.local/bin:${os.homedir()}/.orbstack/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  const sidecarArgs = sidecarUrl
    ? `\n    <string>--sidecar-url</string>\n    <string>${xmlEscape(sidecarUrl)}</string>${sidecarTimeoutMs !== undefined ? `\n    <string>--sidecar-timeout-ms</string>\n    <string>${xmlEscape(sidecarTimeoutMs)}</string>` : ''}`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.kith.memory</string>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(rootDir)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodeBin)}</string>
    <string>services/memory/dist/bin-server.js</string>
    <string>--data-dir</string>
    <string>${xmlEscape(memoryDir)}</string>
    <string>--port</string>
    <string>${xmlEscape(port)}</string>${sidecarArgs}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
    <key>HOME</key>
    <string>${xmlEscape(os.homedir())}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dbPath = path.join(opts.workspace, 'kith.db');
  const configDir = path.join(opts.workspace, 'config');
  const settingsPath = path.join(configDir, 'settings.json');
  const secretsPath = path.join(configDir, 'secrets.env');
  const tokensPath = path.join(opts.memoryDir, 'tokens.json');
  const cliPath = path.join(opts.rootDir, 'services', 'memory', 'dist', 'cli.js');
  const serverPath = path.join(opts.rootDir, 'services', 'memory', 'dist', 'bin-server.js');

  if (!fs.existsSync(dbPath)) throw new Error(`Missing Kith database: ${dbPath}`);
  if (!fs.existsSync(cliPath)) throw new Error(`Missing memory CLI build: ${cliPath}`);
  if (!fs.existsSync(serverPath)) throw new Error(`Missing memory server build: ${serverPath}`);

  fs.mkdirSync(opts.memoryDir, { recursive: true });
  fs.mkdirSync(opts.backupDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(opts.backupDir, 0o700);
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(path.dirname(opts.logPath), { recursive: true });

  // 1. Online SQLite backup + settings.json copy.
  const backupDbPath = path.join(opts.backupDir, 'kith.db');
  fs.closeSync(fs.openSync(backupDbPath, 'a', 0o600));
  fs.chmodSync(backupDbPath, 0o600);
  let workstreams = [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    await backup(db, backupDbPath);
    fs.chmodSync(backupDbPath, 0o600);
    const hasWs = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workstreams'").get();
    if (hasWs) {
      const cols = db.prepare('PRAGMA table_info(workstreams)').all();
      if (cols.some((c) => String(c.name) === 'work_id')) {
        workstreams = db.prepare("SELECT slug, work_id FROM workstreams WHERE work_id IS NOT NULL AND trim(work_id) != '' ORDER BY slug").all()
          .map((r) => ({ slug: String(r.slug), workId: String(r.work_id) }));
      }
    }
  } finally {
    db.close();
  }

  let settings = {};
  if (fs.existsSync(settingsPath)) {
    const rawSettings = fs.readFileSync(settingsPath, 'utf8');
    atomicWriteFile(path.join(opts.backupDir, 'settings.json'), rawSettings, 0o600);
    settings = JSON.parse(rawSettings);
  }

  const prevMemCfg = (settings.memoryService && typeof settings.memoryService === 'object') ? settings.memoryService : {};
  const ownerId = opts.owner || (typeof prevMemCfg.ownerId === 'string' && prevMemCfg.ownerId.trim() ? prevMemCfg.ownerId.trim() : 'owner_default');
  const sourceId = opts.source || (typeof prevMemCfg.sourceId === 'string' && prevMemCfg.sourceId.trim() ? prevMemCfg.sourceId.trim() : 'kith_local');

  // 2. Idempotent least-privilege token issuance (never print any token value!).
  const rawSecrets = fs.existsSync(secretsPath) ? fs.readFileSync(secretsPath, 'utf8') : '';
  const { map: existingSecrets } = parseSecretsEnv(rawSecrets);
  const activeTokens = loadActiveTokenMap(tokensPath);

  const tokenSpecs = [
    { envKey: 'MEMORY_SYNC_TOKEN', role: 'sync-writer', sourceId, label: 'kith-sync' },
    { envKey: 'MEMORY_SUPERVISOR_TOKEN', role: 'supervisor-reader', label: 'kith-supervisor' },
    { envKey: 'MEMORY_MUTATOR_TOKEN', role: 'mutator', label: 'kith-mutator' },
    ...workstreams.map((ws) => ({
      envKey: slugToEnvTokenKey(ws.slug),
      role: 'work-scoped-reader',
      workId: ws.workId,
      label: `kith-work-${ws.slug}`,
    })),
  ];

  const secretUpdates = new Map();
  let issuedCount = 0;
  let reusedCount = 0;
  const seenEnvKeys = new Set();

  for (const spec of tokenSpecs) {
    if (seenEnvKeys.has(spec.envKey)) {
      throw new Error(`Duplicate token env key collision: ${spec.envKey}`);
    }
    seenEnvKeys.add(spec.envKey);

    const existingVal = existingSecrets.get(spec.envKey)?.trim();
    if (existingVal) {
      const existingAuth = activeTokens.get(sha256Hex(existingVal));
      if (authMatches(existingAuth, spec, ownerId)) {
        reusedCount += 1;
        continue;
      }
    }

    const cliArgs = [cliPath, 'token-issue', opts.memoryDir, ownerId, spec.role, '--tokens-file', tokensPath, '--label', spec.label];
    if (spec.sourceId) cliArgs.push('--source-id', spec.sourceId);
    if (spec.workId) cliArgs.push('--work-id', spec.workId);

    let stdout;
    try {
      stdout = execFileSync(opts.nodeBin, cliArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      throw new Error(`token-issue failed for ${spec.envKey} (role=${spec.role})`);
    }
    const issued = JSON.parse(stdout);
    if (typeof issued.token !== 'string' || !issued.token) {
      throw new Error(`token-issue returned invalid payload for ${spec.envKey}`);
    }
    secretUpdates.set(spec.envKey, issued.token);
    activeTokens.set(sha256Hex(issued.token), issued.auth);
    issuedCount += 1;
  }

  if (secretUpdates.size > 0 || !fs.existsSync(secretsPath)) {
    const nextSecrets = updateSecretsEnv(rawSecrets, secretUpdates);
    atomicWriteFile(secretsPath, nextSecrets, 0o600);
  } else {
    fs.chmodSync(secretsPath, 0o600);
  }
  if (fs.existsSync(tokensPath)) {
    fs.chmodSync(tokensPath, 0o600);
  }

  // 3. Write LaunchAgent plist.
  const plistXml = renderLaunchdPlist({
    nodeBin: opts.nodeBin,
    rootDir: opts.rootDir,
    memoryDir: opts.memoryDir,
    port: opts.port,
    logPath: opts.logPath,
    sidecarUrl: opts.sidecarUrl,
    sidecarTimeoutMs: opts.sidecarTimeoutMs,
  });
  atomicWriteFile(opts.plistPath, plistXml, 0o644);

  // 4. Update workspace/config/settings.json preserving all other fields and removing cutoverLegacyCore.
  const nextMemCfg = { ...prevMemCfg };
  delete nextMemCfg.cutoverLegacyCore;
  nextMemCfg.enabled = true;
  nextMemCfg.baseUrl = `http://127.0.0.1:${opts.port}`;
  nextMemCfg.ownerId = ownerId;
  nextMemCfg.sourceId = sourceId;
  const nextSettings = { ...settings, memoryService: nextMemCfg };
  atomicWriteFile(settingsPath, JSON.stringify(nextSettings, null, 2) + '\n', 0o600);

  console.log(JSON.stringify({
    ok: true,
    workspace: opts.workspace,
    memoryDir: opts.memoryDir,
    port: opts.port,
    backupDir: opts.backupDir,
    plistPath: opts.plistPath,
    logPath: opts.logPath,
    ...(opts.sidecarUrl ? { sidecarUrl: opts.sidecarUrl } : {}),
    ...(opts.sidecarTimeoutMs !== undefined ? { sidecarTimeoutMs: opts.sidecarTimeoutMs } : {}),
    workstreamCount: workstreams.length,
    tokens: {
      issued: issuedCount,
      reused: reusedCount,
      envKeys: tokenSpecs.map((s) => s.envKey),
    },
    settingsUpdated: true,
  }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exitCode = 1;
});

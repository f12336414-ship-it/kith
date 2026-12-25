import { startMemoryDaemon } from './daemon.js';

function flagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function parseIntFlag(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dataDir = flagValue(args, '--data-dir') ?? process.env.MEMORY_DATA_DIR;
  if (!dataDir) {
    console.error('Usage: bin-server.js --data-dir <dir> [--port <n>] [--tokens-file <path>] [--tombstone-backup <path>] [--sidecar-url <url>] [--sidecar-timeout-ms <ms>] [--poll-ms <ms>]');
    process.exitCode = 1;
    return;
  }
  const port = parseIntFlag(flagValue(args, '--port') ?? process.env.MEMORY_PORT, 3195);
  const tokensFile = flagValue(args, '--tokens-file') ?? process.env.MEMORY_TOKENS_FILE;
  const tombstoneBackupPath = flagValue(args, '--tombstone-backup') ?? process.env.MEMORY_TOMBSTONE_BACKUP;
  const sidecarUrl = flagValue(args, '--sidecar-url') ?? process.env.MEMORY_SIDECAR_URL;
  const sidecarApiKey = flagValue(args, '--sidecar-api-key') ?? process.env.MEMORY_SIDECAR_API_KEY;
  const sidecarTimeoutRaw = flagValue(args, '--sidecar-timeout-ms') ?? process.env.MEMORY_SIDECAR_TIMEOUT_MS;
  const pollRaw = flagValue(args, '--poll-ms') ?? process.env.MEMORY_POLL_MS;

  const daemon = await startMemoryDaemon({
    dataDir,
    port,
    tokensFile,
    tombstoneBackupPath,
    sidecarUrl,
    sidecarApiKey,
    sidecarTimeoutMs: sidecarTimeoutRaw ? parseIntFlag(sidecarTimeoutRaw, 5000) : undefined,
    pollIntervalMs: pollRaw ? parseIntFlag(pollRaw, 250) : undefined,
    registerSignalHandlers: true,
  });

  console.log(JSON.stringify({
    ok: true,
    pid: process.pid,
    url: daemon.url,
    port: daemon.port,
    dataDir: daemon.dataDir,
    tombstoneBackupPath: daemon.tombstoneBackupPath,
  }));
}

void main().catch((err) => {
  console.error(JSON.stringify({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
    code: err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined,
  }));
  process.exitCode = 1;
});

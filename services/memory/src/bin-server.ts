import { loadSecretFromEnvFile, parseSensitivitiesCsv } from './cognition-keys.js';
import type { CognitionMode } from './cognition-types.js';
import { startMemoryDaemon } from './daemon.js';

function parseCognitionMode(raw: string | undefined): CognitionMode {
  if (raw === 'rule_only' || raw === 'shadow' || raw === 'verified_apply') return raw;
  return 'shadow';
}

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
    console.error('Usage: bin-server.js --data-dir <dir> [--port <n>] [--tokens-file <path>] [--tombstone-backup <path>] [--sidecar-url <url>] [--sidecar-timeout-ms <ms>] [--cognition-url <url>] [--cognition-model <model>] [--cognition-mode <rule_only|shadow|verified_apply>] [--poll-ms <ms>]');
    process.exitCode = 1;
    return;
  }
  const port = parseIntFlag(flagValue(args, '--port') ?? process.env.MEMORY_PORT, 3195);
  const tokensFile = flagValue(args, '--tokens-file') ?? process.env.MEMORY_TOKENS_FILE;
  const tombstoneBackupPath = flagValue(args, '--tombstone-backup') ?? process.env.MEMORY_TOMBSTONE_BACKUP;
  const secretsFile = flagValue(args, '--secrets-file') ?? process.env.MEMORY_SECRETS_FILE;
  const sidecarUrl = flagValue(args, '--sidecar-url') ?? process.env.MEMORY_SIDECAR_URL;
  const sidecarApiKey = process.env.MEMORY_SIDECAR_API_KEY
    ?? flagValue(args, '--sidecar-api-key')
    ?? (secretsFile ? loadSecretFromEnvFile(secretsFile, 'MEMORY_SIDECAR_API_KEY') : undefined);
  const sidecarTimeoutRaw = flagValue(args, '--sidecar-timeout-ms') ?? process.env.MEMORY_SIDECAR_TIMEOUT_MS;
  const cognitionUrl = flagValue(args, '--cognition-url') ?? process.env.MEMORY_COGNITION_BASE_URL;
  const cognitionModel = flagValue(args, '--cognition-model') ?? process.env.MEMORY_COGNITION_MODEL;
  const cognitionApiKey = process.env.MEMORY_COGNITION_API_KEY
    ?? (secretsFile ? loadSecretFromEnvFile(secretsFile, 'MEMORY_COGNITION_API_KEY') : undefined);
  const cognitionMode = parseCognitionMode(flagValue(args, '--cognition-mode') ?? process.env.MEMORY_COGNITION_MODE);
  const cognitionTimeoutRaw = flagValue(args, '--cognition-timeout-ms') ?? process.env.MEMORY_COGNITION_TIMEOUT_MS;
  const cognitionAllowedSensitivities = parseSensitivitiesCsv(
    flagValue(args, '--cognition-allow-sensitivities') ?? process.env.MEMORY_COGNITION_ALLOW_SENSITIVITIES
  );
  const pollRaw = flagValue(args, '--poll-ms') ?? process.env.MEMORY_POLL_MS;

  const daemon = await startMemoryDaemon({
    dataDir,
    port,
    tokensFile,
    tombstoneBackupPath,
    sidecarUrl,
    sidecarApiKey,
    sidecarTimeoutMs: sidecarTimeoutRaw ? parseIntFlag(sidecarTimeoutRaw, 5000) : undefined,
    cognitionUrl,
    cognitionModel,
    cognitionApiKey,
    cognitionMode,
    cognitionTimeoutMs: cognitionTimeoutRaw ? parseIntFlag(cognitionTimeoutRaw, 15_000) : undefined,
    cognitionAllowedSensitivities,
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

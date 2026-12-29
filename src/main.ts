import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from './kernel/dlp.js';
import { startGoalApplication } from './wiring/goal-application.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_DIR = process.env.KITH_WORKSPACE_DIR
  ? path.resolve(process.env.KITH_WORKSPACE_DIR)
  : path.join(ROOT_DIR, 'workspace');
const WEB_DIR = path.join(ROOT_DIR, 'web');

async function main(): Promise<void> {
  await startGoalApplication(WORKSPACE_DIR, WEB_DIR);
}

main().catch((err: unknown) => {
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const message = err instanceof Error ? err.message : String(err);
  console.error('[kith] Fatal startup error:', redactSecrets(message));
  process.exit(['EADDRINUSE', 'EBUSY'].includes(code) ? 78 : 1);
});

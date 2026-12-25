import path from 'node:path';
import { exportArchive, exportTombstoneLog, importArchive, verifyArchive } from './archive.js';
import { AuthStore } from './auth-store.js';
import { importKithWorkspace } from './kith-importer.js';
import { MemoryQueryEngine } from './query.js';
import { MemoryCoreStore } from './store.js';
import type { EntityKind, Role } from './types.js';

function flagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const VALID_ROLES: readonly Role[] = ['sync-writer', 'supervisor-reader', 'work-scoped-reader', 'mutator', 'admin'];

async function main(): Promise<void> {
  const [, , cmd, ...args] = process.argv;
  if (cmd === 'verify' && args[0]) {
    const res = verifyArchive(args[0]);
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  if (cmd === 'export' && args[0] && args[1]) {
    const store = new MemoryCoreStore(args[0]);
    try {
      const manifest = await exportArchive(store, args[1]);
      console.log(JSON.stringify(manifest, null, 2));
    } finally {
      store.close();
    }
    return;
  }
  if (cmd === 'export-tombstones' && args[0] && args[1]) {
    const store = new MemoryCoreStore(args[0]);
    try {
      const count = exportTombstoneLog(store, args[1]);
      console.log(JSON.stringify({ ok: true, count, outPath: path.resolve(args[1]) }, null, 2));
    } finally {
      store.close();
    }
    return;
  }
  if (cmd === 'import' && args[0] && args[1]) {
    const by = flagValue(args, '--break-glass-by');
    const reason = flagValue(args, '--break-glass-reason');
    const res = importArchive(args[0], args[1], {
      requireTombstoneLog: true,
      tombstoneLogPath: flagValue(args, '--tombstones'),
      breakGlass: by && reason ? { by, reason } : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === 'import-kith' && args[0] && args[1]) {
    const ownerId = flagValue(args, '--owner') ?? 'owner_default';
    const sourceId = flagValue(args, '--source') ?? 'kith_local';
    const store = new MemoryCoreStore(args[1]);
    try {
      const res = await importKithWorkspace({ kithWorkspaceDir: args[0], memoryStore: store, ownerId, sourceId });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      store.close();
    }
    return;
  }
  if (cmd === 'token-issue' && args[0] && args[1] && args[2]) {
    const role = args[2] as Role;
    if (!VALID_ROLES.includes(role)) {
      console.error(`Invalid role "${role}". Must be one of: ${VALID_ROLES.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    const authStore = new AuthStore(flagValue(args, '--tokens-file') ?? path.join(args[0], 'tokens.json'));
    const issued = authStore.issueToken({
      ownerId: args[1],
      role,
      workId: flagValue(args, '--work-id'),
      sourceId: flagValue(args, '--source-id'),
      restrictedNoPrivate: args.includes('--restricted'),
    }, flagValue(args, '--label'));
    console.log(JSON.stringify(issued, null, 2));
    return;
  }
  if (cmd === 'query' && args[0] && args[1] && args[2]) {
    const store = new MemoryCoreStore(args[0]);
    try {
      const q = new MemoryQueryEngine(store);
      const res = q.recall(
        { query: args[2], includePlaybookHistory: true, limit: 10, maxChars: 4000 },
        { ownerId: args[1], role: 'supervisor-reader' }
      );
      console.log(JSON.stringify(res, null, 2));
    } finally {
      store.close();
    }
    return;
  }
  if (cmd === 'trace' && args[0] && args[1] && args[2] && args[3]) {
    const store = new MemoryCoreStore(args[0]);
    try {
      const q = new MemoryQueryEngine(store);
      const res = q.traceProvenance(args[1], args[2] as EntityKind, args[3]);
      console.log(JSON.stringify(res, null, 2));
    } finally {
      store.close();
    }
    return;
  }
  console.error('Usage: cli.js <verify|export|export-tombstones|import|import-kith|token-issue|query|trace> ...');
  process.exitCode = 1;
}

void main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exitCode = 1;
});

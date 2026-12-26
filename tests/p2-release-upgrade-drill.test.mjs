import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { getSchemaVersion, LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { projectSlug } from '../dist/kernel/project-slug.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function spawnAsync(cmd, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, opts);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += String(d); });
    child.stderr?.on('data', (d) => { stderr += String(d); });
    child.once('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.once('error', (err) => resolve({ code: 1, stdout, stderr: err.message }));
  });
}

test('T25: Clean DB install, v14 copy upgrade, idempotent restart, interrupted upgrade rollback & old-binary refusal', async () => {
  await withTempDir('kith-p2-t25-', (ws) => {
    // 1. Clean install integrity & foreign_key_check.
    const cleanPath = path.join(ws, 'clean.db');
    const cleanStore = createSqliteStorage(cleanPath, ws);
    cleanStore.close();
    const cleanRaw = new DatabaseSync(cleanPath);
    assert.equal(getSchemaVersion(cleanRaw), LATEST_SCHEMA_VERSION);
    assert.equal(cleanRaw.prepare('PRAGMA integrity_check;').get().integrity_check, 'ok');
    assert.deepEqual(cleanRaw.prepare('PRAGMA foreign_key_check;').all(), []);
    cleanRaw.close();

    // 2. Real v14 copy -> seed data -> upgrade to v16 -> restart idempotently.
    const v14Path = path.join(ws, 'v14-copy.db');
    const raw14 = new DatabaseSync(v14Path);
    raw14.exec('PRAGMA foreign_keys = ON;');
    assert.equal(runSqliteMigrations(raw14, { projectSlug }, 14), 14);
    const now = '2026-12-15T01:00:00.000Z';
    raw14.prepare(
      `INSERT INTO workstreams (slug, title, status, autonomy, updated_at)
       VALUES ('blog-ops', 'Blog Ops', 'active', 'draft', ?)`,
    ).run(now);
    raw14.prepare(
      `INSERT INTO tasks (id, scope_id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, created_at, updated_at)
       VALUES ('task_v14_1', 'ws:blog-ops', 'workstream-step', 'Old Step', 'workspace', 'done', 'idem_v14_1', 0, '{}', ?, ?)`,
    ).run(now, now);
    raw14.prepare(
      `INSERT INTO discovery_records (id, entity_key, title, summary, created_at, updated_at)
       VALUES ('disc_v14_1', 'url:https://example.org/a', 'Old Topic', 'Sum', ?, ?)`,
    ).run(now, now);
    raw14.prepare(
      `INSERT INTO discovery_items (id, source, account_scope, raw_item_id, canonical_url, entity_key, title, summary, fetched_at, raw_json, discovery_id)
       VALUES ('ditm_v14_1', 'rss', 'public', 'item-1', 'https://example.org/a', 'url:https://example.org/a', 'Old Topic', 'Sum', ?, '{"_sourceKey":"rss_legacy"}', 'disc_v14_1')`,
    ).run(now);
    raw14.close();

    const upg1 = createSqliteStorage(v14Path, ws);
    assert.equal(upg1.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.equal(upg1.workstreams.getBySlug('blog-ops')?.title, 'Blog Ops');
    assert.equal(upg1.discovery.getDiscovery('disc_v14_1')?.items.length, 1);
    assert.equal(upg1.schedulerControl.getControlState().state, 'running');
    upg1.close();

    const upgRawCheck = new DatabaseSync(v14Path);
    assert.equal(upgRawCheck.prepare('PRAGMA integrity_check;').get().integrity_check, 'ok');
    assert.deepEqual(upgRawCheck.prepare('PRAGMA foreign_key_check;').all(), []);
    const backfilledItem = upgRawCheck.prepare(`SELECT source_key FROM discovery_items WHERE id = 'ditm_v14_1'`).get();
    assert.equal(backfilledItem.source_key, 'rss_legacy');
    upgRawCheck.close();

    // Idempotent second restart.
    const upg2 = createSqliteStorage(v14Path, ws);
    assert.equal(upg2.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.equal(upg2.discovery.getDiscovery('disc_v14_1')?.items.length, 1);
    upg2.close();

    // 3. Interrupted upgrade (v15 -> v16 aborted by trigger) rolls back cleanly, then recovers on rerun!
    const crashPath = path.join(ws, 'crash-upgrade.db');
    const crashDb = new DatabaseSync(crashPath);
    assert.equal(runSqliteMigrations(crashDb, { projectSlug }, 15), 15);
    crashDb.prepare(
      `INSERT INTO discovery_records (id, entity_key, title, summary, created_at, updated_at)
       VALUES ('disc_c1', 'item:rss:c1', 'Crash Test', 'Sum', ?, ?)`,
    ).run(now, now);
    crashDb.prepare(
      `INSERT INTO discovery_items (id, source, account_scope, raw_item_id, entity_key, title, summary, fetched_at, raw_json, discovery_id)
       VALUES ('ditm_c1', 'rss', 'public', 'c1', 'item:rss:c1', 'Crash Test', 'Sum', ?, '{}', 'disc_c1')`,
    ).run(now);
    crashDb.exec(`
      CREATE TRIGGER fail_v16_upgrade BEFORE UPDATE ON discovery_items
      BEGIN
        SELECT RAISE(ABORT, 'simulated_upgrade_crash');
      END;
    `);
    assert.throws(() => runSqliteMigrations(crashDb, { projectSlug }), /simulated_upgrade_crash/);
    assert.equal(getSchemaVersion(crashDb), 15, 'failed migration must roll back user_version cleanly');
    assert.equal(crashDb.prepare('PRAGMA integrity_check;').get().integrity_check, 'ok');

    crashDb.exec('DROP TRIGGER fail_v16_upgrade;');
    assert.equal(runSqliteMigrations(crashDb, { projectSlug }), LATEST_SCHEMA_VERSION);
    assert.equal(getSchemaVersion(crashDb), LATEST_SCHEMA_VERSION);
    crashDb.close();

    // 4. Old-binary refusal on newer schema version.
    const futureDb = new DatabaseSync(path.join(ws, 'future.db'));
    runSqliteMigrations(futureDb, { projectSlug });
    futureDb.exec(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1};`);
    assert.throws(() => runSqliteMigrations(futureDb, { projectSlug }), /Unsupported SQLite schema version/);
    futureDb.close();
  });
});

test('T26: Release check gates, Watchdog unhealthy auto-rollback preserving workspace/, and SQLite snapshot restore drill', async () => {
  const verifyScript = path.resolve('scripts/verify-release.mjs');
  const watchdogScript = path.resolve('dist/watchdog/supervisor.js');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  await withTempDir('kith-p2-t26-', async (dir) => {
    const repo = path.join(dir, 'repo');
    const wsDir = path.join(repo, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'sentinel.txt'), 'preserve-workspace-data\n', 'utf8');

    git(dir, 'init', repo);
    git(repo, 'config', 'user.email', 'test@kith.local');
    git(repo, 'config', 'user.name', 'Kith Test');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'workspace/\n.kith-stable-commit\n', 'utf8');

    // Commit 1: Healthy child process.
    const healthyChild = `
import http from 'node:http';
const port = Number(process.env.KITH_PORT);
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'x-kith-boot-id': process.env.KITH_BOOT_ID || '' });
  res.end(JSON.stringify({ ok: true }));
});
srv.listen(port, '127.0.0.1');
setInterval(() => {}, 5000);
`;
    fs.writeFileSync(path.join(repo, 'child.mjs'), healthyChild, 'utf8');
    git(repo, 'add', '.gitignore', 'child.mjs');
    git(repo, 'commit', '-m', 'stable release');
    const stableSha = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, '.kith-stable-commit'), `${stableSha}\n`, 'utf8');

    // Commit 2: Broken candidate (exits immediately -> unhealthy boot!).
    fs.writeFileSync(path.join(repo, 'child.mjs'), 'process.exit(1);\n', 'utf8');
    git(repo, 'add', 'child.mjs');
    git(repo, 'commit', '-m', 'bad candidate');
    const candidateSha = git(repo, 'rev-parse', 'HEAD');
    assert.notEqual(candidateSha, stableSha);

    // 1. verify-release.mjs check: passes when clean & HEAD^1 == stable; fails on mismatch, dirty tree, or tracked workspace.
    const passCheck = await spawnAsync(process.execPath, [verifyScript, 'check', candidateSha, stableSha], { cwd: repo });
    assert.equal(passCheck.code, 0, passCheck.stderr);

    const wrongStable = await spawnAsync(process.execPath, [verifyScript, 'check', candidateSha, '0'.repeat(40)], { cwd: repo });
    assert.notEqual(wrongStable.code, 0);

    fs.writeFileSync(path.join(repo, 'child.mjs'), 'process.exit(2);\n', 'utf8');
    const dirtyCheck = await spawnAsync(process.execPath, [verifyScript, 'check', candidateSha, stableSha], { cwd: repo });
    assert.notEqual(dirtyCheck.code, 0);
    git(repo, 'checkout', '--', 'child.mjs');

    // 2. Watchdog unhealthy boot auto-rolls back HEAD -> stableSha while keeping untracked workspace/ untouched!
    const port = await getFreePort();
    const res = await spawnAsync(process.execPath, [watchdogScript], {
      cwd: repo,
      env: {
        ...process.env,
        KITH_PORT: String(port),
        KITH_WATCHDOG_ONCE: '1',
        KITH_WATCHDOG_HEALTH_TIMEOUT_MS: '1500',
        KITH_WATCHDOG_ARGS: 'child.mjs',
        KITH_WATCHDOG_REBUILD_CMD: 'node -e ""',
      },
    });
    assert.equal(res.code, 0, `watchdog failed: ${res.stderr}`);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), stableSha, 'watchdog must roll back HEAD to stable commit');
    assert.equal(fs.readFileSync(path.join(wsDir, 'sentinel.txt'), 'utf8'), 'preserve-workspace-data\n');

    // 3. Snapshot backup & restore drill preserves confirmed external_actions with 0 duplicate outbound send.
    const liveDb = path.join(wsDir, 'kith.db');
    const snapDb = path.join(dir, 'snapshot.db');
    const bus = new EventBus();
    const s1 = createSqliteStorage(liveDb, wsDir);
    const guard1 = new ExternalActionGuard({ repo: s1.actions, eventBus: bus });
    const r = guard1.reserve({
      platform: 'cnblogs', account: 'owner', actionType: 'publish',
      content: 'Article content', publishIntentId: 'intent_snap_1',
    });
    assert.equal(r.allowed, true);
    guard1.finish({ actionId: r.actionId, status: 'confirmed', externalId: 'cn_123' }, { scopeId: 'main' });
    s1.close();

    const rawSnap = new DatabaseSync(liveDb);
    rawSnap.exec(`VACUUM INTO '${snapDb.replace(/'/g, "''")}';`);
    rawSnap.close();

    // Simulate corrupt primary DB, restore from snapshot.
    fs.writeFileSync(liveDb, 'corrupted-bytes', 'utf8');
    fs.copyFileSync(snapDb, liveDb);
    const s2 = createSqliteStorage(liveDb, wsDir);
    assert.equal(s2.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    const guard2 = new ExternalActionGuard({ repo: s2.actions, eventBus: bus });
    const dupCheck = guard2.reserve({
      platform: 'cnblogs', account: 'owner', actionType: 'publish',
      content: 'Rewritten content', publishIntentId: 'intent_snap_1',
    });
    assert.equal(dupCheck.allowed, false, 'restored snapshot must still block duplicate outbound intent');
    assert.equal(s2.actions.listRecent({}).length, 1);
    s2.close();
  });
});

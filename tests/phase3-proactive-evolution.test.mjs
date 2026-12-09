import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WslDockerSandbox } from '../dist/adapters/sandbox/wsl-docker-sandbox.js';
import { SqliteProactiveStore } from '../dist/adapters/storage/sqlite-proactive-store.js';
import { SqliteStore } from '../dist/adapters/storage/sqlite-store.js';
import { EvolutionService } from '../dist/domain/evolution/evolution-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeWritableTree(target) {
  if (!fs.existsSync(target)) return;
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target)) makeWritableTree(path.join(target, entry));
  }
  try { fs.chmodSync(target, 0o777); } catch {}
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p3-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      makeWritableTree(dir);
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

test('ProactiveEngine filters noise, enforces quiet hours/cooldown/budget, wakes notes, and attenuates ignored topics', async () => {
  await withTempDir(async (ws) => {
    const store = new SqliteStore(path.join(ws, 'kith.db'), ws);
    const pRepo = new SqliteProactiveStore(store.getRawDb());
    const bus = new EventBus();
    const mem = new MemoryService(ws, store, bus, false);
    mem.init();

    const notified = [];
    const engine = new ProactiveEngine(
      pRepo,
      mem,
      { async notify(t, b) { notified.push({ t, b }); } },
      bus,
      {
        quietStartHour: 23,
        quietEndHour: 8,
        maxDailyNonUrgent: 2,
        cooldownMs: 24 * 60 * 60 * 1000,
        salienceThreshold: 60,
        idleReflectionMs: 50,
      }
    );

    const daytime = new Date('2026-12-09T14:00:00');
    const s1 = await engine.ingestSignal(
      { signalKey: 'rss:1', source: 'rss', topicKey: 'kith', title: 'Minor news', detail: 'Low salience', salienceDelta: 25 },
      daytime
    );
    assert.equal(s1.accepted, true);
    assert.equal(s1.delivered, false);
    assert.equal(s1.item.status, 'drafted');

    const dup = await engine.ingestSignal(
      { signalKey: 'rss:1', source: 'rss', topicKey: 'kith', title: 'Minor news', detail: 'Low salience' },
      daytime
    );
    assert.equal(dup.accepted, false);

    const s2 = await engine.ingestSignal(
      { signalKey: 'rss:2', source: 'rss', topicKey: 'kith', title: 'Major update', detail: 'Solves blocker', salienceDelta: 40 },
      daytime
    );
    assert.equal(s2.delivered, true);
    assert.equal(notified.length, 1);

    const night = new Date('2026-12-09T23:30:00');
    const sNight = await engine.ingestSignal(
      { signalKey: 'gh:rel1', source: 'github', topicKey: 'acp', title: 'Night release', detail: 'New ACP', salienceDelta: 80 },
      night
    );
    assert.equal(sNight.delivered, false);
    assert.equal(sNight.item.status, 'queued');

    engine.scheduleWakeup({ topicKey: 'follow', note: 'Check trial result', wakeAtIso: '2026-12-10T01:00:00.000Z' });
    const flushed = await engine.checkTransitionWindow(new Date('2026-12-10T10:00:00'));
    assert.equal(flushed.length, 1);
    assert.equal(notified.length, 3);

    engine.recordFeedback('kith', 'ignored');
    const sPenalty = await engine.ingestSignal(
      { signalKey: 'rss:3', source: 'rss', topicKey: 'kith', title: 'Another', detail: 'Penalized', salienceDelta: 65 },
      new Date('2026-12-11T10:00:00')
    );
    assert.equal(sPenalty.delivered, false);

    engine.dispose();
    store.close();
  });
});

test('EvolutionService supports L1 skills, L2 sandboxed tools, and L3 worktree verify + watchdog guard + merge', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const wsDir = path.join(dir, 'ws');
    fs.mkdirSync(path.join(repoDir, 'src', 'contracts'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'src', 'watchdog'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'contracts', 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'watchdog', 'supervisor.ts'), 'export const w = 1;\n', 'utf8');

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const store = new SqliteStore(path.join(wsDir, 'kith.db'), wsDir);
    const evoRepo = new SqliteProactiveStore(store.getRawDb());
    const bus = new EventBus();
    const sbx = new WslDockerSandbox();
    const evo = new EvolutionService(repoDir, wsDir, evoRepo, sbx, bus);

    const l1 = evo.applyL1Skill('Daily Radar', 'Filter news against core', 'radar', '# Steps\n1. Filter\n');
    assert.equal(l1.status, 'applied');
    assert.equal(fs.existsSync(path.join(wsDir, 'skills', 'daily-radar', 'SKILL.md')), true);

    const l2 = await evo.validateAndRegisterL2Tool(
      'video-trim',
      'run.sh',
      'echo l2-tool-ok\n',
      'sh run.sh'
    );
    assert.equal(l2.status, 'applied');
    assert.equal(l2.checksPassed, true);

    const { run: l3Good, worktreePath: wtGood } = evo.createL3Worktree('add feature x');
    fs.writeFileSync(path.join(wtGood, 'src', 'contracts', 'a.ts'), 'export const a = 2;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: wtGood, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: a=2'], { cwd: wtGood, stdio: 'ignore' });
    const verified = evo.verifyL3Run(l3Good.id, [{ cmd: 'node', args: ['-e', 'process.exit(0)'] }]);
    assert.equal(verified.status, 'waiting_approval');
    assert.equal(verified.checksPassed, true);
    const merged = evo.approveAndMergeL3(l3Good.id);
    assert.equal(merged.status, 'applied');
    assert.match(fs.readFileSync(path.join(repoDir, 'src', 'contracts', 'a.ts'), 'utf8'), /export const a = 2/);

    const { run: l3Bad, worktreePath: wtBad } = evo.createL3Worktree('touch watchdog');
    fs.writeFileSync(path.join(wtBad, 'src', 'watchdog', 'supervisor.ts'), 'export const w = 99;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: wtBad, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'bad: touch watchdog'], { cwd: wtBad, stdio: 'ignore' });
    const blocked = evo.verifyL3Run(l3Bad.id, [{ cmd: 'node', args: ['-e', 'process.exit(0)'] }]);
    assert.equal(blocked.status, 'failed');
    assert.match(blocked.diffSummary, /src\/watchdog\//);
    evo.rejectL3Run(l3Bad.id);

    store.close();
  });
});

test('Watchdog supervisor rolls back broken commit to .kith-stable-commit and restarts healthy', async () => {
  await withTempDir(async (dir) => {
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'ignore' });

    const port = 3297;
    fs.writeFileSync(
      path.join(dir, 'app.mjs'),
      `import http from 'node:http';
const s = http.createServer((_req, res) => { res.statusCode = 200; res.end('ok'); });
s.listen(${port}, '127.0.0.1');
`,
      'utf8'
    );
    execFileSync('git', ['add', 'app.mjs'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'stable'], { cwd: dir, stdio: 'ignore' });
    const stableHash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(dir, '.kith-stable-commit'), stableHash + '\n', 'utf8');

    fs.writeFileSync(path.join(dir, 'app.mjs'), 'process.exit(1);\n', 'utf8');
    execFileSync('git', ['add', 'app.mjs'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'broken'], { cwd: dir, stdio: 'ignore' });

    const supervisorPath = path.join(REPO_ROOT, 'dist', 'watchdog', 'supervisor.js');
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [supervisorPath], {
        cwd: dir,
        env: {
          ...process.env,
          KITH_PORT: String(port),
          KITH_WATCHDOG_ARGS: 'app.mjs',
          KITH_WATCHDOG_HEALTH_TIMEOUT_MS: '2000',
          KITH_WATCHDOG_ONCE: '1',
        },
        stdio: 'pipe',
        windowsHide: true,
      });
      child.once('error', reject);
      child.once('exit', (code) => resolve(code));
    });

    assert.equal(exitCode, 0);
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(headAfter, stableHash);
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkArchitecture } from '../scripts/check-architecture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-arch-test-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('current repository passes architecture check', () => {
  const res = checkArchitecture(REPO_ROOT);
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.ok(res.filesChecked >= 100, `expected >=100 src files, got ${res.filesChecked}`);
});

test('valid layered fixture passes all checks', () => {
  const res = withTempRepo(
    {
      'src/contracts/ports.ts': 'export interface AgentPort { run(): Promise<void>; }\n',
      'src/kernel/loop.ts':
        "import type { AgentPort } from '../contracts/ports.js';\nimport { EventEmitter } from 'node:events';\nexport const x = EventEmitter;\n",
      'src/domain/memory/store.ts':
        "import { z } from 'zod';\nimport '../../contracts/ports.js';\nimport '../../kernel/loop.js';\nexport const s = z.string();\n",
      'src/runtime/chat-lane.ts':
        "import '../contracts/ports.js';\nimport '../domain/memory/store.js';\n",
      'src/adapters/storage/sqlite.ts':
        "import Database from 'better-sqlite3';\nimport '../../contracts/ports.js';\nexport const db = Database;\n",
      'src/adapters/engines/acp/acp-engine.ts':
        "import * as acp from '@agentclientprotocol/sdk';\nimport '../../../contracts/ports.js';\nexport const a = acp;\n",
      'src/watchdog/supervisor.ts': "import { spawn } from 'node:child_process';\nexport const s = spawn;\n",
      'src/main.ts':
        "import './runtime/chat-lane.js';\nimport './adapters/storage/sqlite.js';\nimport './adapters/engines/acp/acp-engine.js';\n",
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.equal(res.filesChecked, 8);
});

test('flags contracts importing node:* modules', () => {
  const res = withTempRepo(
    {
      'src/contracts/bad.ts': "import fs from 'node:fs';\nexport const f = fs;\n",
    },
    checkArchitecture
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.file === 'src/contracts/bad.ts' && v.rule === 'dependency-direction'));
});

test('flags kernel importing adapters', () => {
  const res = withTempRepo(
    {
      'src/adapters/storage/sqlite.ts': 'export const db = 1;\n',
      'src/kernel/bad.ts': "import { db } from '../adapters/storage/sqlite.js';\nexport const x = db;\n",
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, false);
  assert.match(res.violations[0].message, /kernel\/ cannot import adapters\//);
});

test('flags direct cross-domain imports', () => {
  const res = withTempRepo(
    {
      'src/domain/billing/ledger.ts': 'export const ledger = 1;\n',
      'src/domain/memory/bad.ts': "import { ledger } from '../billing/ledger.js';\nexport const x = ledger;\n",
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, false);
  assert.match(res.violations[0].message, /domain\/memory cannot directly import domain\/billing/);
});

test('flags runtime importing adapters', () => {
  const res = withTempRepo(
    {
      'src/adapters/channels/web.ts': 'export const web = 1;\n',
      'src/runtime/chat.ts': "import { web } from '../adapters/channels/web.js';\nexport const x = web;\n",
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, false);
  assert.match(res.violations[0].message, /runtime\/ cannot import adapters\//);
});

test('flags adapters/engines/acp importing opensandbox or adapters/sandbox', () => {
  const res = withTempRepo(
    {
      'src/adapters/sandbox/open.ts': 'export const s = 1;\n',
      'src/adapters/engines/acp/bad1.ts': "import { s } from '../../sandbox/open.js';\nexport const x = s;\n",
      'src/adapters/engines/acp/bad2.ts': "import { Sandbox } from '@aaif/opensandbox';\nexport const y = Sandbox;\n",
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations.length, 2);
});

test('flags better-sqlite3 and node:sqlite outside adapters/storage', () => {
  const res = withTempRepo(
    {
      'src/domain/memory/bad1.ts': "import Database from 'better-sqlite3';\nexport const db = Database;\n",
      'src/runtime/bad2.ts': "import { DatabaseSync } from 'node:sqlite';\nexport const db = DatabaseSync;\n",
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations.length, 2);
  assert.match(res.violations[0].message, /SQLite isolation/);
  assert.match(res.violations[1].message, /SQLite isolation/);
});

test('flags watchdog importing external package or contracts', () => {
  const res = withTempRepo(
    {
      'src/contracts/ports.ts': 'export const p = 1;\n',
      'src/watchdog/bad.ts': "import { p } from '../contracts/ports.js';\nimport { z } from 'zod';\nexport { p, z };\n",
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations.length, 2);
});

test('flags single file >300 lines, kernel >800 lines, and watchdog >80 lines', () => {
  const over300 = Array.from({ length: 301 }, (_, i) => `export const a${i} = ${i};`).join('\n') + '\n';
  const lines270 = Array.from({ length: 270 }, (_, i) => `export const k${i} = ${i};`).join('\n') + '\n';
  const lines85 = Array.from({ length: 85 }, (_, i) => `export const w${i} = ${i};`).join('\n') + '\n';

  const res = withTempRepo(
    {
      'src/contracts/big.ts': over300,
      'src/kernel/k1.ts': lines270,
      'src/kernel/k2.ts': lines270,
      'src/kernel/k3.ts': lines270,
      'src/watchdog/supervisor.ts': lines85,
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, false);
  const rules = res.violations.map((v) => v.rule);
  assert.ok(rules.includes('max-file-lines'));
  assert.ok(rules.includes('max-kernel-lines'));
  assert.ok(rules.includes('max-watchdog-lines'));
});

test('flags runtime child_process, disallowed runtime fs, and multi-statement line cramming', () => {
  const res = withTempRepo(
    {
      'src/runtime/doctor.ts': "import fs from 'node:fs';\nexport const ok = Boolean(fs);\n",
      'src/runtime/bad-cp.ts': "import { execFile } from 'node:child_process';\nexport const run = execFile;\n",
      'src/runtime/bad-fs.ts': "import fs from 'node:fs';\nexport const r = fs;\n",
      'src/runtime/bad-cram.ts': 'export function f() { const a = 1; const b = 2; return a + b; }\n',
    },
    (dir) => checkArchitecture(dir)
  );
  assert.equal(res.ok, false);
  const rules = res.violations.map((v) => v.rule);
  assert.ok(rules.includes('no-runtime-child-process'));
  assert.ok(rules.includes('no-runtime-fs'));
  assert.ok(rules.includes('max-statements-per-line'));
  assert.equal(res.violations.some((v) => v.file === 'src/runtime/doctor.ts'), false);
});

test('An executor cannot form a reverse import cycle even through erased TypeScript types', () => {
  const result = withTempRepo({
    'src/runtime/lane.ts': "import { run } from './worker.js';\nexport interface Manager { start(): void }",
    'src/runtime/worker.ts': "import type { Manager } from './lane.js';\nexport const run = (x: Manager) => x.start();",
  }, checkArchitecture);
  const cycle = result.violations.find(v => v.rule === 'dependency-cycle');
  assert.ok(cycle);
  assert.match(cycle.message, /runtime\/lane.*runtime\/worker.*runtime\/lane/);
});

test('Architecture checks parse literal imports, including dynamic imports, and ignore quoted examples', () => {
  const result = withTempRepo({
    'src/runtime/valid.ts': 'const sample = "require(\'node:fs\')";',
    'src/runtime/invalid.ts': "async function run() { await import(`node:fs`); }",
  }, checkArchitecture);
  assert.deepEqual(result.violations.map(v => v.file), ['src/runtime/invalid.ts']);
});

test('AST boundaries flag raw taskRepo.create, direct IM Notifier in domain/business modules, and hardcoded ops/test literals', () => {
  const clean = withTempRepo({
    'src/contracts/ports.ts': 'export interface NotifierPort { notify(): void }\n',
    'src/runtime/tasks/task-store-service.ts': 'export function admit(taskRepo: { create: (t: unknown) => void }, t: unknown) { taskRepo.create(t); }\n',
    'src/runtime/good.ts': 'export function dispatch(tasks: { dispatchTask: () => void }) { tasks.dispatchTask(); }\n',
    'src/domain/memory/good.ts': 'export const rule = "clean";\n',
    'src/runtime/permissions/permission-policy.ts': 'export const ok = "registered";\n',
  }, checkArchitecture);
  assert.equal(clean.ok, true, JSON.stringify(clean.violations));

  const bad = withTempRepo({
    'src/contracts/ports.ts': 'export interface NotifierPort { notify(): void }\n',
    'src/runtime/bypass.ts': 'export function bad(deps: { taskRepo: { create: (t: unknown) => void } }) { deps.taskRepo.create({}); }\n',
    'src/runtime/scatter.ts': 'export function badWait(ws: { updateWorkstream: (s: string, p: Record<string, unknown>) => void }) { ws.updateWorkstream("x", { waitFor: "user" }); }\n',
    'src/wiring/web.ts': "import { bad } from '../runtime/bypass.js';\nexport const w = bad;\n",
    'src/domain/memory/bad.ts': "import type { NotifierPort } from '../../contracts/ports.js';\nexport function send(n: NotifierPort) { n.notify(); }\n",
    'src/runtime/discovery-creation.ts': "export const target = 'douyin-ops';\n",
  }, checkArchitecture);
  assert.equal(bad.ok, false);
  const rules = bad.violations.map((v) => v.rule);
  assert.ok(rules.includes('no-raw-task-create'));
  assert.ok(rules.includes('no-scattered-workstream-wait-write'));
  assert.ok(rules.includes('no-im-notifier-in-business'));
  assert.ok(rules.includes('no-hardcoded-ops-in-core'));
  assert.equal(bad.violations.some((v) => v.file === 'src/wiring/web.ts'), false);
});

test('AST boundaries block .updateStatus() everywhere in src/ and direct task transition calls outside TaskLifecycleService', () => {
  const clean = withTempRepo({
    'src/contracts/ports.ts': 'export interface TaskRepo { runTransitionTx(): void }\n',
    'src/runtime/tasks/task-lifecycle-service.ts':
      'export class TaskLifecycleService { constructor(private taskRepo: { runTransitionTx: () => void }) {} go() { return this.taskRepo.runTransitionTx(); } }\n',
    'src/runtime/tasks/worker-assignment.ts':
      'export function run(lifecycle: { claim: () => void }, actionRepo: { finish: () => void }) { lifecycle.claim(); actionRepo.finish(); }\n',
  }, checkArchitecture);
  assert.equal(clean.ok, true, JSON.stringify(clean.violations));

  const bad = withTempRepo({
    'src/runtime/bad-update.ts':
      'export function f(taskRepo: { updateStatus: () => void }) { taskRepo.updateStatus(); }\n',
    'src/adapters/storage/bad-update.ts':
      'export function f(store: { updateStatus?: () => void }) { store.updateStatus?.(); }\n',
    'src/runtime/bad-tx.ts':
      'export function f(deps: { taskRepo: { runTransitionTx: () => void } }) { deps.taskRepo.runTransitionTx(); }\n',
    'src/runtime/bad-claim.ts':
      'export function f(taskRepo: { claim: () => void }) { taskRepo.claim(); }\n',
    'src/runtime/bad-finish.ts':
      'export function f(deps: { tasksRepo: { finish: () => void } }) { deps.tasksRepo.finish(); }\n',
  }, checkArchitecture);
  assert.equal(bad.ok, false);
  assert.ok(bad.violations.some((v) => v.file === 'src/runtime/bad-update.ts' && v.rule === 'no-task-update-status'));
  assert.ok(bad.violations.some((v) => v.file === 'src/adapters/storage/bad-update.ts' && v.rule === 'no-task-update-status'));
  assert.ok(bad.violations.some((v) => v.file === 'src/runtime/bad-tx.ts' && v.rule === 'no-direct-task-transition'));
  assert.ok(bad.violations.some((v) => v.file === 'src/runtime/bad-claim.ts' && v.rule === 'no-direct-task-transition'));
  assert.ok(bad.violations.some((v) => v.file === 'src/runtime/bad-finish.ts' && v.rule === 'no-direct-task-transition'));
});

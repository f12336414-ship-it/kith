import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkArchitecture } from '../scripts/check-architecture.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-arch-bounds-'));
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

test('current repository services/memory/src passes architecture check', () => {
  const res = checkArchitecture(REPO_ROOT);
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.ok(res.memoryFilesChecked >= 25, `expected >=25 memory files, got ${res.memoryFilesChecked}`);
});

test('valid services/memory/src fixture with node:* and relative imports passes', () => {
  const res = withTempRepo(
    {
      'services/memory/src/types.ts': 'export interface Item { id: string; }\n',
      'services/memory/src/store.ts':
        "import fs from 'node:fs';\nimport type { Item } from './types.js';\nexport function save(item: Item) { return Boolean(fs) && Boolean(item.id); }\n",
      'services/memory/src/helper.mjs': 'export const ok = true;\n',
    },
    checkArchitecture
  );
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.equal(res.filesChecked, 0);
  assert.equal(res.memoryFilesChecked, 3);
});

test('reports memoryFilesChecked: 0 when services/memory/src is absent', () => {
  const res = withTempRepo(
    {
      'src/contracts/ports.ts': 'export interface Port { ok: boolean; }\n',
    },
    checkArchitecture
  );
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.equal(res.filesChecked, 1);
  assert.equal(res.memoryFilesChecked, 0);
});

test('flags services/memory/src files exceeding 300 lines and >2 statements per line', () => {
  const over300 = Array.from({ length: 301 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  const res = withTempRepo(
    {
      'services/memory/src/oversized.ts': over300,
      'services/memory/src/crammed.ts': 'export function f() { const a = 1; const b = 2; return a + b; }\n',
    },
    checkArchitecture
  );
  assert.equal(res.ok, false);
  const rules = res.violations.map((v) => `${v.file}:${v.rule}`);
  assert.ok(rules.includes('services/memory/src/oversized.ts:max-file-lines'));
  assert.ok(rules.includes('services/memory/src/crammed.ts:max-statements-per-line'));
});

test('flags external npm packages and escaping relative imports in services/memory/src', () => {
  const res = withTempRepo(
    {
      'services/memory/src/pkg-static.ts': "import { z } from 'zod';\nexport const s = z;\n",
      'services/memory/src/pkg-dynamic.mjs': "export async function load() { return import('lodash'); }\n",
      'services/memory/src/escape.js': "import { x } from '../outside.js';\nexport { x };\n",
    },
    checkArchitecture
  );
  assert.equal(res.ok, false);
  const byFile = Object.fromEntries(res.violations.map((v) => [v.file, v.rule]));
  assert.equal(byFile['services/memory/src/pkg-static.ts'], 'no-external-packages');
  assert.equal(byFile['services/memory/src/pkg-dynamic.mjs'], 'no-external-packages');
  assert.equal(byFile['services/memory/src/escape.js'], 'dependency-direction');
});

test('flags dependency cycles in services/memory/src including erased type imports', () => {
  const res = withTempRepo(
    {
      'services/memory/src/a.ts': "import { b } from './b.js';\nexport interface A { id: string; }\nexport const run = () => b;\n",
      'services/memory/src/b.ts': "import type { A } from './a.js';\nexport const b = (x: A) => x.id;\n",
    },
    checkArchitecture
  );
  assert.equal(res.ok, false);
  const cycle = res.violations.find((v) => v.rule === 'dependency-cycle');
  assert.ok(cycle);
  assert.match(cycle.message, /services\/memory\/src\/a.*services\/memory\/src\/b.*services\/memory\/src\/a/);
});

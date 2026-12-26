import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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

test('current repository src/ passes architecture check', () => {
  const res = checkArchitecture(REPO_ROOT);
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.ok(res.filesChecked >= 100, `expected >=100 src files, got ${res.filesChecked}`);
});

test('flags src/ files exceeding 300 lines and >2 statements per line', () => {
  const over300 = Array.from({ length: 301 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  const res = withTempRepo(
    {
      'src/contracts/oversized.ts': over300,
      'src/contracts/crammed.ts': 'export function f() { const a = 1; const b = 2; return a + b; }\n',
    },
    checkArchitecture
  );
  assert.equal(res.ok, false);
  const rules = res.violations.map((v) => `${v.file}:${v.rule}`);
  assert.ok(rules.includes('src/contracts/oversized.ts:max-file-lines'));
  assert.ok(rules.includes('src/contracts/crammed.ts:max-statements-per-line'));
});

test('flags illegal layer imports in src/', () => {
  const res = withTempRepo(
    {
      'src/contracts/bad.ts': "import fs from 'node:fs';\nexport const f = fs;\n",
      'src/runtime/bad.ts': "import cp from 'node:child_process';\nexport const c = cp;\n",
    },
    checkArchitecture
  );
  assert.equal(res.ok, false);
  const rules = res.violations.map((v) => `${v.file}:${v.rule}`);
  assert.ok(rules.includes('src/contracts/bad.ts:dependency-direction'));
  assert.ok(rules.includes('src/runtime/bad.ts:no-runtime-child-process'));
});

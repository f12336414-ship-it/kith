import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_CONTEXT_SLOTS } from '../dist/kernel/context-budget.js';
import { mergeActiveConstraints } from '../dist/runtime/memory/constraint-compaction.js';
import { parseRuleClauses } from '../dist/runtime/memory/constraint-parser.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-b3a-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  });
}

test('Batch 3A: structured replace operation preserves revision semantics across 换成/用/直接用/统一用', () => {
  const cases = [
    ['日报以后别再用A方案，换成C方案', '日报换成C方案', 'a方案'],
    ['日报以后别再用A方案，用C方案', '日报用C方案', 'a方案'],
    ['日报别再用 A 方案了，直接用 C 方案', '日报直接用 C 方案', 'a 方案'],
    ['日报不用A方案，统一用C方案', '日报统一用C方案', 'a方案'],
  ];
  for (const [input, expectedBody, expectedPrev] of cases) {
    const parsed = parseRuleClauses(input, 'm3');
    assert.equal(parsed.length, 1, `input=${input}`);
    assert.equal(parsed[0].operation, 'replace', `operation for ${input}`);
    assert.equal(parsed[0].isRevision, true, `isRevision for ${input}`);
    assert.equal(parsed[0].object, '日报', `object for ${input}`);
    assert.equal(parsed[0].previousValue, expectedPrev, `previousValue for ${input}`);
    assert.equal(parsed[0].body, expectedBody, `body for ${input}`);

    const merged = mergeActiveConstraints(
      ['[msg:m1] 日报用A方案', '[msg:m2] 周报用B方案'],
      [{ id: 'm3', sessionId: 's', scopeId: 'main', role: 'user', content: input, createdAt: '2026-12-27T00:00:00.000Z' }],
    );
    const joined = merged.constraints.join('\n');
    assert.ok(!joined.includes('日报用A方案'), `old A must be evicted for ${input}: ${joined}`);
    assert.ok(joined.includes('周报用B方案'), `unrelated B must stay for ${input}: ${joined}`);
    assert.ok(joined.includes(expectedBody), `missing ${expectedBody} in ${joined}`);
  }
});

test('Batch 3A negative controls: hypothetical question and "不要改用 C" never evict A or introduce C as active', () => {
  assert.deepEqual(parseRuleClauses('如果换成 C 呢？', 'q1'), []);

  const merged = mergeActiveConstraints(
    ['[msg:m1] 日报用A方案', '[msg:m2] 周报用B方案'],
    [{ id: 'm3', sessionId: 's', scopeId: 'main', role: 'user', content: '日报不要改用C方案', createdAt: '2026-12-27T00:00:00.000Z' }],
  );
  const joined = merged.constraints.join('\n');
  assert.ok(joined.includes('日报用A方案'), `不要改用C must NOT evict A: ${joined}`);
  assert.ok(joined.includes('周报用B方案'), `不要改用C must NOT touch B: ${joined}`);
  assert.ok(joined.includes('日报不要改用C方案'), `deny rule should be retained: ${joined}`);
});

test('Batch 3A: rebuildScopeConstraints repairs corrupted derived constraints from raw user messages', async () => {
  await withTempDir((ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const ctx = new ChatContextManager({
        messageRepo: store.messages, maintenance: store.maintenance,
        slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 120, compactTriggerChars: 180 },
      });
      store.messages.append({ id: 'm1', sessionId: 's', scopeId: 'main', role: 'user', content: '日报用A方案，周报用B方案', createdAt: '2026-12-27T00:00:01.000Z' });
      store.messages.append({ id: 'm2', sessionId: 's', scopeId: 'main', role: 'user', content: '日报以后别再用A方案，用C方案', createdAt: '2026-12-27T00:00:02.000Z' });
      store.messages.saveScopeContext({
        scopeId: 'main',
        constraints: ['[msg:m1] 日报用A方案', '[msg:m1] 周报用B方案', '[msg:m2] 日报以后别换成C方案'],
        summaryText: '',
        updatedAt: '2026-12-27T00:00:03.000Z',
      });
      const rebuilt = ctx.rebuildScopeConstraints('main');
      const joined = rebuilt.join('\n');
      assert.ok(!joined.includes('日报用A方案'), joined);
      assert.ok(!joined.includes('别换成'), joined);
      assert.ok(joined.includes('日报用C方案'), joined);
      assert.ok(joined.includes('周报用B方案'), joined);
    } finally { store.close(); }
  });
});

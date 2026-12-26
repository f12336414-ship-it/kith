import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listApplicableActiveConstraints } from '../dist/constraints.js';
import { resolveDirectivePolarity } from '../dist/directives.js';
import { RuleBasedMemoryExtractor } from '../dist/extractor.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Negation forms always tighten directives and outrank permissive words', async () => {
  const dir = tmpDir('kith-b1-neg-');
  const store = new MemoryCoreStore(dir);
  const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor() });
  try {
    const cases = [
      { body: '以后不要自动发布。', polarity: 'forbid', enforcement: 'require_approval' },
      { body: '以后不允许自动发布。', polarity: 'forbid', enforcement: 'require_approval' },
      { body: '以后不可以自动发布。', polarity: 'forbid', enforcement: 'require_approval' },
      { body: '以后不能自动发布。', polarity: 'forbid', enforcement: 'require_approval' },
      { body: '禁止发布。', polarity: 'forbid', enforcement: 'forbid' },
      { body: '允许自动发布。', polarity: 'allow', enforcement: 'allow' },
    ];
    for (const [i, c] of cases.entries()) {
      const owner = `neg-${i}`;
      store.appendEvents(owner, 'probe', [{
        sourceEventId: `e${i}`, kind: 'chat.user', actor: 'user', body: c.body,
        occurredAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
        context: { originScope: 'main' },
      }]);
      await worker.extractPendingForOwner(owner);
      const active = listApplicableActiveConstraints(store, owner, { ownerId: owner, role: 'sync-writer' });
      assert.equal(active.length, 1, `expected 1 constraint for: ${c.body}`);
      assert.equal(active[0].polarity, c.polarity, `wrong polarity for: ${c.body}`);
      assert.equal(active[0].enforcement, c.enforcement, `wrong enforcement for: ${c.body}`);
      assert.equal(resolveDirectivePolarity(c.body), c.polarity);
    }

    assert.equal(resolveDirectivePolarity('如果允许自动发布，会怎么样？'), null);
    assert.equal(resolveDirectivePolarity('也许可以自动发布吧。'), null);
    assert.equal(resolveDirectivePolarity('不要放行，以后也不允许自动发布'), 'forbid');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Global active constraint is never truncated past 100 other workstream constraints', () => {
  const dir = tmpDir('kith-b1-trunc-');
  const store = new MemoryCoreStore(dir);
  const owner = 'trunc-owner';
  try {
    store.appendEvents(owner, 'probe', [{
      sourceEventId: 'global-ban', kind: 'chat.user', actor: 'user', body: '禁止发布。',
      occurredAt: '2026-01-01T00:00:00.000Z', context: { originScope: 'main' },
    }]);
    for (let i = 1; i <= 120; i++) {
      const wid = `dept-${i}`;
      store.registerWork(owner, wid, `project-${i}`, `项目${i}`);
      store.appendEvents(owner, 'probe', [{
        sourceEventId: `ws-${i}`, kind: 'chat.user', actor: 'user', body: '编辑草稿前必须先确认。',
        occurredAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
        context: { originScope: `ws:${wid}`, workId: wid },
      }]);
    }
    const syncList = listApplicableActiveConstraints(store, owner, { ownerId: owner, role: 'sync-writer' });
    assert.equal(syncList.length, 121);
    assert.ok(syncList.some((c) => c.appliesTo === 'global' && c.polarity === 'forbid' && c.actionCategory === 'publish'));

    const scopedList = listApplicableActiveConstraints(store, owner, { ownerId: owner, role: 'work-scoped-reader', workId: 'dept-1' });
    assert.equal(scopedList.length, 2);
    assert.ok(scopedList.some((c) => c.appliesTo === 'global' && c.polarity === 'forbid'));

    const limitedDisplay = listApplicableActiveConstraints(store, owner, { ownerId: owner, role: 'sync-writer' }, undefined, { limit: 10 });
    assert.equal(limitedDisplay.length, 10);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

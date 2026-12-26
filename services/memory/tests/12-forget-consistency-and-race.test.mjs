import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportArchive } from '../dist/archive.js';
import { HybridMemoryExtractor, OpenAICompatibleCognitionExtractor } from '../dist/cognition-llm.js';
import { consolidateOwnerMemory, listDigests } from '../dist/cognition-synthesis.js';
import { RuleBasedMemoryExtractor } from '../dist/extractor.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { MemoryQueryEngine } from '../dist/query.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const MARKER = '水杉计划';
const BODY = `我决定用 SQLite 作为主库，因为${MARKER}必须离线运行。`;
const CANDIDATE = {
  kind: 'decision',
  subject: '主库',
  subjectKey: 'decision:database:primary:global',
  appliesTo: 'global',
  value: BODY,
  evidenceQuote: BODY,
  modality: 'committed',
};

function makeHybrid(mode, replyFn) {
  return new HybridMemoryExtractor({
    mode,
    cognition: new OpenAICompatibleCognitionExtractor({
      model: 'mock',
      baseUrl: 'http://localhost.invalid',
      fetchImpl: async () => Response.json({
        choices: [{ message: { content: JSON.stringify({ items: await replyFn() }) } }],
      }),
    }),
  });
}

test('Forget clears metadata_json, shadow proposals, digests, and blocks export leaks', async () => {
  for (const mode of ['rule_only', 'shadow']) {
    const dir = tmpDir(`kith-b2-forget-${mode}-`);
    const out = tmpDir(`kith-b2-export-${mode}-`);
    const store = new MemoryCoreStore(dir);
    const owner = 'erase-owner';
    try {
      const extractor = mode === 'rule_only'
        ? new RuleBasedMemoryExtractor()
        : makeHybrid('shadow', async () => [CANDIDATE]);
      const worker = new MemoryJobWorker({ store, extractor });
      const [appended] = store.appendEvents(owner, 'synthetic', [{
        sourceEventId: 'e1', kind: 'chat.user', actor: 'user', body: BODY,
        occurredAt: '2026-01-01T00:00:00.000Z', context: { originScope: 'main' },
      }]);
      await worker.extractPendingForOwner(owner);
      consolidateOwnerMemory(store, owner);
      assert.equal(listDigests(store, owner).filter((d) => d.summary.includes(MARKER)).length, 1);

      store.forgetSource(owner, { targetKind: 'event', targetId: appended.eventId, operationId: 'op1' });
      assert.equal(store.db.prepare('SELECT count(*) n FROM memories WHERE instr(metadata_json, ?) > 0').get(MARKER).n, 0);
      assert.equal(store.db.prepare('SELECT count(*) n FROM cognition_proposals WHERE instr(value, ?) > 0 OR instr(metadata_json, ?) > 0').get(MARKER, MARKER).n, 0);
      assert.equal(listDigests(store, owner).filter((d) => d.summary.includes(MARKER)).length, 0);

      consolidateOwnerMemory(store, owner);
      assert.equal(listDigests(store, owner).filter((d) => d.summary.includes(MARKER)).length, 0);

      await exportArchive(store, out);
      const leakingFiles = fs.readdirSync(out)
        .filter((f) => f.endsWith('.jsonl') && fs.readFileSync(path.join(out, f), 'utf8').includes(MARKER));
      assert.deepEqual(leakingFiles, []);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  }
});

test('In-flight extraction returning after forget cannot resurrect deleted source or proposals', async () => {
  const dir = tmpDir('kith-b2-race-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'race-owner';
  const began = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const extractor = makeHybrid('shadow', async () => {
      began.resolve();
      await release.promise;
      return [CANDIDATE];
    });
    const worker = new MemoryJobWorker({ store, extractor });
    const [appended] = store.appendEvents(owner, 'synthetic', [{
      sourceEventId: 'r1', kind: 'chat.user', actor: 'user', body: BODY,
      occurredAt: '2026-01-01T00:00:00.000Z', context: { originScope: 'main' },
    }]);
    const inFlight = worker.extractPendingForOwner(owner);
    await began.promise;
    store.forgetSource(owner, { targetKind: 'event', targetId: appended.eventId, operationId: 'op-race' });
    release.resolve();
    await inFlight;

    assert.equal(store.db.prepare("SELECT count(*) n FROM memories WHERE status = 'active'").get().n, 0);
    assert.equal(store.db.prepare('SELECT count(*) n FROM cognition_proposals').get().n, 0);
    const hits = query.recall({ query: MARKER, limit: 5 }, { ownerId: owner, role: 'supervisor-reader' }).items;
    assert.equal(hits.length, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('exportArchive rejects a corrupted forgotten memory that still retains metadata_json', async () => {
  const dir = tmpDir('kith-b2-guard-');
  const out = tmpDir('kith-b2-guard-out-');
  const store = new MemoryCoreStore(dir);
  const owner = 'guard-owner';
  try {
    const [ev] = store.appendEvents(owner, 's', [{
      sourceEventId: 'g1', kind: 'chat.user', actor: 'user', body: BODY,
      occurredAt: '2026-01-01T00:00:00.000Z', context: { originScope: 'main' },
    }]);
    const mem = store.createMemory(owner, {
      kind: 'decision', subjectKey: 'decision:db:global', subject: '主库', value: BODY,
      appliesTo: 'global', basis: 'user_explicit', generatorVersion: 'test',
      validFrom: '2026-01-01T00:00:00.000Z', sourceEventIds: [ev.eventId],
      metadata: { evidenceQuote: BODY },
    });
    store.forgetSource(owner, { targetKind: 'memory', targetId: mem.memoryId, operationId: 'op-g1' });
    // Simulate legacy leaked metadata_json on a forgotten memory.
    store.db.prepare('UPDATE memories SET metadata_json = ? WHERE owner_id = ? AND memory_id = ?')
      .run(JSON.stringify({ evidenceQuote: BODY }), owner, mem.memoryId);
    await assert.rejects(() => exportArchive(store, out), (err) => err?.code === 'FORGET_LEAK_DETECTED');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

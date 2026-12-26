import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HybridMemoryExtractor, OpenAICompatibleCognitionExtractor } from '../dist/cognition-llm.js';
import { verifyClaimSupportedByQuote } from '../dist/cognition-verifier.js';
import { RuleBasedMemoryExtractor } from '../dist/extractor.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Undecided negation, meeting-minutes quote, and same-message reversal behave correctly', async () => {
  const base = '我决定用 SQLite 作为主库，因为水杉计划必须离线运行。';
  const cases = [
    {
      name: 'undecided negation',
      second: '我还没有决定用 PostgreSQL 作为主库。',
      expectInclude: 'SQLite',
      expectExclude: 'PostgreSQL',
    },
    {
      name: 'meeting minutes quote',
      second: '会议纪要里写着「我决定用 PostgreSQL 作为主库」。',
      expectInclude: 'SQLite',
      expectExclude: 'PostgreSQL',
    },
    {
      name: 'same-message reversal keeps last choice',
      second: '主库我决定用 PostgreSQL。算了，主库我决定用 DuckDB。',
      expectInclude: 'DuckDB',
      expectExclude: 'PostgreSQL',
    },
    {
      name: 'normal change works',
      second: '我决定用 PostgreSQL 作为主库。',
      expectInclude: 'PostgreSQL',
      expectExclude: 'SQLite',
    },
  ];
  for (const c of cases) {
    const dir = tmpDir('kith-b3-cls-');
    const store = new MemoryCoreStore(dir);
    const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor() });
    try {
      store.appendEvents('o', 's', [{ sourceEventId: '1', kind: 'chat.user', actor: 'user', body: base, occurredAt: '2026-01-01T00:00:00Z', context: { originScope: 'main' } }]);
      await worker.extractPendingForOwner('o');
      store.appendEvents('o', 's', [{ sourceEventId: '2', kind: 'chat.user', actor: 'user', body: c.second, occurredAt: '2026-01-02T00:00:00Z', context: { originScope: 'main' } }]);
      await worker.extractPendingForOwner('o');
      const active = store.db.prepare("SELECT value FROM memories WHERE owner_id = 'o' AND status = 'active'").all().map((r) => String(r.value));
      assert.ok(active.some((v) => v.includes(c.expectInclude)), `${c.name}: expected active ${c.expectInclude}, got ${JSON.stringify(active)}`);
      assert.ok(!active.some((v) => v.includes(c.expectExclude)), `${c.name}: did not expect active ${c.expectExclude}, got ${JSON.stringify(active)}`);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Quote-to-claim polarity and support verifier blocks contradictory verified_apply facts', async () => {
  assert.deepEqual(verifyClaimSupportedByQuote('我每天早晨都去跑步', '我从来不运动'), { ok: false, reason: 'claim_polarity_contradiction' });
  assert.deepEqual(verifyClaimSupportedByQuote('我每天早晨都去跑步', '我喜欢学习 Rust 编程'), { ok: false, reason: 'claim_not_supported_by_quote' });
  assert.deepEqual(verifyClaimSupportedByQuote('我每天早晨都去跑步', '每天早晨去跑步'), { ok: true });

  for (const mode of ['shadow', 'verified_apply']) {
    const dir = tmpDir(`kith-b3-ver-${mode}-`);
    const store = new MemoryCoreStore(dir);
    try {
      const hybrid = new HybridMemoryExtractor({
        mode,
        cognition: new OpenAICompatibleCognitionExtractor({
          model: 'mock',
          baseUrl: 'http://localhost.invalid',
          fetchImpl: async () => Response.json({
            choices: [{
              message: {
                content: JSON.stringify({
                  items: [{
                    kind: 'fact', subject: '运动习惯', subjectKey: 'fact:exercise:global', appliesTo: 'global',
                    value: '我从来不运动', evidenceQuote: '我每天早晨都去跑步', modality: 'committed',
                  }],
                }),
              },
            }],
          }),
        }),
      });
      const worker = new MemoryJobWorker({ store, extractor: hybrid });
      store.appendEvents('o', 's', [{ sourceEventId: 'f1', kind: 'chat.user', actor: 'user', body: '我每天早晨都去跑步。', occurredAt: '2026-01-01T00:00:00Z', context: { originScope: 'main' } }]);
      await worker.extractPendingForOwner('o');
      const active = store.db.prepare("SELECT value FROM memories WHERE status = 'active'").all().map((r) => String(r.value));
      assert.ok(!active.includes('我从来不运动'));
      const rej = store.db.prepare("SELECT reason FROM cognition_proposals WHERE status = 'rejected'").get();
      assert.equal(rej?.reason, 'claim_polarity_contradiction');
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Async cognition_extract queue never blocks Track 1 rule extraction or sidecar watermark', async () => {
  const dir = tmpDir('kith-b3-asyncq-');
  const store = new MemoryCoreStore(dir);
  const owner = 'q-owner';
  const began = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const cogExtractor = new OpenAICompatibleCognitionExtractor({
      model: 'mock',
      baseUrl: 'http://localhost.invalid',
      fetchImpl: async () => {
        began.resolve();
        await release.promise;
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                items: [{
                  kind: 'fact', subject: '个人偏好', subjectKey: 'fact:coffee:global', appliesTo: 'global',
                  value: '我喜欢喝美式咖啡', evidenceQuote: '我喜欢喝美式咖啡', modality: 'committed',
                }],
              }),
            },
          }],
        });
      },
    });
    const fakeSidecar = {
      name: 'mock',
      async ingest() { return { docId: 'd' }; },
      async recall() { return []; },
      async reflect() { return null; },
      async remove() {},
      async verifyRemoval() { return { clean: true, residualIds: [] }; },
      async rebuildBank() { return { rebuiltCount: 0 }; },
    };
    const worker = new MemoryJobWorker({
      store,
      sidecar: fakeSidecar,
      extractor: new RuleBasedMemoryExtractor(),
      cognition: { extractor: cogExtractor, mode: 'shadow' },
    });

    const [ev] = store.appendEvents(owner, 's', [{
      sourceEventId: 'q1', kind: 'chat.user', actor: 'user', body: '我喜欢喝美式咖啡。',
      occurredAt: '2026-01-01T00:00:00Z', context: { originScope: 'main' },
    }]);

    // Track 1 extracts and advances extractedThrough immediately without calling LLM.
    const ex = await worker.extractPendingForOwner(owner);
    assert.equal(ex.extractedEvents, 1);
    assert.equal(store.getEngineState(owner).extractedThrough, ev.seq);
    assert.equal(store.db.prepare("SELECT count(*) n FROM jobs WHERE action = 'cognition_extract' AND state = 'pending'").get().n, 1);

    // Sidecar index_event & index_memory finish and advance indexedThrough even while cognition_extract is still in-flight.
    const cogPromise = worker.processPendingCognitionJobs();
    await began.promise;

    const [ev2] = store.appendEvents(owner, 's', [{
      sourceEventId: 'q2', kind: 'chat.user', actor: 'user', body: '我决定用 SQLite 作为个人数据库。',
      occurredAt: '2026-01-02T00:00:00Z', context: { originScope: 'main' },
    }]);

    // tick() must complete without waiting on release.promise (2nd tick picks up newly created index_memory if clock ticked 1ms)
    const tickRes = await worker.tick();
    await worker.tick(new Date(Date.now() + 100).toISOString());
    assert.equal(tickRes.extractedEvents, 1);
    assert.equal(store.getEngineState(owner).extractedThrough, ev2.seq);
    assert.equal(store.getEngineState(owner).indexedThrough, store.currentSeq(owner));
    assert.equal(store.db.prepare("SELECT count(*) n FROM jobs WHERE action = 'cognition_extract' AND state = 'running'").get().n, 1);

    release.resolve();
    const cogRes = await cogPromise;
    assert.equal(cogRes.completed, 1);
    assert.equal(store.db.prepare("SELECT count(*) n FROM cognition_proposals WHERE status = 'shadow'").get().n, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Forgetting an event while async cognition_extract is in-flight prevents resurrection', async () => {
  const dir = tmpDir('kith-b3-forget-async-');
  const store = new MemoryCoreStore(dir);
  const owner = 'fa-owner';
  const marker = '秘密代号北极星';
  const began = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const cogExtractor = new OpenAICompatibleCognitionExtractor({
      model: 'mock',
      baseUrl: 'http://localhost.invalid',
      fetchImpl: async () => {
        began.resolve();
        await release.promise;
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                items: [{
                  kind: 'fact', subject: '保密项目', subjectKey: 'fact:secret:global', appliesTo: 'global',
                  value: `正在推进${marker}`, evidenceQuote: marker, modality: 'committed',
                }],
              }),
            },
          }],
        });
      },
    });
    const worker = new MemoryJobWorker({
      store,
      extractor: new RuleBasedMemoryExtractor(),
      cognition: { extractor: cogExtractor, mode: 'verified_apply' },
    });

    const [ev] = store.appendEvents(owner, 's', [{
      sourceEventId: 'fa1', kind: 'chat.user', actor: 'user', body: `正在推进${marker}。`,
      occurredAt: '2026-01-01T00:00:00Z', context: { originScope: 'main' },
    }]);
    await worker.extractPendingForOwner(owner);
    assert.equal(store.db.prepare("SELECT count(*) n FROM jobs WHERE action = 'cognition_extract' AND state = 'pending'").get().n, 1);

    const cogPromise = worker.processPendingCognitionJobs();
    await began.promise;
    store.forgetSource(owner, { targetKind: 'event', targetId: ev.eventId, operationId: 'forget-async-cog' });
    release.resolve();
    await cogPromise;

    assert.equal(store.db.prepare("SELECT count(*) n FROM memories WHERE status = 'active' AND instr(value, ?) > 0").get(marker).n, 0);
    assert.equal(store.db.prepare("SELECT count(*) n FROM cognition_proposals WHERE instr(value, ?) > 0 OR instr(COALESCE(metadata_json,''), ?) > 0").get(marker, marker).n, 0);
    assert.equal(store.db.prepare("SELECT count(*) n FROM jobs WHERE action = 'cognition_extract' AND state != 'done'").get().n, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

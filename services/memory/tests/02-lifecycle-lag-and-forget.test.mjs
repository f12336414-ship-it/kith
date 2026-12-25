import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportArchive, exportTombstoneLog, importArchive } from '../dist/archive.js';
import { MemoryQueryEngine } from '../dist/query.js';
import { MemoryCoreStore } from '../dist/store.js';
import { sha256Hex } from '../dist/tokenizer.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Optimistic revision conflict, bitemporal recall, and sidecar stale-revision suppression', () => {
  const dir = tmpDir('kith-mem-rev-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_rev';

  try {
    const [e1] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'msg:1', kind: 'user_message', actor: 'user',
      body: 'CSDN 允许自动发布', occurredAt: '2026-01-01T00:00:00.000Z',
    }]);
    const m1 = store.createMemory(owner, {
      memoryId: 'mem_csdn_pub', kind: 'preference', subjectKey: 'csdn:autopublish',
      subject: 'CSDN 自动发布策略', value: '允许自动发布', appliesTo: 'work_csdn',
      basis: 'user_explicit', generatorVersion: 'manual-v1',
      validFrom: '2026-01-01T00:00:00.000Z', sourceEventIds: [e1.eventId],
    });
    assert.equal(m1.revision, 1);

    const [e2] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'msg:2', kind: 'user_message', actor: 'user',
      body: '从 6 月 1 日起 CSDN 必须先审后发', occurredAt: '2026-06-01T00:00:00.000Z',
    }]);
    const m2 = store.correctMemory(owner, {
      memoryId: 'mem_csdn_pub', expectedRevision: 1, value: '禁止自动发布，必须先审后发',
      basis: 'user_explicit', effectiveFrom: '2026-06-01T00:00:00.000Z', sourceEventIds: [e2.eventId],
    });
    assert.equal(m2.revision, 2);

    assert.throws(() => store.correctMemory(owner, {
      memoryId: 'mem_csdn_pub', expectedRevision: 1, value: 'stale update',
      basis: 'user_explicit', effectiveFrom: '2026-07-01T00:00:00.000Z', sourceEventIds: [e2.eventId],
    }), /Expected revision 1, found 2/);

    // Simulate lagging Hindsight returning superseded rev 1 -> primary-store gate drops rev 1!
    const sup = { ownerId: owner, role: 'supervisor-reader' };
    const current = query.recall(
      { query: '自动发布', workHint: 'work_csdn' },
      sup,
      [{ targetKind: 'memory', targetId: 'mem_csdn_pub', revision: 1, score: 0.99 }]
    );
    assert.ok(current.items.every((i) => i.revision !== 1));
    assert.ok(current.items.some((i) => i.id === 'mem_csdn_pub' && i.revision === 2));

    // Bitemporal as_of query before 2026-06-01 returns rev 1.
    const historical = query.recall(
      { query: '自动发布', asOf: '2026-03-01T00:00:00.000Z' },
      sup
    );
    assert.ok(historical.items.some((i) => i.id === 'mem_csdn_pub' && i.revision === 1));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Natural-language reversal lag: un-extracted recency tail catches zero-overlap queries', () => {
  const dir = tmpDir('kith-mem-lag-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_lag';

  try {
    const [e1] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'msg:old', kind: 'user_message', actor: 'user',
      body: 'CSDN 可以直接自动发布', occurredAt: '2026-12-01T00:00:00.000Z',
    }]);
    store.createMemory(owner, {
      memoryId: 'mem_auto', kind: 'preference', subjectKey: 'csdn:auto',
      subject: 'CSDN 策略', value: '可以直接自动发布', appliesTo: 'work_csdn',
      basis: 'user_explicit', generatorVersion: 'v1',
      validFrom: '2026-12-01T00:00:00.000Z', sourceEventIds: [e1.eventId],
    });
    const prevSeq = store.currentSeq(owner);
    store.setEngineState(owner, { indexedThrough: prevSeq, extractedThrough: prevSeq, engineStatus: 'ok' });

    // User reverses rule in natural language; outbox clears after commit, but sidecar extraction has NOT run!
    const [reversal] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'msg:reversal', kind: 'user_message', actor: 'user',
      body: '以后不要自动发布', occurredAt: '2026-12-25T09:10:00.000Z',
      context: { workId: 'work_csdn' },
    }]);
    assert.ok(reversal.seq > prevSeq);

    // Regression: append 12 unrelated chitchat messages while extractedThrough stays behind!
    for (let i = 0; i < 12; i += 1) {
      store.appendEvents(owner, 'kith', [{
        sourceEventId: `msg:chitchat_${i}`, kind: 'user_message', actor: 'user',
        body: `今天天气真不错，随便聊聊第 ${i} 条日常`, occurredAt: `2026-12-25T09:${11 + i}:00.000Z`,
        context: { workId: 'work_csdn' },
      }]);
    }

    // 1. Query with ZERO lexical overlap ("处理这篇草稿") still retains the reversal directive!
    const workerAuth = { ownerId: owner, role: 'work-scoped-reader', workId: 'work_csdn' };
    const res = query.recall({ query: '处理这篇草稿', workHint: 'work_csdn' }, workerAuth);
    assert.equal(res.engineStatus, 'lagging');
    assert.equal(res.degraded, false); // normal async lag covered by tail scan
    assert.equal(res.tailScanned, true);
    assert.ok(res.recentUnextractedEvents.some((e) => e.id === reversal.eventId && e.text.includes('不要自动发布')));

    // 2. Query matching the OLD permissive memory ("自动发布") SUPPRESSES mem_auto!
    const conflictRes = query.recall({ query: '自动发布', workHint: 'work_csdn' }, workerAuth);
    assert.ok(conflictRes.items.every((i) => i.id !== 'mem_auto'), 'Stale permissive memory must be suppressed by newer un-extracted prohibition');
    assert.ok(conflictRes.suppressedStaleMemoryIds.includes('mem_auto'));
    assert.ok(conflictRes.recentUnextractedEvents.some((e) => e.id === reversal.eventId));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Playbook lifecycle events: excluded from active workers, historical_only for retrospective supervisor', () => {
  const dir = tmpDir('kith-mem-pb-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_pb';

  try {
    const [pbCreated, pbRetired] = store.appendEvents(owner, 'kith', [
      {
        sourceEventId: 'playbook:lesson_01:v1', kind: 'playbook_created', actor: 'kith-playbooks',
        body: '标题使用夸张悬念句式提高点击', occurredAt: '2026-10-01T00:00:00.000Z',
        context: { workId: 'work_csdn', taskId: 'task_1' },
        metadata: { version: 1, lifecycleStatus: 'trial' },
      },
      {
        sourceEventId: 'playbook:lesson_01:v2', kind: 'playbook_retired', actor: 'kith-playbooks',
        body: '标题使用夸张悬念句式提高点击；淘汰原因：连续 2 次试验导致跳出率上升',
        occurredAt: '2026-10-15T00:00:00.000Z',
        context: { workId: 'work_csdn', taskId: 'task_3' },
        metadata: { version: 2, lifecycleStatus: 'retired', wins: 0, trials: 2 },
      },
    ]);
    assert.ok(pbCreated.eventId && pbRetired.eventId);

    const workerAuth = { ownerId: owner, role: 'work-scoped-reader', workId: 'work_csdn' };
    const workerRes = query.recall(
      { query: '标题 悬念', workHint: 'work_csdn', includePlaybookHistory: true },
      workerAuth
    );
    assert.equal(workerRes.items.length, 0, 'Active worker must NOT receive playbook lifecycle events');

    // Regression: memory_source must also block active workers from reading retired playbook events!
    assert.throws(
      () => query.source({ targetKind: 'event', targetId: pbRetired.eventId }, workerAuth),
      (err) => err.code === 'FORBIDDEN' && err.statusCode === 403
    );

    const supRes = query.recall(
      { query: '标题 悬念', includePlaybookHistory: true },
      { ownerId: owner, role: 'supervisor-reader' }
    );
    assert.ok(supRes.items.some((i) => i.historicalOnly === true && i.lifecycleStatus === 'retired'));
    const supSrc = query.source({ targetKind: 'event', targetId: pbRetired.eventId }, { ownerId: owner, role: 'supervisor-reader' });
    assert.equal(supSrc.historicalOnly, true);
    assert.equal(supSrc.lifecycleStatus, 'retired');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Forget cascades, GCs unreferenced blob, writes zero-plaintext tombstone, and blocks replay & old-archive resurrection', async () => {
  const dir = tmpDir('kith-mem-fg-');
  const oldArc = tmpDir('kith-mem-fg-arc-');
  const tombPath = path.join(tmpDir('kith-mem-fg-tomb-'), 'tombstones.jsonl');
  const restoredDir = tmpDir('kith-mem-fg-restored-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_fg';

  try {
    const secretText = '绝密银行账号验证细节 99887766';
    const blobBytes = Buffer.from('PRIVATE_ATTACHMENT_BYTES');
    const digest = sha256Hex(blobBytes);
    store.blobs.putBuffer(digest, blobBytes);
    const art = store.registerArtifact(owner, {
      digest, bytes: blobBytes.byteLength, mediaType: 'text/plain',
      filename: 'secret.txt', category: 'user_attachment',
    });
    const [e1] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'msg:secret1', kind: 'user_message', actor: 'user',
      body: secretText, occurredAt: '2026-12-20T00:00:00.000Z',
      relations: [{ type: 'references', toKind: 'artifact', toId: art.artifactId }],
    }]);
    store.createMemory(owner, {
      memoryId: 'mem_secret', kind: 'fact', subjectKey: 'secret:bank',
      subject: '银行验证', value: secretText, appliesTo: 'global',
      basis: 'user_explicit', generatorVersion: 'v1',
      validFrom: '2026-12-20T00:00:00.000Z', sourceEventIds: [e1.eventId],
    });

    // Export an OLD archive BEFORE deletion.
    await exportArchive(store, oldArc);

    // Forget the source event.
    const fg = store.forgetSource(owner, { targetKind: 'event', targetId: e1.eventId, operationId: 'op_fg_1', reason: 'user request' });
    assert.equal(fg.deduplicated, false);
    assert.ok(fg.affectedEventIds.includes(e1.eventId));
    assert.ok(fg.revokedMemoryIds.includes('mem_secret'));
    assert.ok(fg.deletedBlobDigests.includes(digest));
    assert.equal(store.blobs.has(digest), false, 'Unreferenced blob must be deleted from disk');

    // Idempotent retry returns deduplicated=true.
    const fgRetry = store.forgetSource(owner, { targetKind: 'event', targetId: e1.eventId, operationId: 'op_fg_1' });
    assert.equal(fgRetry.deduplicated, true);

    // Tombstone contains zero plaintext.
    exportTombstoneLog(store, tombPath);
    const tombRaw = fs.readFileSync(tombPath, 'utf8');
    assert.equal(tombRaw.includes(secretText), false);
    assert.equal(tombRaw.includes('99887766'), false);

    // Replaying the original event is blocked!
    const [replay] = store.appendEvents(owner, 'kith', [{
      sourceEventId: 'msg:secret1', kind: 'user_message', actor: 'user',
      body: secretText, occurredAt: '2026-12-20T00:00:00.000Z',
    }]);
    assert.equal(replay.status, 'tombstoned');

    // Rebuilding FTS produces 0 hits.
    store.rebuildFts();
    const afterRecall = query.recall({ query: '银行账号' }, { ownerId: owner, role: 'supervisor-reader' });
    assert.equal(afterRecall.items.length, 0);

    // Regression: fail-closed restore by default AND reject non-existent tombstone file!
    assert.throws(() => importArchive(oldArc, restoredDir), (err) => err.code === 'TOMBSTONE_LOG_REQUIRED');
    assert.throws(
      () => importArchive(oldArc, restoredDir, { tombstoneLogPath: path.join(dir, 'does-not-exist.jsonl') }),
      (err) => err.code === 'TOMBSTONE_LOG_NOT_FOUND'
    );

    // Re-importing the OLD archive merged with latest tombstone log keeps deleted data unreadable!
    const imp = importArchive(oldArc, restoredDir, { tombstoneLogPath: tombPath });
    assert.ok(imp.suppressedTombstones >= 1);
    const restored = new MemoryCoreStore(restoredDir);
    try {
      const rq = new MemoryQueryEngine(restored);
      const rRes = rq.recall({ query: '银行账号' }, { ownerId: owner, role: 'supervisor-reader' });
      assert.equal(rRes.items.length, 0);
      assert.equal(restored.blobs.has(digest), false);
    } finally { restored.close(); }
  } finally {
    store.close();
    for (const d of [dir, oldArc, path.dirname(tombPath), restoredDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

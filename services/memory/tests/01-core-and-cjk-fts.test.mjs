import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportArchive } from '../dist/archive.js';
import { MemoryQueryEngine } from '../dist/query.js';
import { MemoryCoreStore } from '../dist/store.js';
import { sha256Hex } from '../dist/tokenizer.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 1: §1 X/CSDN scenario, provenance trace, and CJK FTS5 search', async () => {
  const dir = tmpDir('kith-mem-t1-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_main';
  const source = 'kith_mac_1';

  try {
    store.registerWork(owner, 'work_x', 'ws:x-ops', 'X Ops');
    store.registerWork(owner, 'work_csdn', 'ws:csdn', 'CSDN');

    const imgBytes = Buffer.from('FAKE_PNG_CHART_BYTES_FOR_X_RESEARCH_REPORT');
    const digest = sha256Hex(imgBytes);
    store.blobs.putBuffer(digest, imgBytes);
    const art = store.registerArtifact(owner, {
      digest, bytes: imgBytes.byteLength, mediaType: 'image/png',
      filename: 'x-research-chart.png', category: 'deliverable',
    });

    const [e1] = store.appendEvents(owner, source, [{
      sourceEventId: 'task:x1:receipt',
      kind: 'task_receipt',
      actor: 'workstream:x-ops',
      body: '上周 X 调研报告已交付，附图原始数据页 https://example.com/raw-data',
      occurredAt: '2026-12-18T08:00:00.000Z',
      context: { workId: 'work_x', taskId: 'task_x1', conversationId: 'ws:x-ops' },
      relations: [{ type: 'references', toKind: 'artifact', toId: art.artifactId }],
    }]);
    assert.equal(e1.status, 'inserted');
    // Link A1 -> E1 so provenance walk E5 -> E4 -> A1 -> E1 works directly.
    store.appendEvents(owner, source, [{
      sourceEventId: 'msg:u_0900',
      kind: 'user_message',
      actor: 'user',
      body: '把上周 X 调研里那张图用到 CSDN 草稿里，标出原始出处，先别发',
      occurredAt: '2026-12-25T09:00:00.000Z',
      context: { conversationId: 'main', turnId: 'turn_1' },
    }]);
    store.db.prepare(
      `INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'artifact', ?, 'produced_by', 'event', ?, ?)`
    ).run(owner, art.artifactId, e1.eventId, '2026-12-18T08:00:00.000Z');

    const [e3] = store.appendEvents(owner, source, [{
      sourceEventId: 'task:csdn1:created',
      kind: 'task_created',
      actor: 'supervisor',
      body: '派单 CSDN 工位撰写草稿并标注图出处，禁止发布',
      occurredAt: '2026-12-25T09:01:00.000Z',
      context: { workId: 'work_csdn', taskId: 'task_csdn1', conversationId: 'main', turnId: 'turn_1' },
      relations: [
        { type: 'derived_from', toKind: 'event', targetSourceId: source, targetSourceEventId: 'msg:u_0900' },
        { type: 'references', toKind: 'artifact', toId: art.artifactId },
      ],
    }]);
    const [e4] = store.appendEvents(owner, source, [{
      sourceEventId: 'task:csdn1:receipt',
      kind: 'task_receipt',
      actor: 'workstream:csdn',
      body: 'CSDN 草稿已完成，未发布，已引用原始图出处',
      occurredAt: '2026-12-25T09:05:00.000Z',
      context: { workId: 'work_csdn', taskId: 'task_csdn1', conversationId: 'ws:csdn' },
      relations: [
        { type: 'evidenced_by', toKind: 'event', toId: e3.eventId },
        { type: 'references', toKind: 'artifact', toId: art.artifactId },
      ],
    }]);
    const [e5] = store.appendEvents(owner, source, [{
      sourceEventId: 'msg:a_0906',
      kind: 'assistant_reply',
      actor: 'supervisor',
      body: '草稿已生成，尚未发布，等待审核。',
      occurredAt: '2026-12-25T09:06:00.000Z',
      context: { conversationId: 'main', turnId: 'turn_1' },
      relations: [{ type: 'derived_from', toKind: 'event', toId: e4.eventId }],
    }]);

    // Trace E5 -> E4 -> A1 -> E1 and E4 -> E3 -> E2
    const trace = query.traceProvenance(owner, 'event', e5.eventId);
    assert.ok(trace.nodes.includes(`event:${e4.eventId}`));
    assert.ok(trace.nodes.includes(`artifact:${art.artifactId}`));
    assert.ok(trace.nodes.includes(`event:${e1.eventId}`));
    assert.ok(trace.nodes.includes(`event:${e3.eventId}`));

    // CJK 1-char, 2-char, ASCII, and mixed searches all hit via zero-extension FTS5!
    const sup = { ownerId: owner, role: 'supervisor-reader' };
    for (const q of ['图', '上周', '出处', '草稿', '调研', 'X', 'CSDN', '上周 X 调研 图']) {
      const res = query.recall({ query: q, limit: 5 }, sup);
      assert.ok(res.items.length >= 1, `Expected FTS5 hit for query "${q}"`);
    }

    // Regression: CJK bigram cross-position false positive ("调研图" must NOT match "调研报告，另附研图")
    const [fpEv] = store.appendEvents(owner, source, [{
      sourceEventId: 'msg:fp_test',
      kind: 'user_message',
      actor: 'user',
      body: '这是一份调研报告，另附研图仅供参考',
      occurredAt: '2026-12-25T11:00:00.000Z',
    }]);
    const [exactEv] = store.appendEvents(owner, source, [{
      sourceEventId: 'msg:exact_test',
      kind: 'user_message',
      actor: 'user',
      body: '上周 X 调研图原始出处在这里',
      occurredAt: '2026-12-25T11:01:00.000Z',
    }]);
    const phraseRes = query.recall({ query: '调研图', limit: 10 }, sup);
    assert.ok(phraseRes.items.every((i) => i.id !== fpEv.eventId), 'Must NOT false-match split bigrams 调研报告…研图');
    assert.ok(phraseRes.items.some((i) => i.id === exactEv.eventId), 'Must match contiguous phrase 调研图');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('100x idempotent replay, conflict detection, and out-of-order pending relations', async () => {
  const dir = tmpDir('kith-mem-t2-');
  const archiveDir = tmpDir('kith-mem-t2-arc-');
  const store = new MemoryCoreStore(dir);
  const owner = 'owner_replay';
  const source = 'src_1';

  try {
    const sample = {
      sourceEventId: 'msg:idem_1',
      kind: 'user_message',
      actor: 'user',
      body: '以后 CSDN 稿子先审后发',
      occurredAt: '2026-12-25T10:00:00.000Z',
    };
    let firstId = '';
    for (let i = 0; i < 100; i += 1) {
      const [res] = store.appendEvents(owner, source, [sample]);
      if (i === 0) {
        assert.equal(res.status, 'inserted');
        firstId = res.eventId;
      } else {
        assert.equal(res.status, 'deduplicated');
        assert.equal(res.eventId, firstId);
      }
    }
    const cnt = Number(store.db.prepare('SELECT COUNT(*) AS c FROM events WHERE owner_id = ?').get(owner).c);
    assert.equal(cnt, 1);

    // Same source key with mutated body reports conflict and leaves original intact.
    const [conflict] = store.appendEvents(owner, source, [{ ...sample, body: 'tampered content' }]);
    assert.equal(conflict.status, 'conflict');
    assert.equal(store.getEventById(owner, firstId).body, '以后 CSDN 稿子先审后发');

    // Out-of-order forward reference: child arrives before parent, then resolves.
    const [lateChild] = store.appendEvents(owner, source, [{
      sourceEventId: 'evt:child',
      kind: 'task_receipt',
      actor: 'worker',
      body: 'late child',
      occurredAt: '2026-12-25T10:02:00.000Z',
      relations: [
        { type: 'derived_from', toKind: 'event', targetSourceId: source, targetSourceEventId: 'evt:parent' },
        { type: 'derived_from', toKind: 'event', targetSourceId: source, targetSourceEventId: 'evt:never_arrives' },
      ],
    }], -1000); // already past TTL for missing ref
    assert.equal(lateChild.status, 'inserted');
    store.appendEvents(owner, source, [{
      sourceEventId: 'evt:parent',
      kind: 'user_message',
      actor: 'user',
      body: 'late parent',
      occurredAt: '2026-12-25T10:01:00.000Z',
    }]);
    const resolved = store.db.prepare(`SELECT COUNT(*) AS c FROM relations WHERE owner_id = ? AND from_id = ?`).get(owner, lateChild.eventId).c;
    assert.equal(Number(resolved), 1);

    store.reconcileExpiredPendingRelations(owner);
    const manifest = await exportArchive(store, archiveDir);
    assert.equal(manifest.counts.gaps, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(archiveDir, { recursive: true, force: true });
  }
});

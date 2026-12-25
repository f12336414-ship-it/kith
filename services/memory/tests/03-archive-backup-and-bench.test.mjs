import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { exportArchive, exportTombstoneCheckpoint, exportTombstoneLog, importArchive, verifyArchive } from '../dist/archive.js';
import { MemoryQueryEngine } from '../dist/query.js';
import { MemoryCoreStore } from '../dist/store.js';
import { sha256Hex } from '../dist/tokenizer.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Empirical WAL proof: raw .db copy loses uncommitted checkpoint, Online Backup captures it', async () => {
  const dir = tmpDir('kith-mem-wal-');
  const rawCopy = path.join(dir, 'raw-copy.db');
  const arcDir = path.join(dir, 'archive');
  const store = new MemoryCoreStore(dir);
  try {
    // Checkpoint schema into main .db first, then disable autocheckpoint so only the new row stays in -wal.
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    store.db.exec('PRAGMA wal_autocheckpoint = 0;');
    const [ev] = store.appendEvents('owner_wal', 'kith', [{
      sourceEventId: 'msg:wal1', kind: 'user_message', actor: 'user',
      body: 'WAL 未 checkpoint 记录验证', occurredAt: '2026-12-25T01:00:00.000Z',
    }]);
    assert.equal(ev.status, 'inserted');
    fs.copyFileSync(store.dbPath, rawCopy);

    const liveCount = Number(store.db.prepare('SELECT COUNT(*) AS c FROM events').get().c);
    const copied = new DatabaseSync(rawCopy, { readOnly: true });
    let rawCopyCount = 0;
    try { rawCopyCount = Number(copied.prepare('SELECT COUNT(*) AS c FROM events').get().c); }
    finally { copied.close(); }

    const manifest = await exportArchive(store, arcDir);
    const snap = new DatabaseSync(path.join(arcDir, 'snapshot.db'), { readOnly: true });
    let backupCount = 0;
    try { backupCount = Number(snap.prepare('SELECT COUNT(*) AS c FROM events').get().c); }
    finally { snap.close(); }

    console.log(`[WAL proof] live=${liveCount}, rawCopy=${rawCopyCount}, onlineBackup=${backupCount}, seq=${manifest.snapshotSeq}`);
    assert.equal(liveCount, 1);
    assert.equal(rawCopyCount, 0, 'Expected raw .db copy to miss uncheckpointed WAL commit');
    assert.equal(backupCount, 1, 'Expected Online Backup snapshot to preserve committed WAL record');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Double roundtrip archive integrity, clean snapshot.db, tamper detection, and break-glass restore', async () => {
  const dir1 = tmpDir('kith-mem-rt1-');
  const arc1 = tmpDir('kith-mem-arc1-');
  const dir2 = tmpDir('kith-mem-rt2-');
  const arc2 = tmpDir('kith-mem-arc2-');
  const store1 = new MemoryCoreStore(dir1);

  try {
    const data = Buffer.from('ROUNDTRIP_ATTACHMENT_DATA_2046');
    const digest = sha256Hex(data);
    store1.blobs.putBuffer(digest, data);
    const art = store1.registerArtifact('owner_rt', {
      digest, bytes: data.byteLength, mediaType: 'text/plain',
      filename: 'rt.txt', category: 'deliverable',
    });
    const [e1] = store1.appendEvents('owner_rt', 'kith', [{
      sourceEventId: 'msg:rt1', kind: 'user_message', actor: 'user',
      body: '二十年后仍可完整读回的历史记录', occurredAt: '2026-12-25T02:00:00.000Z',
      relations: [{ type: 'references', toKind: 'artifact', toId: art.artifactId }],
    }]);

    const m1 = await exportArchive(store1, arc1);
    const v1 = verifyArchive(arc1);
    assert.equal(v1.ok, true, v1.errors.join('; '));

    // Break-glass enforcement test.
    assert.throws(() => importArchive(arc1, dir2, { requireTombstoneLog: true }), /tombstone/i);
    importArchive(arc1, dir2, { requireTombstoneLog: true, breakGlass: { by: 'owner', reason: 'disk loss drill' } });

    const store2 = new MemoryCoreStore(dir2);
    try {
      const auditCnt = Number(store2.db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE action = 'break_glass_restore'`).get().c);
      assert.equal(auditCnt, 1);
      assert.equal(store2.getEventById('owner_rt', e1.eventId).body, '二十年后仍可完整读回的历史记录');
      const m2 = await exportArchive(store2, arc2);
      assert.deepEqual(m2.counts, m1.counts);
      assert.equal(verifyArchive(arc2).ok, true);
    } finally { store2.close(); }

    // Regression: 1-byte tamper in optional snapshot.db mirror when PRESENT still fails verification!
    const snapPath = path.join(arc1, 'snapshot.db');
    const snapOrig = fs.readFileSync(snapPath);
    const snapTampered = Buffer.from(snapOrig);
    snapTampered[snapTampered.length - 1] ^= 0xff;
    fs.writeFileSync(snapPath, snapTampered);
    const vSnapTampered = verifyArchive(arc1);
    assert.equal(vSnapTampered.ok, false);
    assert.ok(vSnapTampered.errors.some((e) => e.includes('snapshot.db')));

    // Regression: deleting optional snapshot.db mirror STILL allows verify + canonical JSONL restore!
    fs.rmSync(snapPath);
    const vNoMirror = verifyArchive(arc1);
    assert.equal(vNoMirror.ok, true, vNoMirror.errors.join('; '));
    assert.equal(vNoMirror.mirrorPresent, false);
    assert.ok(vNoMirror.warnings.length >= 1);
    const dirNoMirror = tmpDir('kith-mem-nomirror-');
    try {
      const impNoMirror = importArchive(arc1, dirNoMirror, { breakGlass: { by: 'owner', reason: 'canonical jsonl restore drill' } });
      assert.equal(impNoMirror.mirrorPresent, false);
      assert.equal(impNoMirror.importedEvents, 1);
      const sNM = new MemoryCoreStore(dirNoMirror);
      try {
        assert.equal(sNM.getEventById('owner_rt', e1.eventId).body, '二十年后仍可完整读回的历史记录');
        assert.equal(sNM.blobs.has(digest), true);
      } finally { sNM.close(); }
    } finally { fs.rmSync(dirNoMirror, { recursive: true, force: true }); }

    // 1-byte tamper in events.jsonl is detected!
    const evPath = path.join(arc1, 'events.jsonl');
    const orig = fs.readFileSync(evPath);
    const tampered = Buffer.from(orig);
    tampered[0] = tampered[0] === 0x7b ? 0x20 : 0x7b;
    fs.writeFileSync(evPath, tampered);
    const vTampered = verifyArchive(arc1);
    assert.equal(vTampered.ok, false);
    assert.ok(vTampered.errors.some((e) => e.includes('Checksum mismatch: events.jsonl')));
    fs.writeFileSync(evPath, orig);

    // Missing blob is detected!
    fs.rmSync(path.join(arc1, 'blobs', digest.slice(0, 2), digest));
    const vMissing = verifyArchive(arc1);
    assert.equal(vMissing.ok, false);
    assert.ok(vMissing.errors.some((e) => e.includes('blobs/')));
  } finally {
    store1.close();
    for (const d of [dir1, arc1, dir2, arc2]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('Re-export removes deleted blobs, rejects stray blobs & non-archive dirs, restores pending_relations, and verifies tombstone checkpoint freshness', async () => {
  const dir = tmpDir('kith-mem-exp-');
  const reused = tmpDir('kith-mem-reused-');
  const nonEmpty = tmpDir('kith-mem-nonempty-');
  const restoredDir = tmpDir('kith-mem-res-');
  const logs = tmpDir('kith-mem-logs-');
  const store = new MemoryCoreStore(dir);
  try {
    fs.writeFileSync(path.join(nonEmpty, 'user-note.txt'), 'keep me', 'utf8');
    await assert.rejects(() => exportArchive(store, nonEmpty), (err) => err.code === 'EXPORT_DIR_NOT_EMPTY');
    assert.equal(fs.readFileSync(path.join(nonEmpty, 'user-note.txt'), 'utf8'), 'keep me');

    const payload = Buffer.from('DELETE_ME_BLOB');
    const digest = sha256Hex(payload);
    store.blobs.putBuffer(digest, payload);
    const art = store.registerArtifact('o', { digest, bytes: payload.length, mediaType: 'text/plain', filename: 'a.txt', category: 'user_attachment' });
    const [e1] = store.appendEvents('o', 's', [
      { sourceEventId: 'm1', kind: 'chat.user', actor: 'user', body: 'with blob', occurredAt: '2026-01-01T00:00:00Z', relations: [{ type: 'references', toKind: 'artifact', toId: art.artifactId }] },
      { sourceEventId: 'child', kind: 'chat.user', actor: 'user', body: 'pending child', occurredAt: '2026-01-01T00:01:00Z', relations: [{ type: 'derived_from', toKind: 'event', targetSourceId: 's', targetSourceEventId: 'late_parent' }] },
    ]);
    const origArc = tmpDir('kith-mem-orig-');
    try {
      await exportArchive(store, origArc);
      await exportArchive(store, reused);
      const staleLog = path.join(logs, 'stale.jsonl');
      exportTombstoneLog(store, staleLog);

      store.forgetSource('o', { targetKind: 'event', targetId: e1.eventId, operationId: 'op_del_blob' });
      const latestLog = path.join(logs, 'latest.jsonl');
      const latestCp = path.join(logs, 'latest.checkpoint.json');
      exportTombstoneLog(store, latestLog);
      exportTombstoneCheckpoint(store, latestCp);

      // Re-export to same archive directory must purge deleted blob cleanly.
      await exportArchive(store, reused);
      assert.equal(fs.existsSync(path.join(reused, 'blobs', digest.slice(0, 2), digest)), false);
      assert.equal(verifyArchive(reused).ok, true);

      // Stray unlisted blob fails verifyArchive.
      const strayDir = path.join(reused, 'blobs', 'ab');
      fs.mkdirSync(strayDir, { recursive: true });
      fs.writeFileSync(path.join(strayDir, 'ab' + '0'.repeat(62)), 'stray');
      const strayCheck = verifyArchive(reused);
      assert.equal(strayCheck.ok, false);
      assert.ok(strayCheck.errors.some((e) => e.includes('Unlisted extra blob')));

      // Stale tombstone log fails when freshness checkpoint is supplied.
      assert.throws(
        () => importArchive(origArc, restoredDir, { tombstoneLogPath: staleLog, tombstoneCheckpointPath: latestCp }),
        (err) => err.code === 'TOMBSTONE_LOG_STALE'
      );

      // Latest log + checkpoint restores pending_relations so late_parent resolves!
      importArchive(origArc, restoredDir, { tombstoneLogPath: latestLog, tombstoneCheckpointPath: latestCp });
      const restored = new MemoryCoreStore(restoredDir);
      try {
        assert.equal(Number(restored.db.prepare("SELECT COUNT(*) AS c FROM pending_relations WHERE status = 'pending'").get().c), 1);
        restored.appendEvents('o', 's', [{ sourceEventId: 'late_parent', kind: 'chat.user', actor: 'user', body: 'parent arrived', occurredAt: '2026-01-01T00:02:00Z' }]);
        assert.equal(Number(restored.db.prepare("SELECT COUNT(*) AS c FROM relations WHERE type = 'derived_from'").get().c), 1);
      } finally { restored.close(); }
    } finally { fs.rmSync(origArc, { recursive: true, force: true }); }
  } finally {
    store.close();
    for (const d of [dir, reused, nonEmpty, restoredDir, logs]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('Empirical benchmark: SQLite WAL write TPS & CJK FTS5 query p50/p95 latency over 1,000 events', () => {
  const dir = tmpDir('kith-mem-bench-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_bench';
  const auth = { ownerId: owner, role: 'supervisor-reader' };

  try {
    // Single-event transaction TPS (100 individual commits)
    const tSingleStart = performance.now();
    for (let i = 0; i < 100; i += 1) {
      store.appendEvents(owner, 'bench', [{
        sourceEventId: `single:${i}`, kind: 'user_message', actor: 'user',
        body: `单条写入压测记录 ${i}：上周 X 调研报告与 CSDN 草稿出处`,
        occurredAt: new Date(1766620800000 + i * 1000).toISOString(),
        context: { workId: i % 2 === 0 ? 'work_x' : 'work_csdn' },
      }]);
    }
    const singleMs = performance.now() - tSingleStart;
    const singleTps = Math.round((100 / singleMs) * 1000);

    // Batched transaction TPS (900 events in 9 batches of 100)
    const tBatchStart = performance.now();
    for (let b = 0; b < 9; b += 1) {
      const batch = Array.from({ length: 100 }, (_, j) => {
        const idx = b * 100 + j;
        return {
          sourceEventId: `batch:${idx}`, kind: 'task_receipt', actor: 'worker',
          body: `批量同步事件 ${idx}：关于 PostgreSQL、SQLite WAL、BGE-M3 与中文检索性能基准 ${idx % 7 === 0 ? '重要图片出处' : '常规日志'}`,
          occurredAt: new Date(1766622000000 + idx * 1000).toISOString(),
          context: { workId: idx % 3 === 0 ? 'work_x' : 'work_csdn' },
        };
      });
      store.appendEvents(owner, 'bench', batch);
    }
    const batchMs = performance.now() - tBatchStart;
    const batchTps = Math.round((900 / batchMs) * 1000);

    // CJK FTS5 latency over 1,000 events (60 mixed queries)
    const queries = ['图', '出处', '草稿', '上周 X', '重要图片', 'SQLite WAL'];
    const latencies = [];
    for (let r = 0; r < 10; r += 1) {
      for (const q of queries) {
        const s = performance.now();
        const res = query.recall({ query: q, limit: 5 }, auth);
        latencies.push(performance.now() - s);
        assert.ok(res.items.length >= 1, `Expected hit for ${q}`);
      }
    }
    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)].toFixed(2);
    const p95 = latencies[Math.floor(latencies.length * 0.95)].toFixed(2);
    console.log(`[Benchmark] WAL single=${singleTps} ev/s (${singleMs.toFixed(1)}ms/100) | batch(100)=${batchTps} ev/s (${batchMs.toFixed(1)}ms/900) | CJK-FTS5 p50=${p50}ms p95=${p95}ms`);
    assert.ok(Number(p95) < 100, `Expected FTS5 p95 < 100ms, got ${p95}ms`);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

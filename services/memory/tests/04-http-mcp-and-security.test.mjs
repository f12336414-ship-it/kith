import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportArchive } from '../dist/archive.js';
import { MemoryQueryEngine } from '../dist/query.js';
import { createMemoryHttpServer } from '../dist/server.js';
import { MemoryCoreStore } from '../dist/store.js';
import { sha256Hex } from '../dist/tokenizer.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function rpc(baseUrl, token, method, params) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return res.json();
}

test('HTTP REST streaming blobs, ACL isolation, Host/Origin guards, MCP role separation, and offline CLI', async () => {
  const dir = tmpDir('kith-mem-http-');
  const arcDir = tmpDir('kith-mem-http-arc-');
  const importedDir = tmpDir('kith-mem-http-imp-');
  const store = new MemoryCoreStore(dir);
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_sec';

  const tokens = new Map([
    ['tok_sync', { ownerId: owner, role: 'sync-writer', sourceId: 'kith_1' }],
    ['tok_sup', { ownerId: owner, role: 'supervisor-reader' }],
    ['tok_csdn', { ownerId: owner, role: 'work-scoped-reader', workId: 'work_csdn' }],
    ['tok_disc', { ownerId: owner, role: 'work-scoped-reader', workId: 'ws:discovery', restrictedNoPrivate: true }],
    ['tok_mut', { ownerId: owner, role: 'mutator' }],
    ['tok_admin', { ownerId: owner, role: 'admin' }],
  ]);

  const srv = createMemoryHttpServer({ store, query, tokens });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Origin guard rejects non-loopback Origin and cross-port loopback Origin; allows matching port.
    const badOrigin = await fetch(`${base}/v1/health`, {
      headers: { Authorization: 'Bearer tok_sup', Origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);
    const crossPortOrigin = await fetch(`${base}/v1/health`, {
      headers: { Authorization: 'Bearer tok_sup', Origin: `http://127.0.0.1:${port + 1}` },
    });
    assert.equal(crossPortOrigin.status, 403);
    const samePortOrigin = await fetch(`${base}/v1/health`, {
      headers: { Authorization: 'Bearer tok_sup', Origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(samePortOrigin.status, 200);

    // 2. Streaming PUT /v1/blobs/:sha256 for 2 MiB binary payload + Range GET.
    const payload = Buffer.alloc(2 * 1024 * 1024, 0x42);
    const digest = sha256Hex(payload);
    const putRes = await fetch(`${base}/v1/blobs/${digest}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer tok_sync' },
      body: payload,
    });
    assert.equal(putRes.status, 200);
    assert.equal((await putRes.json()).bytes, payload.byteLength);

    // 3. ephemeral_ui artifact is rejected!
    const ephRes = await fetch(`${base}/v1/sync/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_sync', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        artifacts: [{ digest, bytes: payload.byteLength, mediaType: 'image/png', filename: 'qr.png', category: 'ephemeral_ui' }],
      }),
    });
    assert.equal(ephRes.status, 400);
    assert.equal((await ephRes.json()).code, 'EPHEMERAL_ARTIFACT_REJECTED');

    // 4. Sync deliverable blob + x-ops private event + csdn event.
    const syncRes = await fetch(`${base}/v1/sync/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_sync', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        artifacts: [{ digest, bytes: payload.byteLength, mediaType: 'video/mp4', filename: 'demo.mp4', category: 'deliverable' }],
        events: [
          { sourceEventId: 'x:1', kind: 'task_receipt', actor: 'x-ops', body: 'X 平台私密运营策略报告', occurredAt: '2026-12-25T08:00:00Z', context: { workId: 'work_x' } },
          { sourceEventId: 'c:1', kind: 'task_receipt', actor: 'csdn', body: 'CSDN 草稿已保存', occurredAt: '2026-12-25T08:05:00Z', context: { workId: 'work_csdn' } },
        ],
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.results.length, 2);

    // Range GET works on raw bytes (including suffix Range: bytes=-16 and invalid bytes=-0).
    const rangeRes = await fetch(`${base}/v1/blobs/${digest}`, {
      headers: { Authorization: 'Bearer tok_sup', Range: 'bytes=0-1023' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 1024);
    const suffixRes = await fetch(`${base}/v1/blobs/${digest}`, {
      headers: { Authorization: 'Bearer tok_sup', Range: 'bytes=-16' },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get('content-range'), `bytes ${payload.byteLength - 16}-${payload.byteLength - 1}/${payload.byteLength}`);
    assert.equal((await suffixRes.arrayBuffer()).byteLength, 16);
    const badSuffix = await fetch(`${base}/v1/blobs/${digest}`, {
      headers: { Authorization: 'Bearer tok_sup', Range: 'bytes=-0' },
    });
    assert.equal(badSuffix.status, 416);

    // 5. Changes pagination works for sync-writer only.
    const changesDenied = await fetch(`${base}/v1/sync/changes`, { headers: { Authorization: 'Bearer tok_csdn' } });
    assert.equal(changesDenied.status, 403);
    const changesOk = await fetch(`${base}/v1/sync/changes?after_seq=0&limit=10`, { headers: { Authorization: 'Bearer tok_sync' } });
    assert.equal(changesOk.status, 200);
    assert.ok((await changesOk.json()).changes.length >= 2);

    // 6. Cross-work isolation: csdn token cannot read x-ops even with work_hint='work_x'.
    const crossWork = await rpc(base, 'tok_csdn', 'tools/call', {
      name: 'memory_recall',
      arguments: { query: '私密运营', work_hint: 'work_x' },
    });
    assert.equal(JSON.parse(crossWork.result.content[0].text).items.length, 0);

    // Discovery/restricted token gets zero private records.
    const discRes = await rpc(base, 'tok_disc', 'tools/call', {
      name: 'memory_recall',
      arguments: { query: 'CSDN 草稿' },
    });
    assert.equal(JSON.parse(discRes.result.content[0].text).items.length, 0);

    // 7. MCP tools/list separates read vs mutate and NEVER exposes memory_append!
    const supTools = (await rpc(base, 'tok_sup', 'tools/list')).result.tools.map((t) => t.name);
    assert.deepEqual(supTools.sort(), ['memory_recall', 'memory_reflect', 'memory_source', 'memory_timeline']);
    const deniedMut = await rpc(base, 'tok_sup', 'tools/call', { name: 'memory_forget', arguments: {} });
    assert.ok(deniedMut.error, 'supervisor-reader must not call memory_forget');
    const mutTools = (await rpc(base, 'tok_mut', 'tools/list')).result.tools.map((t) => t.name);
    assert.ok(mutTools.includes('memory_correct') && mutTools.includes('memory_forget'));
    assert.equal(mutTools.includes('memory_append'), false);

    // 8. Regression: MCP memory_source blocks active worker from reading retired playbook event!
    const [pbEvt] = store.appendEvents(owner, 'kith_1', [{
      sourceEventId: 'playbook:l9:v2', kind: 'playbook_retired', actor: 'kith-playbooks',
      body: '已淘汰旧策略内容', occurredAt: '2026-12-25T08:10:00Z',
      context: { workId: 'work_csdn' }, metadata: { version: 2, lifecycleStatus: 'retired' },
    }]);
    const workerPbSrc = await rpc(base, 'tok_csdn', 'tools/call', {
      name: 'memory_source', arguments: { target_kind: 'event', target_id: pbEvt.eventId },
    });
    assert.ok(workerPbSrc.error, 'work-scoped-reader must be denied memory_source on playbook_retired event');

    // 9. Export and run completely offline CLI (zero server, zero Kith, zero Hindsight/PG).
    await exportArchive(store, arcDir);
    const tombPath = path.join(arcDir, 'tombstones-live.jsonl');
    fs.writeFileSync(tombPath, '', 'utf8');
    srv.close();
    store.close();

    const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/cli.js');
    const verifyOut = JSON.parse(execFileSync(process.execPath, [cliPath, 'verify', arcDir], { encoding: 'utf8' }));
    assert.equal(verifyOut.ok, true);
    // CLI import is fail-closed without --tombstones or --break-glass, and rejects missing --tombstones file!
    assert.throws(() => execFileSync(process.execPath, [cliPath, 'import', arcDir, importedDir], { stdio: 'pipe' }));
    assert.throws(() => execFileSync(process.execPath, [cliPath, 'import', arcDir, importedDir, '--tombstones', path.join(arcDir, 'missing.jsonl')], { stdio: 'pipe' }));
    execFileSync(process.execPath, [cliPath, 'import', arcDir, importedDir, '--tombstones', tombPath], { encoding: 'utf8' });
    const queryOut = JSON.parse(execFileSync(process.execPath, [cliPath, 'query', importedDir, owner, '私密运营'], { encoding: 'utf8' }));
    assert.equal(queryOut.items.length, 1);
  } finally {
    try { srv.close(); } catch {}
    try { store.close(); } catch {}
    for (const d of [dir, arcDir, importedDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

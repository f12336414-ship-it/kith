import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startMemoryDaemon } from '../dist/daemon.js';
import { extractAttachmentRefs } from '../dist/kith-importer-files.js';
import { importKithWorkspace } from '../dist/kith-importer.js';
import { verifyKithMigration } from '../dist/kith-verify.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildSyntheticKithWorkspace(wsDir) {
  fs.mkdirSync(path.join(wsDir, 'archive'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'memory', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'artifacts', 'missions', 'm1'), { recursive: true });

  // Attachments: 3 real conventions + 3 ephemeral + 1 missing + 1 symlink escape.
  fs.writeFileSync(path.join(wsDir, 'artifacts', 'report.md'), '# Q4 报告\n内容详情', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'artifacts', 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  fs.writeFileSync(path.join(wsDir, 'artifacts', 'missions', 'm1', 'deliverable.txt'), 'mission deliverable body', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'artifacts', 'login-qr.png'), Buffer.from('qr-bytes'));
  fs.writeFileSync(path.join(wsDir, 'artifacts', 'captcha-check.png'), Buffer.from('cap-bytes'));
  fs.writeFileSync(path.join(wsDir, 'artifacts', 'screenshot-01.png'), Buffer.from('shot-bytes'));
  const outsideFile = path.join(path.dirname(wsDir), `outside-${path.basename(wsDir)}.txt`);
  fs.writeFileSync(outsideFile, 'secret outside workspace', 'utf8');
  fs.symlinkSync(outsideFile, path.join(wsDir, 'artifacts', 'escape-link.txt'));

  // Markdown docs with YAML frontmatter.
  fs.writeFileSync(
    path.join(wsDir, 'memory', 'core.md'),
    '---\ntitle: Core\nmode: strict\n---\n核心原则：先审后发，禁止自动外发。',
    'utf8'
  );
  fs.writeFileSync(path.join(wsDir, 'memory', 'inbox.md'), '收件箱待办：整理 X 平台选题', 'utf8');
  fs.writeFileSync(
    path.join(wsDir, 'memory', 'projects', 'x-ops.md'),
    '---\nworkstream: x-ops\n---\nX 运营手册：每日早间检查热点并参考 [图表](/api/artifacts?path=artifacts%2Fchart.png)',
    'utf8'
  );

  // Hot kith.db.
  const hot = new DatabaseSync(path.join(wsDir, 'kith.db'));
  hot.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, scope_id TEXT, role TEXT, content TEXT, artifact_path TEXT, created_at TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, scope_id TEXT, kind TEXT, title TEXT, status TEXT, payload_json TEXT, receipt_json TEXT, origin_kind TEXT, parent_task_id TEXT, human_check_reason TEXT, stop_generation INTEGER, capability_json TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE missions (id TEXT PRIMARY KEY, title TEXT, goal TEXT, origin_scope_id TEXT, status TEXT, summary TEXT, created_at TEXT);
    CREATE TABLE mission_nodes (id TEXT PRIMARY KEY, mission_id TEXT, title TEXT, objective TEXT, worker_type TEXT, target_slug TEXT, status TEXT, task_id TEXT, attempt INTEGER, output_summary TEXT, output_artifacts_json TEXT, created_at TEXT);
    CREATE TABLE workstreams (slug TEXT PRIMARY KEY, title TEXT, status TEXT, autonomy TEXT, cadence TEXT, updated_at TEXT);
    CREATE TABLE lessons (id TEXT PRIMARY KEY, scope TEXT, summary TEXT, detail TEXT, source_task_id TEXT, hit_count INTEGER, superseded_by TEXT, status TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE external_actions (id TEXT PRIMARY KEY, task_id TEXT, scope_id TEXT, platform TEXT, account TEXT, action_type TEXT, content_hash TEXT, title TEXT, target_hint TEXT, status TEXT, external_id TEXT, external_url TEXT, note TEXT, created_at TEXT, updated_at TEXT, target_key TEXT, evidence_source TEXT, publish_intent_id TEXT);
  `);
  hot.prepare('INSERT INTO workstreams VALUES (?,?,?,?,?,?)').run('x-ops', 'X 运营', 'active', 'guarded', 'daily', '2026-12-20T00:00:00Z');
  hot.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)').run('msg_1', 's1', 'ws:x-ops', 'user', '查看报告并跳过登录码 artifacts/login-qr.png 和缺文件 artifacts/missing-file.pdf', 'artifacts/report.md', '2026-12-20T01:00:00Z');
  hot.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)').run('msg_2', 's1', 'main', 'assistant', '安全拦截测试 [esc](/api/artifacts?path=artifacts%2Fescape-link.txt) 验证码 artifacts/captcha-check.png 截图 artifacts/screenshot-01.png', null, '2026-12-20T01:05:00Z');
  hot.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('t_1', 'ws:x-ops', 'worker', '发布草稿审核', 'done', '{"msg":"prepare"}', '{"summary":"草稿准备完成"}', 'user', null, null, 0, '{}', '2026-12-20T02:00:00Z', '2026-12-20T02:10:00Z');
  hot.prepare('INSERT INTO missions VALUES (?,?,?,?,?,?,?)').run('m_1', '季度复盘任务', '汇总数据', 'main', 'done', '产出于 artifacts/missions/m1/deliverable.txt', '2026-12-20T03:00:00Z');
  hot.prepare('INSERT INTO mission_nodes VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('mn_1', 'm_1', '整理附件', '输出报告', 'worker', 'x-ops', 'done', 't_1', 1, '已生成交付件', '["artifacts/missions/m1/deliverable.txt"]', '2026-12-20T03:05:00Z');
  hot.prepare('INSERT INTO lessons VALUES (?,?,?,?,?,?,?,?,?,?)').run('l_1', 'x-ops', '旧发布策略', '直接外发不再允许', 't_1', 3, 'l_2', 'retired', '2026-12-19T00:00:00Z', '2026-12-20T04:00:00Z');
  hot.prepare('INSERT INTO external_actions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('act_1', 't_1', 'ws:x-ops', 'csdn', 'm0_test', 'publish', 'hash1', '测试发布', null, 'confirmed', 'ext_173007336', 'https://blog.csdn.net/m0_test/article/details/173007336', 'ok', '2026-12-20T05:00:00Z', '2026-12-20T05:05:00Z', 'csdn:test-1', 'model_reported', null);
  hot.close();

  // Cold archive DB missing v15/human_check_reason columns.
  const cold = new DatabaseSync(path.join(wsDir, 'archive', '2026-09.db'));
  cold.exec(`
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, scope_id TEXT, role TEXT, content TEXT, artifact_path TEXT, created_at TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, scope_id TEXT, kind TEXT, title TEXT, status TEXT, payload_json TEXT, receipt_json TEXT, created_at TEXT, updated_at TEXT);
  `);
  cold.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)').run('cold_m1', 's0', 'main', 'user', '九十天前冷归档历史决策记录', null, '2026-09-10T08:00:00Z');
  cold.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?)').run('cold_t1', 'ws:x-ops', 'worker', '冷归档旧任务', 'done', '{}', '{"ok":true}', '2026-09-11T08:00:00Z', '2026-09-11T08:30:00Z');
  cold.close();

  return outsideFile;
}

async function rpc(baseUrl, token, method, params) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return res.json();
}

test('Kith historical workspace importer, idempotency, second independent MCP harness, and offline restore without snapshot.db', async () => {
  const wsDir = tmpDir('kith-hist-ws-');
  const memDir = tmpDir('kith-hist-mem-');
  const arcDir = tmpDir('kith-hist-arc-');
  const restoredDir = tmpDir('kith-hist-restored-');
  const outsideFile = buildSyntheticKithWorkspace(wsDir);
  const owner = 'owner_hist';
  const sourceId = 'kith_local';
  const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist/cli.js');

  try {
    // 1. First import.
    const store = new MemoryCoreStore(memDir);
    const first = await importKithWorkspace({ kithWorkspaceDir: wsDir, memoryStore: store, ownerId: owner, sourceId });
    assert.ok(first.inserted >= 10, `expected >= 10 events, got ${first.inserted}`);
    assert.equal(first.conflicts, 0);
    assert.equal(first.worksRegistered, 1);
    assert.deepEqual(first.coldArchivesScanned, ['2026-09.db']);
    assert.equal(first.artifactsImported, 3, 'should import report.md, chart.png, deliverable.txt');
    assert.ok(first.excludedEphemeral >= 3, 'should exclude qr, captcha, screenshot');

    // Verify gaps report: 5 missing cold columns + missing-file.pdf + symlink escape rejected.
    const missingColdCols = first.gaps.missingColumns.map((c) => c.column).sort();
    assert.deepEqual(missingColdCols, ['capability_json', 'human_check_reason', 'origin_kind', 'parent_task_id', 'stop_generation']);
    assert.ok(first.gaps.missingFiles.some((f) => f.path.includes('missing-file.pdf')));
    assert.ok(first.gaps.rejectedPaths.some((p) => p.reason === 'symlink' && p.path.includes('escape-link.txt')));

    // Verify YAML frontmatter stripped and canonical keys match live sync convention.
    const coreEvt = store.db.prepare('SELECT body FROM events WHERE owner_id = ? AND source_event_id = ?').get(owner, 'doc:core.md');
    assert.ok(coreEvt);
    assert.equal(coreEvt.body.includes('mode: strict'), false);
    assert.equal(coreEvt.body.includes('核心原则'), true);
    const projEvt = store.db.prepare('SELECT body FROM events WHERE owner_id = ? AND source_event_id = ?').get(owner, 'doc:project:x-ops');
    assert.ok(projEvt && !projEvt.body.includes('workstream: x-ops'));
    for (const key of ['message:msg_1', 'task:t_1:created', 'task:t_1:receipt', 'playbook:l_1:v1', 'external_action:act_1', 'doc:inbox.md', 'message:cold_m1']) {
      assert.ok(store.db.prepare('SELECT 1 FROM events WHERE owner_id = ? AND source_event_id = ?').get(owner, key), `missing canonical key ${key}`);
    }

    // 2. Re-import must be 100% idempotent (zero new inserts, zero conflicts).
    const second = await importKithWorkspace({ kithWorkspaceDir: wsDir, memoryStore: store, ownerId: owner, sourceId });
    assert.equal(second.inserted, 0);
    assert.equal(second.conflicts, 0);
    assert.equal(second.deduplicated, first.inserted);

    // 2b. Full migration verifier checks counts, blobs, search parity, and retired lesson isolation.
    const migCheck = await verifyKithMigration({ kithWorkspaceDir: wsDir, memoryStore: store, ownerId: owner, sourceId });
    assert.equal(migCheck.ok, true, JSON.stringify(migCheck.errors));
    assert.equal(migCheck.counts.external_actions.present, 1);
    assert.equal(migCheck.blobIntegrity.verified, 3);
    assert.equal(migCheck.blobIntegrity.ephemeralCount, 0);
    assert.equal(migCheck.searchParity.every((p) => p.ok), true);
    assert.equal(migCheck.retiredLessonIsolation.every((r) => r.ok), true);
    store.close();

    // 3. Issue tokens via CLI `token-issue`, then connect via a Second Independent Harness MCP client.
    const supIssued = JSON.parse(execFileSync(process.execPath, [cliPath, 'token-issue', memDir, owner, 'supervisor-reader', '--label', 'harness2-sup'], { encoding: 'utf8' }));
    const workerIssued = JSON.parse(execFileSync(process.execPath, [cliPath, 'token-issue', memDir, owner, 'work-scoped-reader', '--work-id', 'ws:other'], { encoding: 'utf8' }));

    const daemon = await startMemoryDaemon({ dataDir: memDir, port: 0, pollIntervalMs: 5000, registerSignalHandlers: false });
    try {
      const init = await rpc(daemon.url, supIssued.token, 'initialize', {});
      assert.equal(init.result.serverInfo.name, 'kith-memory-service');

      const coldRecall = await rpc(daemon.url, supIssued.token, 'tools/call', {
        name: 'memory_recall',
        arguments: { query: '冷归档历史决策' },
      });
      const coldItems = JSON.parse(coldRecall.result.content[0].text).items;
      assert.equal(coldItems.length, 1);

      const pbRecall = await rpc(daemon.url, supIssued.token, 'tools/call', {
        name: 'memory_recall',
        arguments: { query: '直接外发不再允许', include_playbook_history: true },
      });
      assert.equal(JSON.parse(pbRecall.result.content[0].text).items[0].historicalOnly, true);

      const refl = await rpc(daemon.url, supIssued.token, 'tools/call', {
        name: 'memory_reflect',
        arguments: { query: '核心原则' },
      });
      const reflBody = JSON.parse(refl.result.content[0].text);
      assert.equal(reflBody.basis, 'model_inferred');
      assert.equal(reflBody.saved, false);
      assert.ok(reflBody.citations.length >= 1);

      // Worker in ws:other cannot read x-ops private records, main private records, or memory_reflect.
      const crossWork = await rpc(daemon.url, workerIssued.token, 'tools/call', {
        name: 'memory_recall',
        arguments: { query: '发布草稿', work_hint: 'ws:x-ops' },
      });
      assert.equal(JSON.parse(crossWork.result.content[0].text).items.length, 0);
      const mainLeakRecall = await rpc(daemon.url, workerIssued.token, 'tools/call', {
        name: 'memory_recall',
        arguments: { query: '冷归档历史决策' },
      });
      assert.equal(JSON.parse(mainLeakRecall.result.content[0].text).items.length, 0);
      const mainLeakTl = await rpc(daemon.url, workerIssued.token, 'tools/call', {
        name: 'memory_timeline',
        arguments: { limit: 50 },
      });
      const leakedBodies = JSON.parse(mainLeakTl.result.content[0].text).events.map((e) => e.body);
      assert.equal(leakedBodies.some((b) => b.includes('冷归档历史决策') || b.includes('安全拦截测试')), false);
      const workerRefl = await rpc(daemon.url, workerIssued.token, 'tools/call', {
        name: 'memory_reflect',
        arguments: { query: '核心原则' },
      });
      assert.ok(workerRefl.error);
    } finally {
      await daemon.stop();
    }

    // 4. Offline CLI export -> delete snapshot.db -> verify -> import -> query historical data.
    execFileSync(process.execPath, [cliPath, 'export', memDir, arcDir], { encoding: 'utf8' });
    const tombPath = path.join(arcDir, 'tombstones.ext.jsonl');
    execFileSync(process.execPath, [cliPath, 'export-tombstones', memDir, tombPath], { encoding: 'utf8' });
    fs.rmSync(path.join(arcDir, 'snapshot.db'), { force: true });

    const verified = JSON.parse(execFileSync(process.execPath, [cliPath, 'verify', arcDir], { encoding: 'utf8' }));
    assert.equal(verified.ok, true);
    assert.equal(verified.mirrorPresent, false);
    assert.ok(verified.warnings.length >= 1);

    execFileSync(process.execPath, [cliPath, 'import', arcDir, restoredDir, '--tombstones', tombPath], { encoding: 'utf8' });
    const queryOut = JSON.parse(execFileSync(process.execPath, [cliPath, 'query', restoredDir, owner, '冷归档历史决策'], { encoding: 'utf8' }));
    assert.equal(queryOut.items.length, 1);
  } finally {
    fs.rmSync(outsideFile, { force: true });
    for (const d of [wsDir, memDir, arcDir, restoredDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('extractAttachmentRefs stops before CJK/fullwidth punctuation/closing brackets and skips globs and directory refs', () => {
  const sample = [
    '见 artifacts/a.md，后续还有 artifacts/b.png。以及 artifacts/c.json、artifacts/d.txt；',
    '详情：artifacts/e.md！是否已审：artifacts/f.md？',
    '括号（artifacts/g.md）与【artifacts/h.md】和《artifacts/i.md》',
    '引号“artifacts/j.md”与‘artifacts/k.md’',
    '紧邻中文 artifacts/l.md已发布',
    '闭合括号 (artifacts/m.md) [artifacts/n.md] {artifacts/o.md}',
    '通配符 artifacts/x-ops/discoveries-*.json 和 artifacts/x-ops/item-?.json',
    '目录引用 artifacts/csdn-ops/ 以及 artifacts/x-ops/，详见上方',
    '目录中文 artifacts/docs/说明.md',
    'API [link](/api/artifacts?path=artifacts%2Fp.png） [dir](/api/artifacts?path=artifacts%2Fcsdn-ops%2F) [glob](/api/artifacts?path=artifacts%2Fx-*.json)',
  ].join('\n');

  const refs = extractAttachmentRefs(sample).sort();
  assert.deepEqual(refs, [
    'artifacts/a.md',
    'artifacts/b.png',
    'artifacts/c.json',
    'artifacts/d.txt',
    'artifacts/e.md',
    'artifacts/f.md',
    'artifacts/g.md',
    'artifacts/h.md',
    'artifacts/i.md',
    'artifacts/j.md',
    'artifacts/k.md',
    'artifacts/l.md',
    'artifacts/m.md',
    'artifacts/n.md',
    'artifacts/o.md',
    'artifacts/p.png',
  ]);
});

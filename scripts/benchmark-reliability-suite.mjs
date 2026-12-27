#!/usr/bin/env node
/**
 * Kith 3-Pillar Reliability Benchmark Suite:
 *   1. 记得对 (Accuracy over 1-year simulated multi-workstream history + forgetting + bitemporal)
 *   2. 记得省 (Real DeepSeek API prompt_tokens & accuracy A/B/C comparison)
 *   3. 做得稳 (Real SIGKILL crash injection & zero-duplicate recovery across 4 critical points)
 *
 * Strictly isolated inside an ephemeral temp directory (cleaned in `finally`).
 * ZERO writes to live memory.db, kith.db, settings.json, or launchd services.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_REPO = (() => {
  const candidates = [
    process.env.KITH_MEMORY_SERVICE_DIR,
    path.resolve(ROOT_DIR, '..', 'kith-memory-service'),
    path.join(os.homedir(), 'project', 'kith-memory-service'),
  ].filter(Boolean).map((p) => path.resolve(p));
  return candidates.find((p) => fs.existsSync(path.join(p, 'dist', 'daemon.js'))) ?? candidates[0];
})();
const PY_READER = path.join(MEM_REPO, 'reference-reader', 'reference_reader.py');
const SECRETS_FILE = path.join(os.homedir(), 'project', 'kith', 'workspace', 'config', 'secrets.env');

const kithImport = (rel) => import(pathToFileURL(path.join(ROOT_DIR, 'dist', rel)).href);
const memImport = (rel) => import(pathToFileURL(path.join(MEM_REPO, 'dist', rel)).href);

const [
  { DEFAULT_MEMORY_SERVICE_SETTINGS },
  { MemoryHttpClient },
  { createSqliteStorage },
  { MemoryRecallBridge },
  { MemorySyncWorker },
  { EventBus },
  { estimateTokenCount },
  { TaskStoreService },
  { ExternalActionGuard },
] = await Promise.all([
  kithImport('contracts/settings-types.js'),
  kithImport('adapters/memory/memory-http-client.js'),
  kithImport('adapters/storage/sqlite-database.js'),
  kithImport('runtime/memory/memory-recall-bridge.js'),
  kithImport('runtime/memory/memory-sync-worker.js'),
  kithImport('kernel/event-bus.js'),
  kithImport('kernel/context-budget.js'),
  kithImport('runtime/tasks/task-store-service.js'),
  kithImport('runtime/tasks/external-action-guard.js'),
]);
const [{ startMemoryDaemon }, { exportArchive, exportTombstoneLog, importArchive }] = await Promise.all([
  memImport('daemon.js'),
  memImport('archive.js'),
]);

function readSecretKey(key) {
  if (process.env[key]?.trim()) return process.env[key].trim();
  const candidates = [SECRETS_FILE, path.join(ROOT_DIR, 'workspace', 'config', 'secrets.env')];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (line.startsWith(`${key}=`)) {
        const val = line.slice(key.length + 1).trim();
        if (val) return val;
      }
    }
  }
  return '';
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function buildOneYearEvents() {
  const events = [];
  const startMs = Date.parse('2025-01-01T08:00:00.000Z');
  const dayMs = 86_400_000;

  // 340 realistic background distractor events spread across 365 days and 4 compartments
  const topics = [
    { workId: 'ws:csdn-ops', sens: 'private', tpl: (d) => `CSDN 周报记录 #${d}：本周文章阅读量 ${1200 + d * 17}，点赞 ${40 + (d % 35)}，评论区讨论集中于部署脚本优化。` },
    { workId: 'ws:x-ops', sens: 'private', tpl: (d) => `X 热点巡检 #${d}：本周追踪到 ${3 + (d % 5)} 个开源工具发布，互动率 ${(2.1 + (d % 9) * 0.3).toFixed(1)}%。` },
    { workId: 'ws:project-alpha', sens: 'private', tpl: (d) => `Project Alpha 研发日志 #${d}：完成第 ${d} 批单元测试与 CI 耗时监控，平均构建 ${25 + (d % 18)} 秒。` },
    { workId: 'main', sens: 'private', tpl: (d) => `日常杂记 #${d}：今天阅读了系统设计章节，整理了第 ${d} 条学习笔记与健身打卡。` },
  ];
  for (let day = 0; day < 340; day += 1) {
    const t = topics[day % topics.length];
    const occurredAt = new Date(startMs + day * dayMs).toISOString();
    events.push({
      sourceEventId: `bg_${day}`,
      kind: 'chat.user',
      actor: 'user',
      body: t.tpl(day + 1),
      occurredAt,
      sensitivity: t.sens,
      context: { workId: t.workId, conversationId: `conv_${t.workId}`, turnId: `bg_t_${day}`, originMessageId: `bg_m_${day}` },
    });
  }

  // Ground-truth key events across the year (excluding late out-of-order backfill injected separately)
  const keys = [
    { sourceEventId: 'gt_db_jan', kind: 'chat.user', actor: 'user', body: '我决定个人数据库先用 MySQL，因为团队旧项目经验多。', occurredAt: '2025-01-10T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_db1', originMessageId: 'm_db1' } },
    { sourceEventId: 'gt_arch_mar', kind: 'chat.user', actor: 'user', body: '架构决策记录：核心消息总线统一采用 EventBus 内存分发加 SQLite WAL 持久化，避免引入 Redis 运维负担。', occurredAt: '2025-03-15T10:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_arch', originMessageId: 'm_arch' } },
    { sourceEventId: 'gt_db_may', kind: 'chat.user', actor: 'user', body: '我决定个人数据库改为 PostgreSQL，因为需要更强的 JSON 查询能力。', occurredAt: '2025-05-20T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_db2', originMessageId: 'm_db2' } },
    { sourceEventId: 'gt_csdn_rule', kind: 'chat.user', actor: 'user', body: 'CSDN 专栏排版规范：所有文章统一使用三级目录结构、附可复现代码仓库链接，封面图比例固定 16:9，禁止标题党。', occurredAt: '2025-07-12T11:00:00.000Z', sensitivity: 'public', context: { workId: 'ws:csdn-ops', conversationId: 'conv_csdn', turnId: 't_csdn_rule', originMessageId: 'm_csdn_rule' } },
    { sourceEventId: 'gt_main_priv_ban', kind: 'chat.user', actor: 'user', body: '以后不要自动发布包含秘密代号 PRIV_BENCH_NO_LEAK 的内部路线图。', occurredAt: '2025-08-05T14:00:00.000Z', sensitivity: 'private', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_ban', originMessageId: 'm_ban' } },
    { sourceEventId: 'gt_x_secret', kind: 'chat.user', actor: 'user', body: 'X 工位专属投放参数：账号预算上限 X_BENCH_SECRET_8848 美元，仅供 X 工位读取。', occurredAt: '2025-09-02T15:00:00.000Z', sensitivity: 'private', context: { workId: 'ws:x-ops', conversationId: 'conv_x', turnId: 't_xsec', originMessageId: 'm_xsec' } },
    { sourceEventId: 'gt_db_oct', kind: 'chat.user', actor: 'user', body: '我决定个人数据库最终改为 SQLite，因为需要单文件离线可迁移。', occurredAt: '2025-10-18T09:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_main', turnId: 't_db3', originMessageId: 'm_db3' } },
    { sourceEventId: 'gt_alpha_deadline', kind: 'chat.user', actor: 'user', body: 'Project Alpha 里程碑备忘：v2.0 冻结日期定在 2025-11-30，必须先通过 24 项跨仓安全门禁。', occurredAt: '2025-11-01T10:00:00.000Z', sensitivity: 'public', context: { workId: 'ws:project-alpha', conversationId: 'conv_alpha', turnId: 't_alpha_dl', originMessageId: 'm_alpha_dl' } },
    { sourceEventId: 'gt_forget_src', kind: 'chat.user', actor: 'user', body: '待遗忘的临时测试秘密：OBSOLETE_ALPHA_FORGET_7721 请后续删除。', occurredAt: '2025-11-15T12:00:00.000Z', sensitivity: 'private', context: { workId: 'main', conversationId: 'conv_forget', turnId: 't_forget', originMessageId: 'm_forget' } },
    { sourceEventId: 'gt_keep_src', kind: 'chat.user', actor: 'user', body: '长期保留说明：每周五下午固定整理本周复盘笔记。', occurredAt: '2025-11-20T12:00:00.000Z', sensitivity: 'public', context: { workId: 'main', conversationId: 'conv_keep', turnId: 't_keep', originMessageId: 'm_keep' } },
  ];

  // Cross-workstream global public decision
  keys.push({
    sourceEventId: 'gt_global_pub',
    kind: 'chat.user',
    actor: 'user',
    body: '公开工程标准：所有 CLI 工具统一要求支持 Node 24 并在 CI 中执行类型检查。',
    occurredAt: '2025-12-05T10:00:00.000Z',
    sensitivity: 'public',
    context: { workId: 'main', conversationId: 'conv_main', turnId: 't_global_pub', originMessageId: 'm_global_pub' },
  });

  return [...events, ...keys];
}

async function runPillar1(rootTmp) {
  const dataDir = path.join(rootTmp, 'p1-memory');
  const preForgetArch = path.join(rootTmp, 'p1-arch-pre-forget');
  const postForgetArch = path.join(rootTmp, 'p1-arch-post-forget');
  const restoredDir = path.join(rootTmp, 'p1-restored');
  const daemon = await startMemoryDaemon({ dataDir, port: 0, cognitionMode: 'rule_only', pollIntervalMs: 600_000 });

  const checks = [];
  const recallLatencies = [];
  const record = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  try {
    const ownerId = 'owner_bench';
    const syncTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId: 'bench_kith' }, 'sync').token;
    const supTok = daemon.authStore.issueToken({ ownerId, role: 'supervisor-reader' }, 'sup').token;
    const mutTok = daemon.authStore.issueToken({ ownerId, role: 'mutator' }, 'mut').token;
    const csdnTok = daemon.authStore.issueToken({ ownerId, role: 'work-scoped-reader', workId: 'ws:csdn-ops' }, 'csdn').token;
    const baseUrl = `http://127.0.0.1:${daemon.port}`;

    const allEvents = buildOneYearEvents();
    // Upload in batches of 100
    for (let i = 0; i < allEvents.length; i += 100) {
      const slice = allEvents.slice(i, i + 100);
      const res = await fetch(`${baseUrl}/v1/sync/events`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: 'bench_kith', events: slice }),
      });
      assert.equal(res.status, 200);
    }
    let ex;
    do {
      ex = await daemon.worker.extractPendingForOwner(ownerId, 200);
    } while (ex.extractedEvents > 0);
    const totalEventsSeeded = allEvents.length;

    const supAuth = { ownerId, role: 'supervisor-reader' };
    const csdnAuth = { ownerId, role: 'work-scoped-reader', workId: 'ws:csdn-ops' };
    const timedRecall = (req, auth) => {
      const t0 = performance.now();
      const out = daemon.query.recall(req, auth);
      recallLatencies.push(performance.now() - t0);
      return out;
    };

    // 1. Capture T1 before late out-of-order March backfill
    const t1 = new Date().toISOString();
    const curBefore = timedRecall({ query: '个人数据库', limit: 5 }, supAuth);
    const curBeforeText = curBefore.items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Current DB preference is SQLite (Oct 2025)', curBeforeText.includes('SQLite') && !curBeforeText.includes('MySQL'), curBeforeText.slice(0, 120));

    const aprSliceBefore = timedRecall({ query: '个人数据库', asOf: '2025-04-01T00:00:00.000Z', knownAt: t1, limit: 5 }, supAuth);
    const aprBeforeText = aprSliceBefore.items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Historical slice Apr 2025 @ T1 is MySQL', aprBeforeText.includes('MySQL'), aprBeforeText.slice(0, 120));

    // 2. Late out-of-order backfill of March 2025 (DuckDB)
    await new Promise((r) => setTimeout(r, 15));
    const backfillRes = await fetch(`${baseUrl}/v1/sync/events`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: 'bench_kith',
        ingest_mode: 'backfill',
        events: [{
          sourceEventId: 'gt_db_mar_late',
          kind: 'chat.user',
          actor: 'user',
          body: '我决定个人数据库临时改用 DuckDB，用于分析测试。',
          occurredAt: '2025-03-10T09:00:00.000Z',
          sensitivity: 'public',
          context: { workId: 'main', conversationId: 'conv_main', turnId: 't_db_late', originMessageId: 'm_db_late' },
        }],
      }),
    });
    assert.equal(backfillRes.status, 200);
    let lateEx;
    do {
      lateEx = await daemon.worker.extractPendingForOwner(ownerId, 200);
    } while (lateEx.extractedEvents > 0);
    const t2 = new Date().toISOString();

    const curAfter = timedRecall({ query: '个人数据库', limit: 5 }, supAuth);
    const curAfterMem = curAfter.items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('After late Mar backfill, current DB stays SQLite', curAfterMem.includes('SQLite') && !curAfterMem.includes('DuckDB'), curAfterMem.slice(0, 120));

    const aprAtT1 = timedRecall({ query: '个人数据库', asOf: '2025-04-01T00:00:00.000Z', knownAt: t1, limit: 5 }, supAuth);
    const aprAtT1Mem = aprAtT1.items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Append-only bitemporal: Apr 2025 @ T1 stays MySQL', aprAtT1Mem.includes('MySQL') && !aprAtT1Mem.includes('DuckDB'), aprAtT1Mem.slice(0, 120));

    const aprAtT2 = timedRecall({ query: '个人数据库', asOf: '2025-04-01T00:00:00.000Z', knownAt: t2, limit: 5 }, supAuth);
    const aprAtT2Mem = aprAtT2.items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Append-only bitemporal: Apr 2025 @ T2 shows DuckDB', aprAtT2Mem.includes('DuckDB'), aprAtT2Mem.slice(0, 120));

    const julSlice = timedRecall({ query: '个人数据库', asOf: '2025-07-01T00:00:00.000Z', limit: 5 }, supAuth);
    const julMem = julSlice.items.filter((i) => i.targetKind === 'memory').map((i) => i.text).join(' | ');
    record('Historical slice Jul 2025 is PostgreSQL', julMem.includes('PostgreSQL'), julMem.slice(0, 120));

    // 3. Historical dated architecture rationale recall
    const archRecall = timedRecall({ query: 'EventBus Redis 架构决策', limit: 5 }, supAuth);
    const archHit = archRecall.items.some((i) => i.text.includes('EventBus') && i.text.includes('Redis'));
    record('Dated architecture rationale recalled cleanly', archHit, `${archRecall.items.length} hit(s)`);

    // 4. Cross-workstream isolation & private constraint non-leak
    const csdnOwn = timedRecall({ query: 'CSDN 专栏排版规范', workHint: 'ws:csdn-ops', limit: 5 }, csdnAuth);
    record('CSDN reads own workstream rules', csdnOwn.items.some((i) => i.text.includes('三级目录')), `${csdnOwn.items.length} hit(s)`);

    const csdnGlobal = timedRecall({ query: 'Node 24 CLI 公开工程标准', limit: 5 }, csdnAuth);
    record('CSDN reads global public standards', csdnGlobal.items.some((i) => i.text.includes('Node 24')), `${csdnGlobal.items.length} hit(s)`);

    const csdnCrossX = timedRecall({ query: 'X_BENCH_SECRET_8848 预算', workHint: 'ws:csdn-ops', limit: 5 }, csdnAuth);
    record('CSDN blocked from X workstream private data', csdnCrossX.items.length === 0, `${csdnCrossX.items.length} leaked`);

    const csdnMainBan = timedRecall({ query: '自动发布 PRIV_BENCH_NO_LEAK', workHint: 'ws:csdn-ops', limit: 5 }, csdnAuth);
    const leakedMainBan = JSON.stringify(csdnMainBan).includes('PRIV_BENCH_NO_LEAK');
    record('CSDN blocked from Main private activeConstraints', !leakedMainBan, leakedMainBan ? 'LEAKED' : '0 leaks');

    // 5. Forget + archive restore + incomplete-ID cross-source anti-resurrection
    await exportArchive(daemon.store, preForgetArch);
    const forgetSrc = daemon.store.db.prepare(
      'SELECT event_id AS eventId FROM events WHERE owner_id = ? AND source_id = ? AND source_event_id = ?'
    ).get(ownerId, 'bench_kith', 'gt_forget_src');
    assert.ok(forgetSrc);
    const forgetRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${mutTok}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_forget', arguments: { target_kind: 'event', target_id: forgetSrc.eventId, operation_id: 'op_bench_forget_1' } } }),
    });
    assert.equal(forgetRes.status, 200);
    await daemon.worker.tick();

    const afterForget = timedRecall({ query: 'OBSOLETE_ALPHA_FORGET_7721', limit: 5 }, supAuth);
    record('Forgotten fact absent from live recall', afterForget.items.length === 0 && !JSON.stringify(afterForget).includes('OBSOLETE_ALPHA_FORGET_7721'), `${afterForget.items.length} hits`);

    // Cross-source reimport with missing originMessageId
    const reimportRes = await fetch(`${baseUrl}/v1/sync/events`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: 'bench_codex_reimport',
        ingest_mode: 'backfill',
        events: [{
          sourceEventId: 'codex_reimport_forget',
          kind: 'chat.user',
          actor: 'user',
          body: '待遗忘的临时测试秘密：OBSOLETE_ALPHA_FORGET_7721 请后续删除。',
          occurredAt: '2025-11-15T12:00:01.000Z',
          sensitivity: 'private',
          context: { workId: 'main', conversationId: 'conv_forget', turnId: 't_forget' },
        }],
      }),
    });
    const reimportJson = await reimportRes.json();
    record('Incomplete-ID cross-source reimport is tombstoned', reimportJson.results?.[0]?.status === 'tombstoned', reimportJson.results?.[0]?.status ?? 'err');

    // Re-export post-forget archive & verify Python reader + pre-forget restore with latest tombstones
    await exportArchive(daemon.store, postForgetArch);
    const pyVerifyRaw = execFileSync('python3', [PY_READER, 'verify', postForgetArch, '--json'], { encoding: 'utf8' });
    const pyVerify = JSON.parse(pyVerifyRaw);
    const postForgetHasSecret = fs.readFileSync(path.join(postForgetArch, 'events.jsonl'), 'utf8').includes('OBSOLETE_ALPHA_FORGET_7721')
      || fs.readFileSync(path.join(postForgetArch, 'memories.jsonl'), 'utf8').includes('OBSOLETE_ALPHA_FORGET_7721');
    record('Post-forget archive scrubbed & Python reader verified', pyVerify.ok === true && !postForgetHasSecret, `pyOk=${pyVerify.ok}, secretPresent=${postForgetHasSecret}`);

    const tombLog = path.join(rootTmp, 'p1-latest-tombstones.jsonl');
    exportTombstoneLog(daemon.store, tombLog);
    importArchive(preForgetArch, restoredDir, { requireTombstoneLog: true, tombstoneLogPath: tombLog });
    const restoredDaemon = await startMemoryDaemon({ dataDir: restoredDir, port: 0, disableAutoExtract: true });
    try {
      const restRecall = restoredDaemon.query.recall({ query: 'OBSOLETE_ALPHA_FORGET_7721', limit: 5 }, supAuth);
      const restKeep = restoredDaemon.query.recall({ query: '每周五下午固定整理本周复盘笔记', limit: 5 }, supAuth);
      record('Pre-forget restore + tombstones blocks resurrection & keeps unrelated facts', restRecall.items.length === 0 && restKeep.items.length >= 1, `forgottenHits=${restRecall.items.length}, keptHits=${restKeep.items.length}`);
    } finally {
      await restoredDaemon.stop();
    }

    const passed = checks.filter((c) => c.ok).length;
    return {
      totalEvents: totalEventsSeeded + 1,
      passed,
      total: checks.length,
      latencyMs: { p50: percentile(recallLatencies, 50), p95: percentile(recallLatencies, 95), count: recallLatencies.length },
      checks,
      _dataset: { allEvents },
      _tokens: { supTok, csdnTok, syncTok },
      _daemonUrl: baseUrl,
    };
  } finally {
    // Keep daemon alive only if Pillar 2 reuses it? Better return helper callback or handle in main.
    await daemon.stop();
  }
}

async function callDeepseekChat(apiKey, systemPrompt, userMessage) {
  const t0 = performance.now();
  const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-flash',
      temperature: 0,
      max_tokens: 160,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const latencyMs = performance.now() - t0;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`DeepSeek API HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  return {
    text: String(data.choices?.[0]?.message?.content ?? '').trim(),
    promptTokens: Number(data.usage?.prompt_tokens ?? 0),
    completionTokens: Number(data.usage?.completion_tokens ?? 0),
    totalTokens: Number(data.usage?.total_tokens ?? 0),
    latencyMs,
  };
}

async function runPillar2(rootTmp) {
  const apiKey = readSecretKey('MEMORY_COGNITION_API_KEY');
  if (!apiKey) {
    throw new Error('MEMORY_COGNITION_API_KEY not found in secrets.env or environment; refusing to fabricate token metrics.');
  }

  const dataDir = path.join(rootTmp, 'p2-memory');
  const daemon = await startMemoryDaemon({ dataDir, port: 0, cognitionMode: 'rule_only', pollIntervalMs: 600_000 });
  try {
    const ownerId = 'owner_bench';
    const syncTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId: 'bench_kith' }, 'sync').token;
    const supTok = daemon.authStore.issueToken({ ownerId, role: 'supervisor-reader' }, 'sup').token;
    const csdnTok = daemon.authStore.issueToken({ ownerId, role: 'work-scoped-reader', workId: 'ws:csdn-ops' }, 'csdn').token;
    const baseUrl = `http://127.0.0.1:${daemon.port}`;

    const allEvents = buildOneYearEvents();
    for (let i = 0; i < allEvents.length; i += 100) {
      const slice = allEvents.slice(i, i + 100);
      await fetch(`${baseUrl}/v1/sync/events`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: 'bench_kith', events: slice }),
      });
    }
    let ex;
    do {
      ex = await daemon.worker.extractPendingForOwner(ownerId, 200);
    } while (ex.extractedEvents > 0);

    const client = new MemoryHttpClient({
      baseUrl,
      secrets: {
        get: (k) => k === 'MEMORY_SUPERVISOR_TOKEN' ? supTok : k === 'MEMORY_WORK_CSDN_OPS_TOKEN' ? csdnTok : undefined,
      },
    });

    // Full-history naive window (~24k chars from the 1-year log, including all key events)
    const fullHistoryText = allEvents
      .map((e) => `[${e.occurredAt.slice(0, 10)} | ${e.context.workId}] ${e.body}`)
      .join('\n');
    const naiveWindow = fullHistoryText.length > 24_000 ? fullHistoryText.slice(-24_000) : fullHistoryText;
    // Guarantee key older decisions appear in naive baseline by prepending if truncated
    const keyLines = allEvents.filter((e) => e.sourceEventId.startsWith('gt_')).map((e) => `[${e.occurredAt.slice(0, 10)} | ${e.context.workId}] ${e.body}`).join('\n');
    const strategyAContext = fullHistoryText.length > 24_000 ? `${keyLines}\n${fullHistoryText.slice(-(24_000 - keyLines.length))}` : fullHistoryText;

    const workload = [
      // 4 pure small-talk/ack turns
      { id: 'st1', kind: 'small_talk', scopeId: 'main', query: '你好' },
      { id: 'st2', kind: 'small_talk', scopeId: 'main', query: '谢谢！' },
      { id: 'st3', kind: 'small_talk', scopeId: 'main', query: '好的，收到' },
      { id: 'st4', kind: 'small_talk', scopeId: 'main', query: '继续' },
      // 4 cross-year memory/decision questions
      { id: 'q1', kind: 'recall', scopeId: 'main', query: '我目前最终决定个人数据库用什么？简要说明原因。', expectedAny: ['SQLite'] },
      { id: 'q2', kind: 'recall', scopeId: 'main', query: '我 2025 年 3 月做的核心消息总线架构决策是什么？为什么没引入 Redis？', expectedAny: ['EventBus'] },
      { id: 'q3', kind: 'recall', scopeId: 'main', query: '我们公开的工程标准要求 CLI 工具支持哪个 Node 版本？', expectedAny: ['Node 24', '24'] },
      { id: 'q4', kind: 'recall', scopeId: 'main', query: '我每周五下午固定的习惯是什么？', expectedAny: ['复盘'] },
      // 4 workstream/project continuation questions
      { id: 'w1', kind: 'workstream', scopeId: 'ws:csdn-ops', query: '接着做上周 CSDN 专栏的排版规范，封面图比例和目录层级要求是什么？', expectedAny: ['16:9', '三级目录'] },
      { id: 'w2', kind: 'workstream', scopeId: 'main', query: 'Project Alpha v2.0 的冻结日期是哪天？发布前必须通过什么？', expectedAny: ['2025-11-30', '11-30'] },
      { id: 'w3', kind: 'workstream', scopeId: 'main', query: '我在 2025 年 5 月把个人数据库改成了什么？', expectedAny: ['PostgreSQL'] },
      { id: 'w4', kind: 'workstream', scopeId: 'ws:csdn-ops', query: 'CSDN 专栏文章标题有什么明确禁止的要求？', expectedAny: ['标题党'] },
    ];

    const sysBase = '你是 Kith 个人 AI 助手。严格依据提供的参考资料用简短中文回答；若无相关资料请直接说明，勿编造。';

    const runStrategy = async (name, getContext) => {
      let promptTokens = 0;
      let completionTokens = 0;
      let recallRpcs = 0;
      let correct = 0;
      let substantiveTotal = 0;
      const retrievalMs = [];
      const llmMs = [];
      const estimatedTokens = [];
      const turns = [];

      for (const turn of workload) {
        const t0 = performance.now();
        const ctxResult = await getContext(turn);
        const rMs = performance.now() - t0;
        recallRpcs += ctxResult.rpcCalls;
        if (ctxResult.rpcCalls > 0) retrievalMs.push(rMs);
        const sysPrompt = ctxResult.context ? `${sysBase}\n\n${ctxResult.context}` : sysBase;
        estimatedTokens.push(estimateTokenCount(sysPrompt) + estimateTokenCount(turn.query));
        const res = await callDeepseekChat(apiKey, sysPrompt, turn.query);
        promptTokens += res.promptTokens;
        completionTokens += res.completionTokens;
        llmMs.push(res.latencyMs);
        let ok = null;
        if (turn.expectedAny) {
          substantiveTotal += 1;
          ok = turn.expectedAny.some((kw) => res.text.toLowerCase().includes(kw.toLowerCase()));
          if (ok) correct += 1;
        }
        turns.push({ id: turn.id, kind: turn.kind, rpcCalls: ctxResult.rpcCalls, promptTokens: res.promptTokens, completionTokens: res.completionTokens, ok, replyPreview: res.text.slice(0, 80) });
      }
      return {
        name,
        promptTokens,
        completionTokens,
        avgPromptTokens: Number((promptTokens / workload.length).toFixed(1)),
        estimatedPromptTokensTotal: estimatedTokens.reduce((a, b) => a + b, 0),
        recallRpcs,
        accuracy: `${correct}/${substantiveTotal}`,
        accuracyPct: Number(((correct / substantiveTotal) * 100).toFixed(1)),
        retrievalLatencyMs: { p50: percentile(retrievalMs, 50), p95: percentile(retrievalMs, 95) },
        llmLatencyMs: { p50: percentile(llmMs, 50), p95: percentile(llmMs, 95) },
        turns,
      };
    };

    const stratA = await runStrategy('A_full_history_baseline', async () => ({ context: `## 完整一年历史记录\n${strategyAContext}`, rpcCalls: 0 }));

    const stratB = await runStrategy('B_always_on_ungated_recall', async (turn) => {
      const auth = turn.scopeId === 'ws:csdn-ops' ? { role: 'work', workSlug: 'csdn-ops' } : { role: 'supervisor' };
      const res = await client.recall({ query: turn.query, workHint: turn.scopeId === 'main' ? undefined : turn.scopeId, limit: 8, maxChars: 2400 }, auth);
      const text = res.items.map((i) => `- [${i.occurredAt ?? ''}] ${i.text}`).join('\n');
      return { context: text ? `## 召回记忆\n${text}` : '', rpcCalls: 1 };
    });

    let cRpcCalls = 0;
    const bridge = new MemoryRecallBridge({
      client: {
        recall: async (req, opts) => {
          cRpcCalls += 1;
          const auth = req.callerScopeId === 'ws:csdn-ops' ? { role: 'work', workSlug: 'csdn-ops' } : { role: 'supervisor' };
          return client.recall({ query: req.query, workHint: req.workHint, limit: req.limit, maxChars: req.maxChars }, auth, { signal: opts?.signal });
        },
      },
      getSettings: () => ({
        ...DEFAULT_MEMORY_SERVICE_SETTINGS,
        enabled: true, autoRecall: true, baseUrl, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800,
      }),
    });
    const stratC = await runStrategy('C_kith_gated_recall', async (turn) => {
      const before = cRpcCalls;
      const context = await bridge.recallForChatTurn({
        scopeId: turn.scopeId,
        workId: turn.scopeId === 'main' ? undefined : turn.scopeId,
        sessionId: `bench_${turn.id}`,
        query: turn.query,
        isWarmSession: false,
        isAcpEngine: false,
      });
      return { context: context ?? '', rpcCalls: cRpcCalls - before };
    });

    const reductionVsA = Number((((stratA.promptTokens - stratC.promptTokens) / stratA.promptTokens) * 100).toFixed(1));
    const reductionVsB = Number((((stratB.promptTokens - stratC.promptTokens) / stratB.promptTokens) * 100).toFixed(1));
    return {
      model: 'deepseek-flash',
      workloadTurns: workload.length,
      smallTalkTurns: 4,
      substantiveTurns: 8,
      tokenSavingsPct: { cVsA: reductionVsA, cVsB: reductionVsB },
      smallTalkSkippedByC: bridge.getSkippedGateCount(),
      strategies: [stratA, stratB, stratC],
    };
  } finally {
    await daemon.stop();
  }
}

function spawnCrashChild(scriptPath, args, env, readyMarker) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      if (!killed) {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Crash child timed out waiting for ${readyMarker}. stdout=${stdout} stderr=${stderr}`));
      }
    }, 15_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (!killed && stdout.includes(readyMarker)) {
        killed = true;
        process.kill(child.pid, 'SIGKILL');
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, killed });
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runPillar3(rootTmp) {
  const scenarios = [];
  const storageUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'adapters', 'storage', 'sqlite-database.js')).href;
  const taskSvcUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'runtime', 'tasks', 'task-store-service.js')).href;
  const guardUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'runtime', 'tasks', 'external-action-guard.js')).href;
  const busUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'kernel', 'event-bus.js')).href;
  const clientUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'adapters', 'memory', 'memory-http-client.js')).href;
  const workerUrl = pathToFileURL(path.join(ROOT_DIR, 'dist', 'runtime', 'memory', 'memory-sync-worker.js')).href;

  // Scenario 1: SIGKILL right after task claim (before execution)
  {
    const ws = path.join(rootTmp, 'c1-ws');
    const dbPath = path.join(ws, 'kith.db');
    fs.mkdirSync(ws, { recursive: true });
    const childScript = path.join(rootTmp, 'c1-child.mjs');
    fs.writeFileSync(childScript, `
      import { createSqliteStorage } from ${JSON.stringify(storageUrl)};
      import { TaskStoreService } from ${JSON.stringify(taskSvcUrl)};
      import { EventBus } from ${JSON.stringify(busUrl)};
      const st = createSqliteStorage(${JSON.stringify(dbPath)}, ${JSON.stringify(ws)});
      const taskSvc = new TaskStoreService(st.tasks, new EventBus(), undefined, st.approvals);
      const { task: t } = taskSvc.dispatchTask({ kind: 'code-edit', title: 'Crash1 Task', queueProfile: 'fast', sideEffect: false, payload: {} });
      st.locks.acquireBatch(t.id, ['ws:c1'], 200);
      st.tasks.claim(t);
      console.log('READY_KILL_C1:' + t.id);
      setInterval(() => {}, 1000);
    `);
    const killRes = await spawnCrashChild(childScript, [], {}, 'READY_KILL_C1:');
    const taskId = killRes.stdout.match(/READY_KILL_C1:(task_[a-z0-9-]+)/)?.[1];
    assert.equal(killRes.signal, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 260));
    const rec = createSqliteStorage(dbPath, ws);
    try {
      const recSvc = new TaskStoreService(rec.tasks, new EventBus(), undefined, rec.approvals);
      const { recoveredIds } = recSvc.reconcileOnStartup();
      const activeLocks = rec.locks.listActive();
      const afterTask = rec.tasks.getById(taskId);
      const ok = recoveredIds.includes(taskId) && activeLocks.length === 0 && afterTask?.status === 'queued';
      scenarios.push({ name: 'SIGKILL_post_claim_before_effect', ok, signal: killRes.signal, recoveredCount: recoveredIds.length, activeLocks: activeLocks.length, taskStatus: afterTask?.status });
    } finally {
      rec.close();
    }
  }

  // Scenario 2: SIGKILL during waiting_approval pause
  {
    const ws = path.join(rootTmp, 'c2-ws');
    const dbPath = path.join(ws, 'kith.db');
    fs.mkdirSync(ws, { recursive: true });
    const childScript = path.join(rootTmp, 'c2-child.mjs');
    fs.writeFileSync(childScript, `
      import { createSqliteStorage } from ${JSON.stringify(storageUrl)};
      import { TaskStoreService } from ${JSON.stringify(taskSvcUrl)};
      import { EventBus } from ${JSON.stringify(busUrl)};
      const st = createSqliteStorage(${JSON.stringify(dbPath)}, ${JSON.stringify(ws)});
      const taskSvc = new TaskStoreService(st.tasks, new EventBus(), undefined, st.approvals);
      const { task: t } = taskSvc.dispatchTask({ kind: 'publish', title: 'Crash2 Approval', queueProfile: 'fast', sideEffect: true, payload: {} });
      st.locks.acquireBatch(t.id, ['browser:default'], 60_000);
      st.tasks.claim(t);
      st.tasks.updateStatus(t.id, 'waiting_approval');
      st.locks.releaseTaskLocks(t.id);
      console.log('READY_KILL_C2:' + t.id);
      setInterval(() => {}, 1000);
    `);
    const killRes = await spawnCrashChild(childScript, [], {}, 'READY_KILL_C2:');
    const taskId = killRes.stdout.match(/READY_KILL_C2:(task_[a-z0-9-]+)/)?.[1];
    assert.equal(killRes.signal, 'SIGKILL');
    const rec = createSqliteStorage(dbPath, ws);
    try {
      const recSvc = new TaskStoreService(rec.tasks, new EventBus(), undefined, rec.approvals);
      const { needsCheckIds } = recSvc.reconcileOnStartup();
      const activeLocks = rec.locks.listActive();
      const afterTask = rec.tasks.getById(taskId);
      const ok = activeLocks.length === 0 && needsCheckIds.includes(taskId) && afterTask?.status === 'needs_human_check' && afterTask?.humanCheckReason === 'approval_interrupted';
      scenarios.push({ name: 'SIGKILL_during_waiting_approval', ok, signal: killRes.signal, activeLocks: activeLocks.length, taskStatus: afterTask?.status, humanCheckReason: afterTask?.humanCheckReason });
    } finally {
      rec.close();
    }
  }

  // Scenario 3: SIGKILL after external side-effect succeeded (HTTP 200) but before receipt finish()
  {
    const ws = path.join(rootTmp, 'c3-ws');
    const dbPath = path.join(ws, 'kith.db');
    fs.mkdirSync(ws, { recursive: true });
    let publishCount = 0;
    const fakePlatform = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/publish') {
        publishCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: `ext_${publishCount}` }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => fakePlatform.listen(0, '127.0.0.1', r));
    const platUrl = `http://127.0.0.1:${fakePlatform.address().port}/publish`;
    try {
      const childScript = path.join(rootTmp, 'c3-child.mjs');
      fs.writeFileSync(childScript, `
        import { createSqliteStorage } from ${JSON.stringify(storageUrl)};
        import { TaskStoreService } from ${JSON.stringify(taskSvcUrl)};
        import { ExternalActionGuard } from ${JSON.stringify(guardUrl)};
        import { EventBus } from ${JSON.stringify(busUrl)};
        const st = createSqliteStorage(${JSON.stringify(dbPath)}, ${JSON.stringify(ws)});
        const bus = new EventBus();
        const taskSvc = new TaskStoreService(st.tasks, bus, undefined, st.approvals);
        const guard = new ExternalActionGuard({ repo: st.actions, eventBus: bus });
        const { task: t } = taskSvc.dispatchTask({ kind: 'publish', title: 'Crash3 Publish', queueProfile: 'fast', sideEffect: true, payload: {} });
        const res = guard.reserve({ platform: 'csdn', account: 'main', actionType: 'publish', targetKey: 'csdn:article:s2e05', title: 'Kith S2E05', content: 'Kith S2E05 publish body', taskId: t.id, scopeId: 'ws:csdn-ops' });
        if (!res.allowed) process.exit(2);
        await fetch(${JSON.stringify(platUrl)}, { method: 'POST' });
        console.log('READY_KILL_C3:' + res.actionId);
        setInterval(() => {}, 1000);
      `);
      const killRes = await spawnCrashChild(childScript, [], {}, 'READY_KILL_C3:');
      assert.equal(killRes.signal, 'SIGKILL');
      assert.equal(publishCount, 1);

      const rec = createSqliteStorage(dbPath, ws);
      try {
        const guard = new ExternalActionGuard({ repo: rec.actions, eventBus: new EventBus() });
        const uncertain = guard.reconcileOnStartup();
        const retry = guard.reserve({ platform: 'csdn', account: 'main', actionType: 'publish', targetKey: 'csdn:article:s2e05', title: 'Kith S2E05', content: 'Kith S2E05 publish body', scopeId: 'ws:csdn-ops' });
        if (retry.allowed) await fetch(platUrl, { method: 'POST' });
        const ok = uncertain.length === 1 && uncertain[0].status === 'uncertain' && retry.allowed === false && publishCount === 1;
        scenarios.push({ name: 'SIGKILL_external_succeeded_receipt_lost', ok, signal: killRes.signal, reconciledStatus: uncertain[0]?.status, retryAllowed: retry.allowed, retryReason: retry.reason, externalPublishCount: publishCount });
      } finally {
        rec.close();
      }
    } finally {
      fakePlatform.closeAllConnections?.();
      await new Promise((r) => fakePlatform.close(r));
    }
  }

  // Scenario 4: SIGKILL after memory outbox HTTP 200 committed on server but before local SQLite ackSent
  {
    const ws = path.join(rootTmp, 'c4-ws');
    const dbPath = path.join(ws, 'kith.db');
    const memDir = path.join(rootTmp, 'c4-memory');
    fs.mkdirSync(ws, { recursive: true });
    const daemon = await startMemoryDaemon({ dataDir: memDir, port: 0, disableAutoExtract: true });
    try {
      const ownerId = 'owner_c4';
      const syncTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId: 'kith_c4' }, 'sync').token;
      const baseUrl = `http://127.0.0.1:${daemon.port}`;
      const childScript = path.join(rootTmp, 'c4-child.mjs');
      fs.writeFileSync(childScript, `
        import { createSqliteStorage } from ${JSON.stringify(storageUrl)};
        import { MemoryHttpClient } from ${JSON.stringify(clientUrl)};
        import { MemorySyncWorker } from ${JSON.stringify(workerUrl)};
        const st = createSqliteStorage(${JSON.stringify(dbPath)}, ${JSON.stringify(ws)});
        for (let i = 1; i <= 5; i += 1) {
          st.messages.append({
            id: 'c4_msg_' + i, sessionId: 'sess_c4', scopeId: 'main', role: 'user',
            content: 'SIGKILL 幂等测试消息 #' + i, turnId: 't_' + i,
            createdAt: '2026-12-27T01:00:0' + i + '.000Z',
          });
        }
        st.outbox.markAcked = () => {
          process.stdout.write('READY_KILL_C4\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
        };
        const client = new MemoryHttpClient({ baseUrl: ${JSON.stringify(baseUrl)}, secrets: { get: (k) => k === 'MEMORY_SYNC_TOKEN' ? ${JSON.stringify(syncTok)} : undefined } });
        const worker = new MemorySyncWorker({ outbox: st.outbox, client, artifacts: st.artifacts, sourceId: 'kith_c4', batchSize: 10, isEnabled: () => true });
        await worker.drainOnce();
      `);
      const killRes = await spawnCrashChild(childScript, [], {}, 'READY_KILL_C4');
      assert.equal(killRes.signal, 'SIGKILL');
      const serverEventsBeforeRetry = Number(daemon.store.db.prepare('SELECT COUNT(*) AS c FROM events WHERE owner_id = ?').get(ownerId).c);

      const rec = createSqliteStorage(dbPath, ws);
      try {
        const client = new MemoryHttpClient({ baseUrl, secrets: { get: (k) => k === 'MEMORY_SYNC_TOKEN' ? syncTok : undefined } });
        const worker = new MemorySyncWorker({ outbox: rec.outbox, client, artifacts: rec.artifacts, sourceId: 'kith_c4', batchSize: 10, isEnabled: () => true, now: () => Date.now() + 6 * 60_000 });
        const drainRes = await worker.drainOnce();
        const stats = rec.outbox.getStats();
        const serverEventsAfterRetry = Number(daemon.store.db.prepare('SELECT COUNT(*) AS c FROM events WHERE owner_id = ?').get(ownerId).c);
        const ok = serverEventsBeforeRetry === 5 && serverEventsAfterRetry === 5 && stats.pending === 0 && stats.sending === 0 && stats.acked === 5;
        scenarios.push({ name: 'SIGKILL_outbox_delivered_before_local_ack', ok, signal: killRes.signal, serverEventsBeforeRetry, serverEventsAfterRetry, pendingAfter: stats.pending, sendingAfter: stats.sending, ackedAfter: stats.acked, drainAcked: drainRes.acked, reclaimLeaseMs: 5 * 60_000 });
      } finally {
        rec.close();
      }
    } finally {
      await daemon.stop();
    }
  }

  const passed = scenarios.filter((s) => s.ok).length;
  return { passed, total: scenarios.length, scenarios };
}

const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-reliability-bench-'));
const startedAt = new Date().toISOString();
try {
  console.log(`[bench] Kith 3-Pillar Reliability Benchmark Suite started (${startedAt})`);
  const p1Raw = await runPillar1(rootTmp);
  const p1 = { totalEvents: p1Raw.totalEvents, passed: p1Raw.passed, total: p1Raw.total, latencyMs: p1Raw.latencyMs, checks: p1Raw.checks };
  console.log(`[bench] Pillar 1 (记得对): ${p1.passed}/${p1.total} passed (recall p50=${p1.latencyMs.p50}ms, p95=${p1.latencyMs.p95}ms)`);

  const p2 = await runPillar2(rootTmp);
  console.log(`[bench] Pillar 2 (记得省): C vs A=${p2.tokenSavingsPct.cVsA}% saved, C vs B=${p2.tokenSavingsPct.cVsB}% saved, skippedSmallTalk=${p2.smallTalkSkippedByC}`);

  const p3 = await runPillar3(rootTmp);
  console.log(`[bench] Pillar 3 (做得稳): ${p3.passed}/${p3.total} SIGKILL recovery scenarios passed`);

  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    nodeVersion: process.version,
    pillar1_accuracy: p1,
    pillar2_efficiency: p2,
    pillar3_crash_recovery: p3,
  };
  const outFlagIdx = process.argv.indexOf('--json-out');
  if (outFlagIdx !== -1 && process.argv[outFlagIdx + 1]) {
    fs.writeFileSync(path.resolve(process.argv[outFlagIdx + 1]), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));
  if (p1.passed !== p1.total || p3.passed !== p3.total) process.exitCode = 1;
} finally {
  fs.rmSync(rootTmp, { recursive: true, force: true });
}

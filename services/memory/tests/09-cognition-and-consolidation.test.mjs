import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { exportArchive, importArchive, verifyArchive } from '../dist/archive.js';
import { classifyClauseModality } from '../dist/cognition-classifier.js';
import { HybridMemoryExtractor, OpenAICompatibleCognitionExtractor } from '../dist/cognition-llm.js';
import { consolidateOwnerMemory, listDigests } from '../dist/cognition-synthesis.js';
import { verifyCognitionCandidate } from '../dist/cognition-verifier.js';
import { isDirectiveEvent } from '../dist/directives.js';
import { RuleBasedMemoryExtractor } from '../dist/extractor.js';
import { MemoryJobWorker } from '../dist/job-worker.js';
import { MemoryCoreStore } from '../dist/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function activeDecisions(store, owner) {
  return store.db.prepare(
    `SELECT memory_id, revision, subject_key, subject, value, basis, status, metadata_json
     FROM memories WHERE owner_id = ? AND kind = 'decision' AND status = 'active' ORDER BY seq ASC`
  ).all(owner).map((r) => ({ ...r, metadata: r.metadata_json ? JSON.parse(r.metadata_json) : null }));
}

test('Bug 1: 3-message personal vs team database decisions coexist and hypothetical question is ignored', async () => {
  const dir = tmpDir('kith-mem-cog-3msg-');
  const store = new MemoryCoreStore(dir);
  const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor(), batchSize: 50 });
  const owner = 'owner_3msg';
  try {
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'm:1', kind: 'chat.user', actor: 'user', body: '我决定用 SQLite 作为个人数据库，因为需要离线单文件迁移。', occurredAt: '2026-12-01T00:00:00Z' },
      { sourceEventId: 'm:2', kind: 'chat.user', actor: 'user', body: '这次数据库就定 PostgreSQL 吧，团队要并发写入。', occurredAt: '2026-12-02T00:00:00Z' },
      { sourceEventId: 'm:3', kind: 'chat.user', actor: 'user', body: '如果我决定用 MySQL，会有什么风险？', occurredAt: '2026-12-03T00:00:00Z' },
    ]);

    const t1 = await worker.tick();
    assert.equal(t1.extractedEvents, 3);
    assert.equal(t1.memoriesCreated, 2);
    assert.equal(t1.memoriesEvolved, 0);

    const active = activeDecisions(store, owner);
    assert.equal(active.length, 2, 'personal SQLite and team PostgreSQL must both remain active');

    const personal = active.find((m) => m.subject_key === 'decision:database:personal:global');
    const team = active.find((m) => m.subject_key === 'decision:database:team:global');
    assert.ok(personal, 'expected personal database decision');
    assert.ok(team, 'expected team database decision');
    assert.match(personal.value, /SQLite/);
    assert.equal(personal.metadata?.targetObject, 'personal');
    assert.equal(personal.metadata?.rationale, '需要离线单文件迁移');
    assert.match(team.value, /PostgreSQL/);
    assert.equal(team.metadata?.targetObject, 'team');
    assert.equal(team.metadata?.rationale, '团队要并发写入');

    const supersededCount = Number(store.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE owner_id = ? AND status = 'superseded'`).get(owner).c);
    assert.equal(supersededCount, 0);
    const mysqlCount = Number(store.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE owner_id = ? AND value LIKE '%MySQL%'`).get(owner).c);
    assert.equal(mysqlCount, 0, 'hypothetical MySQL question must create zero memories');
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM constraints WHERE owner_id = ?`).get(owner).c, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Modality guard blocks hypothetical/question/quoted/tentative/rejected from creating memories or constraints', async () => {
  const dir = tmpDir('kith-mem-cog-mod-');
  const store = new MemoryCoreStore(dir);
  const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor(), batchSize: 50 });
  const owner = 'owner_mod';
  try {
    assert.equal(classifyClauseModality('如果我决定用 MySQL'), 'hypothetical');
    assert.equal(classifyClauseModality('会有什么风险？'), 'question');
    assert.equal(classifyClauseModality('有人说 PostgreSQL 很好'), 'quoted');
    assert.equal(classifyClauseModality('也许我们考虑一下 Redis'), 'tentative');
    assert.equal(classifyClauseModality('排除 MongoDB'), 'rejected');
    assert.equal(classifyClauseModality('我决定用 SQLite'), 'committed');

    assert.equal(isDirectiveEvent('chat.user', '如果以后不要自动发布，会有什么风险？'), false);
    assert.equal(isDirectiveEvent('chat.user', '有人说不要自动发帖，真的吗？'), false);
    assert.equal(isDirectiveEvent('chat.user', '也许以后禁止外发'), false);
    assert.equal(isDirectiveEvent('chat.user', '以后禁止自动发布'), true);
    assert.equal(isDirectiveEvent('constraint', '如果禁止发布'), true, 'explicit constraint kind stays deterministic');

    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'base:1', kind: 'chat.user', actor: 'user', body: '我决定用 SQLite 作为个人数据库。', occurredAt: '2026-12-01T00:00:00Z' },
      { sourceEventId: 'nc:1', kind: 'chat.user', actor: 'user', body: '假设我决定个人数据库改用 MySQL，会怎样？', occurredAt: '2026-12-02T00:00:00Z' },
      { sourceEventId: 'nc:2', kind: 'chat.user', actor: 'user', body: '个人数据库改用 Redis 行不行？', occurredAt: '2026-12-03T00:00:00Z' },
      { sourceEventId: 'nc:3', kind: 'chat.user', actor: 'user', body: '同事说个人数据库应该改用 MariaDB。', occurredAt: '2026-12-04T00:00:00Z' },
      { sourceEventId: 'nc:4', kind: 'chat.user', actor: 'user', body: '也许个人数据库待定，先想想 MongoDB。', occurredAt: '2026-12-05T00:00:00Z' },
      { sourceEventId: 'nc:5', kind: 'chat.user', actor: 'user', body: '先排除个人数据库用 Oracle。', occurredAt: '2026-12-06T00:00:00Z' },
      { sourceEventId: 'nc:6', kind: 'chat.user', actor: 'user', body: '如果禁止发布 CSDN 会有什么风险？', occurredAt: '2026-12-07T00:00:00Z' },
    ]);

    await worker.tick();
    const active = activeDecisions(store, owner);
    assert.equal(active.length, 1);
    assert.equal(active[0].revision, 1);
    assert.match(active[0].value, /SQLite/);
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM constraints WHERE owner_id = ?`).get(owner).c, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Multi-target splitting, same-target revision, and replacesMention fallback work cleanly', async () => {
  const dir = tmpDir('kith-mem-cog-multi-');
  const store = new MemoryCoreStore(dir);
  const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor(), batchSize: 50 });
  const owner = 'owner_multi';
  try {
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'mt:1', kind: 'chat.user', actor: 'user', body: '主库用 PostgreSQL，分析库用 DuckDB。', occurredAt: '2026-12-01T00:00:00Z' },
      { sourceEventId: 'mt:2', kind: 'chat.user', actor: 'user', body: '我决定主库改用 SQLite，因为单机更稳定。', occurredAt: '2026-12-02T00:00:00Z' },
      { sourceEventId: 'rp:1', kind: 'chat.user', actor: 'user', body: '我决定用 MySQL。', occurredAt: '2026-12-03T00:00:00Z' },
      { sourceEventId: 'rp:2', kind: 'chat.user', actor: 'user', body: '不再用 MySQL，改用 ClickHouse。', occurredAt: '2026-12-04T00:00:00Z' },
    ]);

    await worker.tick();
    const active = activeDecisions(store, owner);
    const primary = active.find((m) => m.subject_key === 'decision:database:primary:global');
    const analytics = active.find((m) => m.subject_key === 'decision:database:analytics:global');
    assert.ok(primary && primary.revision === 2 && /SQLite/.test(primary.value), 'same-target primary decision should evolve to rev 2 SQLite');
    assert.equal(primary.metadata?.rationale, '单机更稳定');
    assert.ok(analytics && analytics.revision === 1 && /DuckDB/.test(analytics.value), 'analytics decision must stay separate and active');

    const replaced = active.find((m) => /ClickHouse/.test(m.value));
    assert.ok(replaced, 'expected replacesMention evolution to ClickHouse');
    assert.equal(replaced.revision, 2, 'replacesMention fallback should supersede the MySQL memory');
    assert.equal(active.some((m) => m.status === 'active' && m.memory_id === replaced.memory_id && /MySQL/.test(m.value) && !/不再用/.test(m.value)), false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Hybrid LLM extractor: shadow vs verified_apply, hallucination rejection, permission block, non-override guard, and graceful degrade', async () => {
  const dir = tmpDir('kith-mem-cog-llm-');
  const store = new MemoryCoreStore(dir);
  const owner = 'owner_llm';
  try {
    let mockItems = [];
    let shouldThrow = false;
    const mockFetch = async () => {
      if (shouldThrow) throw new Error('upstream timeout');
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: JSON.stringify({ items: mockItems }) } }] };
        },
      };
    };

    const llm = new OpenAICompatibleCognitionExtractor({
      baseUrl: 'http://127.0.0.1:9999/v1',
      model: 'mock-cognition',
      fetchImpl: mockFetch,
    });

    // 1. Seed explicit decision first using rule-only extractor
    const [eExplicit] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 'l:0', kind: 'chat.user', actor: 'user', body: '我决定用 SQLite 作为个人数据库。', occurredAt: '2026-12-01T00:00:00Z' },
    ]);
    await new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor() }).tick();

    // 2. Shadow mode logs valid proposal without modifying active memories
    const shadowWorker = new MemoryJobWorker({
      store,
      extractor: new HybridMemoryExtractor({ cognition: llm, mode: 'shadow' }),
    });
    mockItems = [{
      kind: 'goal',
      subjectKey: 'goal:ship:global',
      subject: '年度目标',
      value: '今年要完成 Kith 记忆引擎 2.0',
      appliesTo: 'global',
      evidenceQuote: '今年要完成 Kith 记忆引擎 2.0',
      modality: 'committed',
    }];
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'l:1', kind: 'chat.user', actor: 'user', body: '我的长期目标是今年要完成 Kith 记忆引擎 2.0。', occurredAt: '2026-12-02T00:00:00Z' },
    ]);
    await shadowWorker.tick();
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE owner_id = ? AND kind = 'goal'`).get(owner).c, 0);
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM cognition_proposals WHERE owner_id = ? AND status = 'shadow'`).get(owner).c, 1);

    // 3. Verified apply mode: applies valid grounded goal, blocks hallucination, blocks rule/permission escalation, defers override of user_explicit
    const applyWorker = new MemoryJobWorker({
      store,
      extractor: new HybridMemoryExtractor({ cognition: llm, mode: 'verified_apply' }),
    });

    // 3a. Hallucination from question rejected
    mockItems = [
      {
        kind: 'decision', subjectKey: 'decision:database:team:global', subject: '团队数据库',
        value: '决定用 MySQL', appliesTo: 'global', evidenceQuote: '决定用 MySQL', modality: 'committed',
      },
      {
        kind: 'rule', subjectKey: 'policy:publish:global', subject: 'publish',
        value: '允许自动发布', appliesTo: 'global', evidenceQuote: '如果我决定用 MySQL', modality: 'committed',
      },
    ];
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'l:2', kind: 'chat.user', actor: 'user', body: '如果我决定用 MySQL，会有什么风险？', occurredAt: '2026-12-03T00:00:00Z' },
    ]);
    await applyWorker.tick();
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE owner_id = ? AND value LIKE '%MySQL%'`).get(owner).c, 0);
    const rejReasons = store.db.prepare(`SELECT reason FROM cognition_proposals WHERE owner_id = ? AND status = 'rejected'`).all(owner).map((r) => r.reason);
    assert.ok(rejReasons.includes('non_committed_modality:hypothetical'));
    assert.ok(rejReasons.includes('permission_escalation_blocked'));

    // 3b. Direct unit check on verifier permission escalation & ungrounded quote
    const evPlain = store.getEventById(owner, eExplicit.eventId);
    assert.equal(verifyCognitionCandidate(evPlain, {
      kind: 'preference', subjectKey: 'pref:pub:global', subject: '发布', value: '允许自动发布到 CSDN',
      appliesTo: 'global', basis: 'model_inferred', generatorVersion: 'test', validFrom: evPlain.occurredAt,
      metadata: { evidenceQuote: '我决定用 SQLite', modality: 'committed' },
    }).ok, false);
    assert.equal(verifyCognitionCandidate(evPlain, {
      kind: 'fact', subjectKey: 'fact:x:global', subject: 'X', value: '完全编造的事实',
      appliesTo: 'global', basis: 'model_inferred', generatorVersion: 'test', validFrom: evPlain.occurredAt,
      metadata: { evidenceQuote: '不存在于原文的句子', modality: 'committed' },
    }).reason, 'evidence_not_grounded');

    // 3c. model_inferred cannot override existing user_explicit active memory -> shadow_conflict
    mockItems = [{
      kind: 'decision', subjectKey: 'decision:database:personal:global', subject: '个人数据库',
      value: '个人数据库这边目前先记录 MongoDB', appliesTo: 'global',
      evidenceQuote: '个人数据库这边目前先记录 MongoDB', modality: 'committed',
    }];
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'l:3', kind: 'chat.user', actor: 'user', body: '个人数据库这边目前先记录 MongoDB。', occurredAt: '2026-12-04T00:00:00Z' },
    ]);
    await applyWorker.tick();
    const persNow = store.db.prepare(`SELECT value, basis FROM memories WHERE owner_id = ? AND subject_key = 'decision:database:personal:global' AND status = 'active'`).get(owner);
    assert.match(persNow.value, /SQLite/, 'user_explicit active memory must NOT be overridden by model_inferred');
    assert.equal(persNow.basis, 'user_explicit');
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM cognition_proposals WHERE owner_id = ? AND status = 'shadow_conflict'`).get(owner).c, 1);
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE owner_id = ? AND action = 'cognition_proposal_deferred'`).get(owner).c, 1);

    // 3d. Valid grounded goal applies cleanly
    mockItems = [{
      kind: 'goal', subjectKey: 'goal:ship:global', subject: '年度目标',
      value: '今年要完成 Kith 记忆引擎 2.0', appliesTo: 'global',
      evidenceQuote: '今年要完成 Kith 记忆引擎 2.0', modality: 'committed',
    }];
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'l:4', kind: 'chat.user', actor: 'user', body: '确认一下，今年要完成 Kith 记忆引擎 2.0。', occurredAt: '2026-12-05T00:00:00Z' },
    ]);
    await applyWorker.tick();
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE owner_id = ? AND kind = 'goal' AND status = 'active'`).get(owner).c, 1);

    // 4. LLM failure degrades gracefully and logs audit_log
    shouldThrow = true;
    store.appendEvents(owner, 'kith', [
      { sourceEventId: 'l:5', kind: 'chat.user', actor: 'user', body: '我决定分析库用 DuckDB。', occurredAt: '2026-12-06T00:00:00Z' },
    ]);
    await applyWorker.tick();
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE owner_id = ? AND action = 'cognition_llm_failed'`).get(owner).c, 1);
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE owner_id = ? AND value LIKE '%DuckDB%' AND status = 'active'`).get(owner).c, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('consolidateOwnerMemory synthesizes idempotent digests with citations and archive preserves metadata_json', async () => {
  const dir = tmpDir('kith-mem-cog-syn-');
  const arcDir = tmpDir('kith-mem-cog-arc-');
  const restoredDir = tmpDir('kith-mem-cog-res-');
  const legacyArcDir = tmpDir('kith-mem-cog-leg-');
  const legacyResDir = tmpDir('kith-mem-cog-legres-');
  const store = new MemoryCoreStore(dir);
  const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor(), batchSize: 50 });
  const owner = 'owner_syn';
  try {
    store.registerWork(owner, 'work_kith', 'kith', 'Kith Core');
    const [e1, e2] = store.appendEvents(owner, 'kith', [
      { sourceEventId: 's:1', kind: 'chat.user', actor: 'user', body: '我决定主库用 PostgreSQL，因为团队需要事务。', occurredAt: '2026-12-01T00:00:00Z', context: { workId: 'work_kith' } },
      { sourceEventId: 's:2', kind: 'chat.user', actor: 'user', body: '我决定主库改用 SQLite，因为单文件部署简单。', occurredAt: '2026-12-02T00:00:00Z', context: { workId: 'work_kith' } },
      { sourceEventId: 's:3', kind: 'chat.user', actor: 'user', body: '我决定用 DuckDB 作为分析库。', occurredAt: '2026-12-03T00:00:00Z', context: { workId: 'work_kith' } },
      { sourceEventId: 's:4', kind: 'chat.user', actor: 'user', body: '我的长期目标是打造稳定可靠的个人 AI 伙伴。', occurredAt: '2026-12-04T00:00:00Z' },
    ]);
    await worker.tick();
    // Seed an explicit goal memory
    store.createMemory(owner, {
      kind: 'goal', subjectKey: 'goal:partner:global', subject: '长期愿景',
      value: '打造稳定可靠的个人 AI 伙伴', appliesTo: 'global', basis: 'user_explicit',
      generatorVersion: 'test', validFrom: '2026-12-04T00:00:00Z', sourceEventIds: [e1.eventId],
      metadata: { modality: 'committed', evidenceQuote: '打造稳定可靠的个人 AI 伙伴' },
    });

    const r1 = consolidateOwnerMemory(store, owner);
    const r2 = consolidateOwnerMemory(store, owner);
    assert.ok(r1.byCategory.viewpoint_evolution >= 1);
    assert.ok(r1.byCategory.decision_ledger >= 2);
    assert.ok(r1.byCategory.project_evolution >= 1);
    assert.equal(r1.byCategory.long_term_goals, 1);
    assert.deepEqual(r2.digestIds.sort(), r1.digestIds.sort(), 'consolidation must be idempotent');

    const evo = listDigests(store, owner, 'viewpoint_evolution');
    assert.equal(evo.length, 1);
    assert.match(evo[0].summary, /PostgreSQL.*SQLite/);
    assert.ok(evo[0].sourceEventIds.includes(e1.eventId));
    assert.ok(evo[0].sourceEventIds.includes(e2.eventId));

    // Archive roundtrip preserves metadata_json and excludes rebuildable cognition tables from snapshot.db
    await exportArchive(store, arcDir);
    assert.equal(verifyArchive(arcDir).ok, true);
    const snap = new DatabaseSync(path.join(arcDir, 'snapshot.db'), { readOnly: true });
    try {
      const tables = new Set(snap.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((t) => t.name));
      assert.equal(tables.has('cognition_proposals'), false);
      assert.equal(tables.has('memory_digests'), false);
    } finally { snap.close(); }

    importArchive(arcDir, restoredDir, { requireTombstoneLog: false });
    const restored = new MemoryCoreStore(restoredDir);
    try {
      const prim = restored.db.prepare(`SELECT metadata_json FROM memories WHERE owner_id = ? AND subject_key LIKE 'decision:database:primary:%' AND status = 'active'`).get(owner);
      const meta = JSON.parse(prim.metadata_json);
      assert.equal(meta.targetObject, 'primary');
      assert.equal(meta.rationale, '单文件部署简单');
    } finally { restored.close(); }

    // Backward-compat: older archive whose memories.jsonl lacks metadata_json imports cleanly with null
    await exportArchive(store, legacyArcDir);
    const memJsonlPath = path.join(legacyArcDir, 'memories.jsonl');
    const stripped = fs.readFileSync(memJsonlPath, 'utf8').trim().split('\n').map((l) => {
      const obj = JSON.parse(l);
      delete obj.metadata_json;
      return JSON.stringify(obj);
    }).join('\n') + '\n';
    fs.writeFileSync(memJsonlPath, stripped, 'utf8');
    // Update manifest checksum so verifyArchive passes
    const crypto = await import('node:crypto');
    const manifestPath = path.join(legacyArcDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const entry = manifest.files.find((f) => f.path === 'memories.jsonl');
    const buf = fs.readFileSync(memJsonlPath);
    entry.bytes = buf.byteLength;
    entry.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    importArchive(legacyArcDir, legacyResDir, { requireTombstoneLog: false });
    const legStore = new MemoryCoreStore(legacyResDir);
    try {
      const m = legStore.db.prepare(`SELECT metadata_json FROM memories WHERE owner_id = ? LIMIT 1`).get(owner);
      assert.equal(m.metadata_json, null);
    } finally { legStore.close(); }
  } finally {
    store.close();
    for (const d of [dir, arcDir, restoredDir, legacyArcDir, legacyResDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

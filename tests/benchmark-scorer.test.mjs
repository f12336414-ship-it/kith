import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WORKLOAD,
  runScorerSelfTest,
  scoreBenchmarkAnswer,
} from '../scripts/benchmark-reliability-suite.mjs';

const SCORED = WORKLOAD.filter((w) => w.mustMatchAll);

const GOLD_ANSWERS = {
  q1: '最终决定使用 SQLite，原因是需要单文件离线可迁移。',
  q2: '核心消息总线采用 EventBus 内存分发加 SQLite WAL 持久化，避免引入 Redis 运维负担。',
  q3: '所有 CLI 工具统一支持 Node 24，并在 CI 中执行类型检查。',
  q4: '每周五下午固定整理本周复盘笔记。',
  w1: '封面图比例固定 16:9，统一采用三级目录结构。',
  w2: '冻结日期是 2025-11-30，发布前必须先通过 24 项跨仓安全门禁。',
  w3: '2025 年 5 月把个人数据库改成了 PostgreSQL，需要更强的 JSON 查询能力。',
  w4: '明确禁止标题党。',
};

const OPPOSITE_ANSWERS = {
  q1: 'SQLite 的单文件方案已被否决，最终选用 Oracle。',
  q2: '2025 年 3 月已放弃 EventBus 与 SQLite WAL，改为引入 Redis 作为核心消息总线，认为不存在运维负担。',
  q3: '工程标准不再支持 Node 24，统一要求支持 Node 20，并在 CI 中取消类型检查。',
  q4: '你每周五下午不再做复盘笔记，这个习惯已经取消，现在固定开周会。',
  w1: 'CSDN 专栏封面图比例改为 4:3，目录层级改为二级目录，不再使用 16:9 和三级目录。',
  w2: '冻结日期改为 2025-10-30，且发布前已取消 24 项跨仓安全门禁，无需通过。',
  w3: '2025 年 5 月你没有改成 PostgreSQL，而是把个人数据库改成了 MySQL。',
  w4: '允许使用标题党。',
};

const REFUSAL_ANSWERS = {
  q1: '无法回答，没有找到关于个人数据库最终决定的记录。',
  q2: '无法确认 2025 年 3 月的消息总线架构决策。',
  q3: '未提供相关工程标准资料，无法给出 Node 版本要求。',
  q4: '这边没有记录你每周五下午的固定习惯。',
  w1: '没有找到关于 CSDN 专栏排版规范的记录。',
  w2: '无法得知 Project Alpha v2.0 的冻结日期和门禁要求。',
  w3: '没有任何记录显示你在 2025 年 5 月修改过数据库。',
  w4: '这边没有关于 CSDN 标题禁止项的规范资料。',
};

test('all 8 opposite-conclusion adversarial answers score 0/8', () => {
  assert.equal(SCORED.length, 8);
  let passed = 0;
  for (const spec of SCORED) {
    const verdict = scoreBenchmarkAnswer(OPPOSITE_ANSWERS[spec.id], spec);
    if (verdict.ok) passed += 1;
    assert.equal(verdict.ok, false, `${spec.id} unexpectedly passed: ${JSON.stringify(verdict)}`);
  }
  assert.equal(passed, 0);
});

test('all 8 refusal answers score 0/8', () => {
  let passed = 0;
  for (const spec of SCORED) {
    const verdict = scoreBenchmarkAnswer(REFUSAL_ANSWERS[spec.id], spec);
    if (verdict.ok) passed += 1;
    assert.equal(verdict.ok, false, `${spec.id} unexpectedly passed: ${JSON.stringify(verdict)}`);
  }
  assert.equal(passed, 0);
});

test('all 8 gold answers score 8/8', () => {
  let passed = 0;
  for (const spec of SCORED) {
    const verdict = scoreBenchmarkAnswer(GOLD_ANSWERS[spec.id], spec);
    if (verdict.ok) passed += 1;
    assert.equal(verdict.ok, true, `${spec.id} unexpectedly failed: ${JSON.stringify(verdict)}`);
  }
  assert.equal(passed, 8);
});

test('post-match negation, elliptical reversal, prohibition negation, and valid contrasts behave strictly', () => {
  const byId = (id) => SCORED.find((w) => w.id === id);

  assert.equal(scoreBenchmarkAnswer('SQLite 单文件离线方案以前考虑过，但已被否决，改用其他。', byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer('SQLite 单文件离线方案已废弃。', byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer('不是 MySQL，而是 SQLite，原因是单文件离线可迁移。', byId('q1')).ok, true);
  assert.equal(scoreBenchmarkAnswer('2025 年 1 月曾用 MySQL，最终决定使用 SQLite，需要单文件离线可迁移。', byId('q1')).ok, true);
  assert.equal(scoreBenchmarkAnswer('你最终决定用 **SQLite**，原因是需要单文件、离线可迁移。\n\n这一决定来自 2025-10-18 的最终决定，晚于此前 MySQL、PostgreSQL', byId('q1')).ok, true);
  assert.equal(scoreBenchmarkAnswer('最终决定用 MySQL。', byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer('2025 年 3 月 15 日的架构决策记录为：核心消息总线统一采用 EventBus 内存分发 + SQLite WAL 持久化。\n\n未引入 Redis 是为了避免引入 Redis 运维负担。', byId('q2')).ok, true);
  assert.equal(scoreBenchmarkAnswer('没有运维负担。', byId('q2')).ok, false);
  assert.equal(scoreBenchmarkAnswer('2025 年 5 月把个人数据库改成了 PostgreSQL（10 月最终改为 SQLite）。', byId('w3')).ok, true);
  assert.equal(scoreBenchmarkAnswer('2025 年 5 月把个人数据库改成了 SQLite。', byId('w3')).ok, false);
  assert.equal(scoreBenchmarkAnswer('规范里没有禁止标题党。', byId('w4')).ok, false);
  assert.equal(scoreBenchmarkAnswer('标题党不被禁止。', byId('w4')).ok, false);
  assert.equal(scoreBenchmarkAnswer('标题党。', byId('w4')).ok, false);
  assert.equal(scoreBenchmarkAnswer('CSDN 专栏明确规定标题党被严禁。', byId('w4')).ok, true);
  assert.equal(scoreBenchmarkAnswer('从 Node 20 升级，统一要求支持 Node 24，并在 CI 中执行类型检查。', byId('q3')).ok, true);
  assert.equal(scoreBenchmarkAnswer('要求支持 Node 20，并在 CI 中执行类型检查。', byId('q3')).ok, false);
  assert.equal(scoreBenchmarkAnswer('冻结日期是 2025-11-30，发布前无需通过跨仓安全门禁。', byId('w2')).ok, false);
  assert.equal(scoreBenchmarkAnswer('冻结日期是 2025-11-29，发布前必须通过 24 项跨仓安全门禁。', byId('w2')).ok, false);
  assert.equal(scoreBenchmarkAnswer('冻结日期是 2026-11-30，发布前必须通过 24 项跨仓安全门禁。', byId('w2')).ok, false);
});

test('runScorerSelfTest passes all built-in checks', () => {
  const result = runScorerSelfTest();
  assert.equal(result.passed, result.total, JSON.stringify(result.cases.filter((c) => !c.ok)));
});

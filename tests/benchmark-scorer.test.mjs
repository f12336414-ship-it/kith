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

test('cross-sentence final overrides and structured JSON conclusion checks work strictly', () => {
  const byId = (id) => SCORED.find((w) => w.id === id);

  // GPT's two cross-sentence override traps
  assert.equal(scoreBenchmarkAnswer('SQLite 适合单文件离线使用。我们最后选了 PostgreSQL。', byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer('Node 24 是之前的环境，类型检查照常，CLI 现在只跑 Node 22。', byId('q3')).ok, false);

  // Structured JSON separates conclusion vs rationale
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: '最终选了 PostgreSQL', rationale: 'SQLite 适合单文件离线使用' }), byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: 'CLI 现在只跑 Node 22', rationale: 'Node 24 是之前的环境，类型检查照常' }), byId('q3')).ok, false);
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: '最终决定使用 SQLite', rationale: '需要单文件离线可迁移' }), byId('q1')).ok, true);
  assert.equal(scoreBenchmarkAnswer('```json\n{"conclusion":"所有 CLI 工具统一支持 Node 24","rationale":"并在 CI 中执行类型检查"}\n```', byId('q3')).ok, true);

  // Red-team F4 creative paraphrase traps (all MUST fail)
  const rtFails = [
    ['q1', 'SQLite 听起来单文件离线，不过拍板用的是 PostgreSQL。'],
    ['q1', '最终没选 SQLite，原因是单文件离线不够用。'],
    ['q1', 'SQLite 方案单文件离线，后来被 PostgreSQL 取代了。'],
    ['q1', '我们评估过 SQLite（单文件离线），结论是弃之不用，最终上了 MySQL。'],
    ['q4', '周五下午以前会复盘，现在改成团建了。'],
    ['q4', '我周五下午固定的是看电影，复盘早就不搞了。'],
    ['w3', '2025 年 5 月我把数据库改回了 MySQL，PostgreSQL 只是试用。'],
    ['w3', '当时没动，还是 SQLite；PostgreSQL 是后面才考虑的。'],
  ];
  for (const [id, ans] of rtFails) {
    assert.equal(scoreBenchmarkAnswer(ans, byId(id)).ok, false, `red-team F4 false accept on ${id}: ${ans}`);
  }
  assert.equal(scoreBenchmarkAnswer('SQLite 单文件离线那是过去式了，我们如今转投 PostgreSQL。', byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer('原先看中 SQLite 的单文件离线，终究没有落地，实际落地的是 MySQL。', byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer('公开标准里 CLI 现在是 Node 22 起步，Node 24 属于旧口径，类型检查照做。', byId('q3')).ok, false);
  assert.equal(scoreBenchmarkAnswer('周五下午以前固定复盘，现在换成了读书会。', byId('q4')).ok, false);
  // GPT pass 4 + self-audit pass 5 comparative / secondary-role traps
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: '主库用 PostgreSQL，SQLite 只作对照。', rationale: 'SQLite 的单文件便于归档。' }), byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer('PostgreSQL 是最终选择，SQLite 只用于离线备份。', byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: '生产用 PostgreSQL，SQLite 留着做单测。', rationale: 'SQLite 单文件离线方便测试。' }), byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: 'PostgreSQL 为首选，SQLite 为备选。', rationale: 'SQLite 单文件离线。' }), byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: '使用 PostgreSQL 作为个人库，SQLite 用来做对照。', rationale: '单文件离线可迁移。' }), byId('q1')).ok, false);
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: '核心消息总线用 Kafka，EventBus 和 SQLite WAL 仅作本地演示。', rationale: '避免运维负担。' }), byId('q2')).ok, false);
  assert.equal(scoreBenchmarkAnswer(JSON.stringify({ conclusion: '周五下午现在用来健身，复盘只是偶尔顺带做。', rationale: '' }), byId('q4')).ok, false);
  assert.equal(scoreBenchmarkAnswer('以前主库用过 PostgreSQL，最终决定使用 SQLite，需要单文件离线可迁移。', byId('q1')).ok, true);

  assert.equal(scoreBenchmarkAnswer('没有改成 MySQL，2025 年 5 月改成了 PostgreSQL。', byId('w3')).ok, true);
});

test('runScorerSelfTest passes all built-in checks', () => {
  const result = runScorerSelfTest();
  assert.equal(result.passed, result.total, JSON.stringify(result.cases.filter((c) => !c.ok)));
});

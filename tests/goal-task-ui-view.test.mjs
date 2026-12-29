import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractFrontmatter,
  summarizeObjective,
  formatShortSchedule,
  humanCapability,
} from '../web/goal-app-tasks.js';

test('extractFrontmatter parses YAML key-value pairs and strips header cleanly', () => {
  const raw = [
    '---',
    'status: active',
    'autonomy: draft',
    'platform: CSDN',
    '---',
    '',
    '# CSDN 内容运营',
    '',
    '## 目标与定位',
    '专注 CSDN 中文硬核技术博客内容运营。',
  ].join('\n');

  const parsed = extractFrontmatter(raw);
  assert.deepEqual(parsed.meta, [
    ['status', 'active'],
    ['autonomy', 'draft'],
    ['platform', 'CSDN'],
  ]);
  assert.ok(parsed.body.startsWith('# CSDN 内容运营'));
  assert.ok(!parsed.body.includes('autonomy: draft'));

  const plain = extractFrontmatter('直接整理今天的资料。');
  assert.deepEqual(plain.meta, []);
  assert.equal(plain.body, '直接整理今天的资料。');
});

test('summarizeObjective strips frontmatter, markdown syntax, intake prefixes, and duplicate headings', () => {
  const csdnRaw = [
    '---',
    'status: active',
    'autonomy: draft',
    'platform: CSDN',
    '---',
    '',
    '# CSDN 内容运营',
    '',
    '## 目标与定位',
    '专注 **CSDN** 中文硬核技术博客内容运营（账号 `m0_59392335`），聚焦 AI Agent、MCP 与工程实战。',
    '',
    '## 每日节奏',
    '- 每天 20:00 更新',
  ].join('\n');

  const summary = summarizeObjective(csdnRaw, 'CSDN 内容运营');
  assert.ok(!summary.includes('---'));
  assert.ok(!summary.includes('autonomy:'));
  assert.ok(!summary.includes('**'));
  assert.ok(!summary.includes('`'));
  assert.ok(!summary.includes('目标与定位'));
  assert.ok(summary.startsWith('专注 CSDN 中文硬核技术博客内容运营'));

  const intakeRaw = '请创建一次性目标：盘点当前本地目标执行链路核心组件职责，输出简明结构化总结。';
  assert.equal(
    summarizeObjective(intakeRaw, '盘点组件职责'),
    '盘点当前本地目标执行链路核心组件职责，输出简明结构化总结。'
  );

  const longRaw = '这是一段很长的目标说明。'.repeat(20);
  const truncated = summarizeObjective(longRaw);
  assert.ok(truncated.length <= 160);
  assert.ok(truncated.endsWith('…'));
});

test('formatShortSchedule converts intervals into concise human-readable badges', () => {
  assert.equal(formatShortSchedule({ kind: 'once' }), '一次性');
  assert.equal(formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'manual', kind: 'manual' }] }), '手动触发');
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'manual', kind: 'manual' }, { id: 'p1', kind: 'interval', intervalMs: 21600000 }] }),
    '每 6 小时'
  );
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'p2', kind: 'interval', intervalMs: 14400000 }] }),
    '每 4 小时'
  );
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'p3', kind: 'interval', intervalMs: 1800000 }] }),
    '每 30 分钟'
  );
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'p4', kind: 'interval', intervalMs: 86400000 }] }),
    '每 1 天'
  );
  assert.equal(
    formatShortSchedule({ kind: 'recurring', triggerSpec: [{ id: 'd1', kind: 'daily', scheduleLocalTime: '20:00' }] }),
    '每天 20:00'
  );
});

test('humanCapability maps known identifiers and preserves unknown ones', () => {
  assert.equal(humanCapability('goal.compute'), '本地分析与计算');
  assert.equal(humanCapability('capability.unresolved'), '待核实能力');
  assert.equal(humanCapability('csdn.write'), 'CSDN 发布 / 草稿');
  assert.equal(humanCapability('custom.tool'), 'custom.tool');
});

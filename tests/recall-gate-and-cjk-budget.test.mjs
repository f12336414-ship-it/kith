import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { buildPartnerBootstrapPrompt, estimateTokenCount } from '../dist/kernel/context-budget.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';
import { shouldAutoRecallForChat } from '../dist/runtime/memory/recall-entry-gate.js';

test('shouldAutoRecallForChat skips pure small-talk/acks and allows substantive queries', () => {
  for (const skip of ['你好', '你好！', '谢谢', '谢谢！', '好的', '好的，收到', '嗯', 'ok', 'OK!', 'thanks', '继续', '👍', '123']) {
    const res = shouldAutoRecallForChat(skip);
    assert.equal(res.allow, false, `expected skip for "${skip}"`);
  }
  for (const allow of [
    '接着做上周任务',
    '我之前选了什么数据库？',
    '不要自动发布',
    '查一下 CSDN 的偏好',
    '帮我写脚本',
    'continue the CSDN refactor',
  ]) {
    const res = shouldAutoRecallForChat(allow);
    assert.equal(res.allow, true, `expected allow for "${allow}"`);
  }
});

test('MemoryRecallBridge skips client.recall RPCs on small-talk and recalls on substantive turns', async () => {
  const queries = [];
  const bridge = new MemoryRecallBridge({
    client: {
      recall: async (req) => {
        queries.push(req.query);
        return {
          items: [{ targetKind: 'memory', id: 'm1', revision: 1, text: 'CSDN 专栏使用 Markdown 排版。', basis: 'user_explicit' }],
        };
      },
    },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true }),
  });

  assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '你好' }), null);
  assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '谢谢！' }), null);
  assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '好的' }), null);
  assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: 'ok' }), null);
  assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '继续' }), null);
  assert.equal(queries.length, 0);
  assert.equal(bridge.getSkippedGateCount(), 5);

  const block = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '接着做上周任务' });
  assert.ok(block && block.includes('CSDN 专栏'));
  assert.deepEqual(queries, ['接着做上周任务']);
});

test('estimateTokenCount weights CJK higher than naive chars/4 and truncates Chinese within token budget', () => {
  const zh = '这是一段中文测试文本'; // 10 CJK chars
  assert.equal(estimateTokenCount(zh), 15);
  assert.ok(estimateTokenCount(zh) > Math.ceil(zh.length / 4));

  const en = 'hello world test'; // 16 ASCII chars
  assert.equal(estimateTokenCount(en), 4);

  const longZh = '长期记忆系统可靠性评测数据'.repeat(60);
  const prompt = buildPartnerBootstrapPrompt({
    identity: 'Kith',
    coreMemory: longZh,
    activeTasks: [],
    capabilities: [],
    slots: { identityTokens: 50, coreMemoryTokens: 40, dynamicScopeTokens: 50, maxSessionTurns: 16, maxSessionChars: 32000 },
  });
  const section = prompt.split('## Core Memory\n')[1]?.split('\n\n## ')[0] ?? '';
  assert.ok(section.includes('[truncated]'));
  assert.ok(estimateTokenCount(`## Core Memory\n${section}`) <= 40);
});

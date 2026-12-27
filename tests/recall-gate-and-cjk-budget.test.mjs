import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { buildPartnerBootstrapPrompt, estimateTokenCount } from '../dist/kernel/context-budget.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';
import { shouldAutoRecallForChat } from '../dist/runtime/memory/recall-entry-gate.js';

const MEM_REPO = (() => {
  const candidates = [
    process.env.KITH_MEMORY_SERVICE_DIR,
    path.resolve(process.cwd(), '..', 'kith-memory-service'),
    path.join(os.homedir(), 'project', 'kith-memory-service'),
  ].filter(Boolean).map((p) => path.resolve(p));
  return candidates.find((p) => fs.existsSync(path.join(p, 'dist', 'daemon.js'))) ?? candidates[0];
})();

test('shouldAutoRecallForChat handles modal particles, cold vs warm control words, and 4-digit years', () => {
  for (const skip of ['你好', '你好！', '你好呀', '谢谢', '谢谢！', '谢谢啦', '好的', '好的呢', '收到哦', '辛苦啦', '嗯', 'ok', 'OK!', 'thanks', '👍', '123']) {
    const res = shouldAutoRecallForChat(skip);
    assert.equal(res.allow, false, `expected skip for "${skip}"`);
  }
  // Warm session skips bare control words; cold session allows them
  assert.equal(shouldAutoRecallForChat('继续', { isWarmSession: true }).allow, false);
  assert.equal(shouldAutoRecallForChat('continue', { isWarmSession: true }).allow, false);
  assert.equal(shouldAutoRecallForChat('继续', { isWarmSession: false }).allow, true);
  assert.equal(shouldAutoRecallForChat('下一步', { isWarmSession: false }).allow, true);

  for (const allow of [
    '2025', '2026',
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

test('MemoryRecallBridge skips small-talk/warm-control RPCs and surfaces open tasks + relative-date timeline against real memory daemon', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-recall-real-'));
  const { startMemoryDaemon } = await import(pathToFileURL(path.join(MEM_REPO, 'dist', 'daemon.js')).href);
  const daemon = await startMemoryDaemon({ dataDir, port: 0, cognitionMode: 'rule_only', pollIntervalMs: 600_000 });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const ownerId = 'owner_recall_real';
  const syncTok = daemon.authStore.issueToken({ ownerId, role: 'sync-writer', sourceId: 'src_real' }, 'sync').token;
  const supTok = daemon.authStore.issueToken({ ownerId, role: 'supervisor-reader' }, 'sup').token;
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const now = new Date('2026-12-27T12:00:00.000Z');
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const sixtyThreeDaysAgo = new Date(now.getTime() - 63 * 86_400_000).toISOString();

  const res = await fetch(`${baseUrl}/v1/sync/events`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceId: 'src_real',
      events: [
        { sourceEventId: 'ev_7d', kind: 'chat.user', actor: 'user', body: '完成 CSDN 排版校验，下一步补封面。', occurredAt: sevenDaysAgo, sensitivity: 'public', context: { workId: 'main' } },
        { sourceEventId: 'ev_63d', kind: 'chat.user', actor: 'user', body: '接着做上周任务，退税已经全部完成。', occurredAt: sixtyThreeDaysAgo, sensitivity: 'public', context: { workId: 'main' } },
      ],
    }),
  });
  assert.equal(res.status, 200);
  await daemon.worker.extractPendingForOwner(ownerId, 50);

  const client = new MemoryHttpClient({
    baseUrl,
    secrets: { get: (k) => (k === 'MEMORY_SUPERVISOR_TOKEN' ? supTok : undefined) },
  });
  let rpcCount = 0;
  const openTasks = [{ id: 'task_open_1', title: '补齐 CSDN S2E05 封面图', status: 'queued', scopeId: 'ws:csdn-ops', updatedAt: sevenDaysAgo }];
  const bridge = new MemoryRecallBridge({
    client: {
      recall: async (req, opts) => { rpcCount += 1; return client.recall(req, { role: 'supervisor' }, { signal: opts?.signal }); },
      timeline: async (req, opts) => { rpcCount += 1; return client.timeline(req, { role: 'supervisor' }, { signal: opts?.signal }); },
    },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true }),
    listOpenTasks: () => openTasks,
    now: () => now,
  });

  // Small-talk with modal particles & warm "继续" skip RPC
  assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '你好呀' }), null);
  assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '谢谢啦' }), null);
  assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '继续', isWarmSession: true }), null);
  assert.equal(rpcCount, 0);
  assert.equal(bridge.getSkippedGateCount(), 3);

  // "接着做上周任务" uses relative date window (includes 7d ago, excludes 63d ago literal phrase) and surfaces open tasks first
  const contBlock = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's_cont', query: '接着做上周任务', isWarmSession: false });
  assert.ok(contBlock, 'continuation recall must return content');
  assert.ok(contBlock.includes('补齐 CSDN S2E05 封面图'), 'should surface local open task');
  assert.ok(contBlock.includes('CSDN 排版校验'), 'should recall 7-day-old event inside last-week window');
  assert.ok(!contBlock.includes('退税'), 'must NOT be hijacked by 63-day-old literal phrase');
  assert.equal(rpcCount, 1);

  // Cold "继续" surfaces open tasks & recent context
  const coldCont = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's_cold', query: '继续', isWarmSession: false });
  assert.ok(coldCont && coldCont.includes('补齐 CSDN S2E05 封面图'));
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

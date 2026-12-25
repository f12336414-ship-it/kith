import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import {
  DEFAULT_CHAT_INTERNAL_TOOLS,
  decideTaskPermission,
  isL0ChatPermissionAllowed,
} from '../dist/runtime/permission-policy.js';
import { MEMORY_PROXY_TOOLS, isMemoryProxyToolDenied } from '../dist/runtime/permission-match.js';
import { createMemoryToolSpecs } from '../dist/adapters/capabilities/memory-tools.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { MEMORY_REFERENCE_HEADER, MemoryRecallBridge } from '../dist/runtime/memory-recall-bridge.js';
import { createMemoryToolHandlers } from '../dist/runtime/memory-tool-handlers.js';
import { createMemoryServiceWiring } from '../dist/wiring/memory-wiring.js';
import {
  computePlaybookEventId,
  formatPlaybookTransitionBody,
  isPlaybookSourceEventId,
} from '../dist/domain/workstreams/workstream-playbooks.js';

const READ_PROXY_TOOLS = [
  'kith_memory_recall',
  'kith_memory_timeline',
  'kith_memory_source',
  'kith_memory_reflect',
];
const MUTATE_PROXY_TOOLS = ['kith_memory_correct', 'kith_memory_forget'];

const reqTool = (name, rawInput = {}, kind = 'other') => ({
  sessionId: 'sess-test',
  toolName: `mcp__kith-core__${name}`,
  title: name,
  kind,
  rawInput,
  options: [],
});

test('memoryService settings default off, enforce loopback/https, and clamp budgets', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-mem-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SettingsStore(dir);

  const initial = store.get().memoryService;
  assert.deepEqual(initial, DEFAULT_MEMORY_SERVICE_SETTINGS);
  assert.equal(initial.enabled, false);
  assert.equal(initial.baseUrl, 'http://127.0.0.1:3195');

  const badUrl = store.update({
    memoryService: {
      ...initial,
      baseUrl: 'http://evil.com:3195',
      primaryTimeoutMs: 1,
      semanticTimeoutMs: 999999,
      maxItemsPerTurn: 999,
      maxCharsPerTurn: 5,
      acpCumulativeMaxChars: 999999,
      ownerId: 'bad id with spaces!',
      sourceId: 'bad/source',
    },
  }).memoryService;
  assert.equal(badUrl.baseUrl, 'http://127.0.0.1:3195');
  assert.equal(badUrl.primaryTimeoutMs, 20);
  assert.equal(badUrl.semanticTimeoutMs, 10_000);
  assert.equal(badUrl.maxItemsPerTurn, 20);
  assert.equal(badUrl.maxCharsPerTurn, 100);
  assert.equal(badUrl.acpCumulativeMaxChars, 32_000);
  assert.equal(badUrl.ownerId, 'owner_default');
  assert.equal(badUrl.sourceId, 'kith_local');

  for (const ok of ['http://localhost:4000/extra', 'http://[::1]:3195', 'https://mem.example.com/v1']) {
    const res = store.update({ memoryService: { ...badUrl, baseUrl: ok } }).memoryService;
    assert.equal(res.baseUrl, new URL(ok).origin);
  }
  const withCreds = store.update({ memoryService: { ...badUrl, baseUrl: 'https://user:pass@mem.example.com' } }).memoryService;
  assert.equal(withCreds.baseUrl, 'https://mem.example.com');
  const badProto = store.update({ memoryService: { ...badUrl, baseUrl: 'ftp://127.0.0.1:3195' } }).memoryService;
  assert.equal(badProto.baseUrl, 'https://mem.example.com');
});

test('memory proxy tools enforce Task/Chat Lane and isolation permissions', () => {
  assert.equal(MEMORY_PROXY_TOOLS.size, 6);

  for (const name of MUTATE_PROXY_TOOLS) {
    assert.equal(decideTaskPermission(reqTool(name), { scopeId: 'ws:alpha' }).decision, 'ask', name);
    assert.equal(decideTaskPermission(reqTool(name), { scopeId: 'main' }).rule, 'memoryMutate', name);
    assert.equal(decideTaskPermission(reqTool(name), { scopeId: 'ws:discovery' }).decision, 'deny', name);
    assert.equal(decideTaskPermission(reqTool(name), { scopeId: 'ws:alpha', ephemeralWorker: true }).decision, 'deny', name);
    assert.equal(decideTaskPermission(reqTool(name), { scopeId: 'ws:alpha', readOnly: true }).decision, 'deny', name);
    assert.equal(decideTaskPermission(reqTool(name), { scopeId: 'ws:alpha', previewOnly: true }).decision, 'deny', name);
    assert.equal(isL0ChatPermissionAllowed(reqTool(name), new Set([...DEFAULT_CHAT_INTERNAL_TOOLS, name])), false, name);
  }

  for (const name of READ_PROXY_TOOLS) {
    assert.equal(isL0ChatPermissionAllowed(reqTool(name, {}, 'read'), DEFAULT_CHAT_INTERNAL_TOOLS), true, name);
    assert.equal(decideTaskPermission(reqTool(name, {}, 'read'), { scopeId: 'main' }).decision, 'allow', name);
    assert.equal(decideTaskPermission(reqTool(name, {}, 'read'), { scopeId: 'ws:alpha' }).decision, 'allow', name);
    assert.equal(decideTaskPermission(reqTool(name, {}, 'read'), { scopeId: 'ws:discovery' }).decision, 'deny', name);
    assert.equal(decideTaskPermission(reqTool(name, {}, 'read'), { scopeId: 'ws:alpha', ephemeralWorker: true }).decision, 'deny', name);
    assert.equal(decideTaskPermission(reqTool(name, {}, 'read'), { scopeId: 'ws:alpha', readOnly: true }).decision, 'deny', name);
    assert.equal(decideTaskPermission(reqTool(name, {}, 'read'), { scopeId: 'ws:alpha', previewOnly: true }).decision, 'deny', name);
    assert.equal(isMemoryProxyToolDenied(name, { previewOnly: true }), true, name);
    assert.equal(isMemoryProxyToolDenied(name, { scopeId: 'ws:alpha' }), false, name);
  }
});

test('createMemoryToolSpecs validates schemas strictly and supports partial handlers', async () => {
  const seen = [];
  const handlers = {
    memoryRecall: async (input) => { seen.push(['recall', input]); return { ok: true }; },
    memoryCorrect: async (input) => { seen.push(['correct', input]); return { ok: true }; },
    memoryForget: async (input) => { seen.push(['forget', input]); return { ok: true }; },
  };
  const allSpecs = createInternalToolSpecs(new Proxy(handlers, {
    get(target, prop) { return prop in target ? target[prop] : undefined; },
  }));
  const memSpecs = allSpecs.filter((s) => MEMORY_PROXY_TOOLS.has(s.name));
  assert.deepEqual(memSpecs.map((s) => s.name).sort(), ['kith_memory_correct', 'kith_memory_forget', 'kith_memory_recall']);

  const recallSpec = memSpecs.find((s) => s.name === 'kith_memory_recall');
  await assert.rejects(() => recallSpec.execute({ query: '' }, { lane: 'chat' }));
  await recallSpec.execute({ query: 'deploy note', limit: 3 }, { lane: 'chat' });
  assert.deepEqual(seen[0], ['recall', { query: 'deploy note', limit: 3 }]);

  const forgetSpec = memSpecs.find((s) => s.name === 'kith_memory_forget');
  await assert.rejects(() => forgetSpec.execute({ targetKind: 'event', targetId: 'e1' }, { lane: 'task', taskId: 't1' }));
  await assert.rejects(() => forgetSpec.execute({ targetKind: 'event', targetId: 'e1', operationId: 'op1' }, { lane: 'chat' }));

  const empty = createMemoryToolSpecs({}, () => { throw new Error('should not register'); });
  assert.equal(empty.length, 0);
});

test('MemoryRecallBridge isolates scopes, times out cleanly, deduplicates ACP warm sessions, and caps chars', async () => {
  const calls = [];
  let settings = { ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, primaryTimeoutMs: 40, semanticTimeoutMs: 60, maxCharsPerTurn: 400, acpCumulativeMaxChars: 520 };
  let handler = async (req) => {
    calls.push(req);
    return {
      items: [
        { targetKind: 'memory', id: 'm1', revision: 1, text: 'Preferred editor is Neovim.', basis: 'user_explicit', occurredAt: '2026-12-01T00:00:00Z' },
        { targetKind: 'memory', id: 'm2', revision: 1, text: 'Use strict TypeScript checks in Kith.', basis: 'verified_receipt', occurredAt: '2026-12-02T00:00:00Z' },
      ],
      recentUnextractedEvents: [
        { targetKind: 'event', id: 'e9', revision: 1, text: 'Stop auto-posting on Fridays.', basis: 'event_record', occurredAt: '2026-12-24T10:00:00Z' },
      ],
      suppressedStaleMemoryIds: ['old_m1', 'old_m2'],
    };
  };
  const bridge = new MemoryRecallBridge({
    client: { recall: (req, opts) => handler(req, opts) },
    getSettings: () => settings,
  });

  // Zero recall for discovery / ephemeral / previewOnly / readOnly
  assert.equal(await bridge.recallForChatTurn({ scopeId: 'ws:discovery', sessionId: 's0', query: 'secret' }), null);
  assert.equal(await bridge.recallForWorkerTask({ scopeId: 'ws:alpha', query: 'q', ephemeralWorker: true }), null);
  assert.equal(await bridge.recallForWorkerTask({ scopeId: 'ws:alpha', query: 'q', previewOnly: true }), null);
  assert.equal(await bridge.recallForWorkerTask({ scopeId: 'ws:alpha', query: 'q', readOnly: true }), null);
  assert.equal(await bridge.recallForWorkerTask({ scopeId: 'ws:discovery', query: 'q' }), null);
  assert.equal(calls.length, 0);

  // Worker recall always sends includePlaybookHistory: false
  const workerBlock = await bridge.recallForWorkerTask({ scopeId: 'ws:alpha', workId: 'work-1', query: 'checklist' });
  assert.ok(workerBlock && workerBlock.includes(MEMORY_REFERENCE_HEADER));
  assert.equal(calls[0].includePlaybookHistory, false);
  assert.equal(calls[0].workHint, 'work-1');

  // Chat ACP warm turn 1 includes layered header, unextracted instruction, items, and suppressed count
  const turn1 = await bridge.recallForChatTurn({ scopeId: 'ws:alpha', sessionId: 'acp-1', query: 'editor', isWarmSession: true, isAcpEngine: true });
  assert.ok(turn1);
  assert.ok(turn1.includes(MEMORY_REFERENCE_HEADER));
  assert.ok(turn1.includes('待提炼的近期用户指令'));
  assert.ok(turn1.includes('Stop auto-posting on Fridays.'));
  assert.ok(turn1.includes('已抑制 2 条'));
  const stats1 = bridge.getSessionStats('acp-1');
  assert.ok(stats1.injectedCount > 0 && stats1.totalChars === turn1.length);

  // Turn 2 with identical revisions injects nothing (deduplicated)
  const turn2 = await bridge.recallForChatTurn({ scopeId: 'ws:alpha', sessionId: 'acp-1', query: 'editor', isWarmSession: true, isAcpEngine: true });
  assert.equal(turn2, null);

  // Turn 3 with a new revision is blocked once cumulative cap is hit
  handler = async () => ({
    items: [{ targetKind: 'memory', id: 'm1', revision: 2, text: 'X'.repeat(300), basis: 'user_explicit' }],
  });
  const turn3 = await bridge.recallForChatTurn({ scopeId: 'ws:alpha', sessionId: 'acp-1', query: 'editor', isWarmSession: true, isAcpEngine: true });
  assert.equal(turn3, null);

  // clearSession resets tracking and allows fresh revision
  bridge.clearSession('acp-1');
  assert.deepEqual(bridge.getSessionStats('acp-1'), { injectedCount: 0, totalChars: 0 });
  const afterClear = await bridge.recallForChatTurn({ scopeId: 'ws:alpha', sessionId: 'acp-1', query: 'editor', isWarmSession: true, isAcpEngine: true });
  assert.ok(afterClear && afterClear.includes('m1'));

  // Timeout fallback returns null without blocking
  let aborted = false;
  handler = (_req, opts) => new Promise((resolve) => {
    opts?.signal?.addEventListener('abort', () => { aborted = true; });
    const t = setTimeout(() => resolve({ items: [{ targetKind: 'memory', id: 'late', text: 'too late' }] }), 500);
    t.unref?.();
  });
  const timedOut = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's-to', query: 'slow' });
  assert.equal(timedOut, null);
  assert.equal(aborted, true);

  // Suppressed-only response returns note on fresh non-warm turn
  handler = async () => ({ items: [], suppressedStaleMemoryIds: ['old_9'] });
  const noteOnly = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's-note', query: 'old' });
  assert.ok(noteOnly && noteOnly.includes('已抑制 1 条'));
});

test('workstream-playbooks pure helpers validate and format lifecycle events', () => {
  assert.equal(computePlaybookEventId('lesson_ab12', 3), 'playbook:lesson_ab12:v3');
  assert.throws(() => computePlaybookEventId('bad:id', 1));
  assert.throws(() => computePlaybookEventId('lesson_ab12', 0));
  assert.throws(() => computePlaybookEventId('lesson_ab12', 1.5));

  assert.equal(isPlaybookSourceEventId('playbook:lesson_ab12:v1'), true);
  assert.equal(isPlaybookSourceEventId('playbook:lesson_ab12:v0'), false);
  assert.equal(isPlaybookSourceEventId('message:m1'), false);

  const body = formatPlaybookTransitionBody({
    lessonId: 'lesson_ab12',
    version: 2,
    status: 'superseded',
    scope: 'ws:ops',
    summary: 'Verify receipts before notifying',
    content: 'Wait for platform ID before sending notice.',
    kind: 'invariant',
    niche: 'publishing',
    avoidWhen: 'Dry-run previews',
    supersededBy: 'lesson_cd34',
    reason: 'Replaced by stricter policy',
    updatedAt: '2026-12-25T00:00:00Z',
  });
  assert.ok(body.includes('[Playbook playbook:lesson_ab12:v2]'));
  assert.ok(body.includes('status: superseded'));
  assert.ok(body.includes('supersededBy: lesson_cd34'));
  assert.ok(body.includes('Wait for platform ID before sending notice.'));
});

test('createMemoryToolHandlers blocks ws:* from correct/forget/reflect (P1 #4 & P2 #10) and wiring scopes worker recall + AbortSignal (P1 #5)', async () => {
  let called = 0;
  const fakeClient = {
    recall: async () => { called += 1; return { items: [] }; },
    timeline: async () => { called += 1; return { events: [] }; },
    source: async () => { called += 1; return {}; },
    reflect: async () => { called += 1; return { summary: '' }; },
    correct: async () => { called += 1; return {}; },
    forget: async () => { called += 1; return {}; },
  };
  const handlers = createMemoryToolHandlers({
    client: fakeClient,
    resolveScope: (ctx) => ctx?.taskId === 't_ws' ? 'ws:alpha' : 'main',
    inspectTask: (id) => ({ id, scopeId: 'ws:alpha', status: 'running' }),
    resolveWorkId: () => 'work_alpha',
    authorized: async (_ctx, _name, _input, fn) => { called += 1; return fn(); },
  });

  await assert.rejects(() => handlers.memoryReflect({ query: 'x' }, { lane: 'task', taskId: 't_ws' }), /Forbidden/);
  await assert.rejects(() => handlers.memoryCorrect({ memoryId: 'm1', expectedRevision: 1, value: 'v' }, { lane: 'task', taskId: 't_ws' }), /Forbidden/);
  await assert.rejects(() => handlers.memoryForget({ targetKind: 'memory', targetId: 'm1', operationId: 'op1' }, { lane: 'task', taskId: 't_ws' }), /Forbidden/);
  assert.equal(called, 0, 'must fail fast before calling client or authorized');

  // Wiring must use MEMORY_WORK_ALPHA_TOKEN (not MEMORY_SUPERVISOR_TOKEN) and abort slow HTTP call on timeout.
  const seenAuth = [];
  let clientClosed = false;
  const slowSrv = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    req.on('close', () => { if (!res.writableEnded) clientClosed = true; });
  });
  await new Promise((r) => slowSrv.listen(0, '127.0.0.1', r));
  const slowUrl = `http://127.0.0.1:${slowSrv.address().port}`;
  const wiring = createMemoryServiceWiring({
    getSettings: () => ({
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      autoRecall: true,
      baseUrl: slowUrl,
      primaryTimeoutMs: 25,
      semanticTimeoutMs: 35,
    }),
    secrets: { get: (k) => (k === 'MEMORY_WORK_ALPHA_TOKEN' ? 'tok_ws_alpha' : k === 'MEMORY_SUPERVISOR_TOKEN' ? 'tok_sup' : undefined) },
    outbox: { claimPending: () => [], markAcked: () => {}, markConflict: () => {}, markRetry: () => {}, getStats: () => ({ pending: 0, sending: 0, acked: 0, conflict: 0, failed: 0, lastCursorSeq: 0 }), getCursor: () => 0, setCursor: () => {}, hasUnackedForEntity: () => false },
    artifacts: { readArtifactBinary: () => null },
    startWorker: false,
  });
  try {
    const out = await wiring.recallBridge.recallForWorkerTask({ scopeId: 'ws:alpha', workId: 'work_alpha', query: 'slow' });
    assert.equal(out, null);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(seenAuth[0], 'Bearer tok_ws_alpha', 'worker auto-recall must use work-scoped token, not supervisor');
    assert.equal(clientClosed, true, 'AbortSignal must abort slow HTTP request on timeout');
  } finally {
    wiring.dispose();
    slowSrv.closeAllConnections?.();
    await new Promise((r) => slowSrv.close(r));
  }
});

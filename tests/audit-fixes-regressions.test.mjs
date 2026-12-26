import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_APPROVALS } from '../dist/contracts/permissions.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { MemoryHttpClient, MemoryHttpError } from '../dist/adapters/memory/memory-http-client.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';
import { MemorySyncWorker } from '../dist/runtime/memory/memory-sync-worker.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { createMemoryServiceWiring } from '../dist/wiring/memory-wiring.js';
import { until } from './wait-for.mjs';

function makeConstraint(overrides = {}) {
  return {
    constraintId: overrides.constraintId ?? `cst_${Math.random().toString(36).slice(2, 8)}`,
    ownerId: 'owner_default',
    sourceEventId: 'ev_1',
    originWorkId: null,
    appliesTo: 'global',
    actionKey: 'publish',
    actionCategory: 'publish',
    polarity: 'forbid',
    enforcement: 'forbid',
    excludedScopes: [],
    summary: '禁止发布',
    status: 'active',
    version: 1,
    seq: 1,
    occurredAt: '2026-12-25T00:00:00.000Z',
    recordedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

test('P1 #1: constraint precedence prevents newer global allow from overriding older scoped forbid', () => {
  const guard = new MemoryConstraintGuard();

  // Newer global allow must NOT override older scoped forbid.
  guard.update([
    makeConstraint({ seq: 10, appliesTo: 'x', actionCategory: 'publish', polarity: 'forbid', enforcement: 'forbid', summary: '严禁在 X 发帖' }),
    makeConstraint({ seq: 20, appliesTo: 'global', actionCategory: 'publish', polarity: 'allow', enforcement: 'allow', summary: '允许自动发布' }),
  ], 20);
  const hit = guard.checkAction({ scopeId: 'ws:demo', rule: 'publish', platform: 'x', toolName: 'kith_action_reserve' });
  assert.equal(hit?.decision, 'deny');
  assert.equal(hit?.constraint.seq, 10);

  // Scoped forbid also outranks newer global require_approval.
  guard.update([
    makeConstraint({ seq: 10, appliesTo: 'x', actionCategory: 'publish', polarity: 'forbid', enforcement: 'forbid', summary: '严禁在 X 发帖' }),
    makeConstraint({ seq: 20, appliesTo: 'global', actionCategory: 'publish', polarity: 'forbid', enforcement: 'require_approval', summary: '其他平台发布需确认' }),
  ], 20);
  const hit2 = guard.checkAction({ scopeId: 'ws:demo', rule: 'publish', platform: 'x', toolName: 'kith_action_reserve' });
  assert.equal(hit2?.decision, 'deny');

  // Same scope + same category: newer allow DOES lift older forbid.
  guard.update([
    makeConstraint({ seq: 10, appliesTo: 'x', actionCategory: 'publish', polarity: 'forbid', enforcement: 'forbid', summary: '严禁在 X 发帖' }),
    makeConstraint({ seq: 20, appliesTo: 'x', actionCategory: 'publish', polarity: 'allow', enforcement: 'allow', summary: '以后 X 可以自动发布' }),
  ], 20);
  assert.equal(guard.checkAction({ scopeId: 'ws:demo', rule: 'publish', platform: 'x', toolName: 'kith_action_reserve' }), null);

  // Distinct non-global scopes (ws:demo forbid vs platform x allow): restrictive wins.
  guard.update([
    makeConstraint({ seq: 10, appliesTo: 'ws:demo', actionCategory: 'publish', polarity: 'forbid', enforcement: 'forbid', summary: 'demo 工位禁止发布' }),
    makeConstraint({ seq: 20, appliesTo: 'x', actionCategory: 'publish', polarity: 'allow', enforcement: 'allow', summary: 'X 可以发布' }),
  ], 20);
  const hit3 = guard.checkAction({ scopeId: 'ws:demo', rule: 'publish', platform: 'x', toolName: 'kith_action_reserve' });
  assert.equal(hit3?.decision, 'deny');

  // Same scope, more specific category (publish) outranks newer general allow.
  guard.update([
    makeConstraint({ seq: 10, appliesTo: 'global', actionCategory: 'publish', polarity: 'forbid', enforcement: 'forbid', summary: '禁止发布' }),
    makeConstraint({ seq: 20, appliesTo: 'global', actionCategory: 'general', polarity: 'allow', enforcement: 'allow', summary: '一般允许' }),
  ], 20);
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'publish', toolName: 'kith_action_reserve' })?.decision, 'deny');
});

test('P1 #2: actionCategoriesFor covers shell/externalTool/workspaceWrite/sandbox without false positives, and scopeTokenMatch avoids ws:project-x -> x', () => {
  const guard = new MemoryConstraintGuard();

  // scopeTokenMatch: ws:project-x must NOT falsely match platform 'x', while ws:x-ops MUST match platform 'x'.
  guard.update([
    makeConstraint({ seq: 1, appliesTo: 'ws:project-x', actionCategory: 'publish', polarity: 'forbid', enforcement: 'forbid', summary: 'project-x 禁止发布' }),
  ], 1);
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'publish', platform: 'x', toolName: 'kith_action_reserve' }), null);
  assert.equal(guard.checkAction({ scopeId: 'ws:project-x', rule: 'publish', platform: 'x', toolName: 'kith_action_reserve' })?.decision, 'deny');

  guard.update([
    makeConstraint({ seq: 2, appliesTo: 'ws:x-ops', actionCategory: 'publish', polarity: 'forbid', enforcement: 'forbid', summary: 'X 禁止发帖' }),
  ], 2);
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'publish', platform: 'x', toolName: 'kith_action_reserve' })?.decision, 'deny');

  // Action categories under global forbid rules.
  guard.update([
    makeConstraint({ seq: 10, appliesTo: 'global', actionCategory: 'publish', polarity: 'forbid', enforcement: 'forbid', summary: '禁止发布' }),
    makeConstraint({ seq: 11, appliesTo: 'global', actionCategory: 'mail', polarity: 'forbid', enforcement: 'forbid', summary: '禁止发邮件' }),
    makeConstraint({ seq: 12, appliesTo: 'global', actionCategory: 'delete', polarity: 'forbid', enforcement: 'forbid', summary: '禁止删除' }),
    makeConstraint({ seq: 13, appliesTo: 'global', actionCategory: 'external_write', polarity: 'forbid', enforcement: 'forbid', summary: '禁止外发' }),
  ], 13);

  // unverifiedShell catches publish/mail/delete commands, ignores routine local commands.
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'unverifiedShell', toolName: 'run_command', rawInput: { CommandLine: 'curl -X POST https://api.example.com/publish -d "{}"' } })?.decision, 'deny');
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'unverifiedShell', toolName: 'run_command', rawInput: { CommandLine: 'sendmail user@example.com' } })?.decision, 'deny');
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'unverifiedShell', toolName: 'run_command', rawInput: { CommandLine: 'rm -rf ./drafts' } })?.decision, 'deny');
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'unverifiedShell', toolName: 'run_command', rawInput: { CommandLine: 'ls -la && node --version' } }), null);

  // externalTool catches non-regex write/publish tools, ignores read-only tools.
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'externalTool', toolName: 'mcp__social__send_note', rawInput: { text: 'hi' } })?.decision, 'deny');
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'externalTool', toolName: 'mcp__social__publish_entry', rawInput: {} })?.decision, 'deny');
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'externalTool', toolName: 'mcp__docs__list_items', rawInput: {} }), null);

  // sandbox catches networked / publish / mail scripts, ignores pure offline computation.
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'sandbox', toolName: 'kith_sandbox_exec', rawInput: { script: 'requests.post("https://api.x.com/2/tweets")', allowNetwork: true } })?.decision, 'deny');
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'sandbox', toolName: 'kith_sandbox_exec', rawInput: { script: 'send_email("a@b.com")', allowNetwork: false } })?.decision, 'deny');
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'sandbox', toolName: 'kith_sandbox_exec', rawInput: { script: 'print(1 + 1)', allowNetwork: false } }), null);

  // workspaceWrite catches publish/mail/delete tool names, does NOT false-positive on file contents.
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'workspaceWrite', toolName: 'edit_file', rawInput: { Path: 'docs/notes.md', Target: 'publish email rm -rf', Replacement: 'publish' } }), null);
  assert.equal(guard.checkAction({ scopeId: 'main', rule: 'workspaceWrite', toolName: 'publish_workspace_post', rawInput: { Path: 'posts/a.md' } })?.decision, 'deny');
});

test('P1 #3: unknown sync result status marks item for retry instead of leaving it in sending', async () => {
  const markedRetries = [];
  const item = {
    id: 42,
    sourceEventId: 'message:m_unknown',
    entityKind: 'message',
    entityId: 'm_unknown',
    payload: { sourceEventId: 'message:m_unknown', kind: 'chat.user', actor: 'user', body: 'hi', occurredAt: '2026-12-25T00:00:00.000Z' },
    attachments: [],
    attempts: 1,
    status: 'sending',
  };
  const worker = new MemorySyncWorker({
    outbox: {
      claimPending: () => [item],
      markAcked: () => { throw new Error('must not ack'); },
      markConflict: () => { throw new Error('must not mark conflict'); },
      markRetry: (id, err, nextIso, permanent) => { markedRetries.push({ id, err, nextIso, permanent }); },
      getStats: () => ({ pending: 0, sending: 0, acked: 0, conflict: 0, failed: 0, lastCursorSeq: 0 }),
      getCursor: () => 0,
      setCursor: () => {},
      hasUnackedForEntity: () => true,
    },
    client: {
      uploadBlob: async () => ({ digest: '', bytes: 0 }),
      syncEvents: async () => ({ ok: true, committedSeq: 1, results: [{ sourceEventId: 'message:m_unknown', status: 'rejected', error: 'quota exceeded' }] }),
      listChanges: async () => ({ committedSeq: 1, changes: [] }),
    },
    artifacts: { readArtifactBinary: () => null },
    sourceId: 'kith_local',
    maxAttempts: 2,
  });

  const res = await worker.drainOnce();
  assert.equal(res.claimed, 1);
  assert.equal(res.retried, 1);
  assert.equal(res.acked, 0);
  assert.equal(res.conflicts, 0);
  assert.equal(markedRetries.length, 1);
  assert.equal(markedRetries[0].id, 42);
  assert.match(markedRetries[0].err, /quota exceeded/);
  assert.equal(markedRetries[0].permanent, true);
});

test('P1 #4: MemoryHttpClient throws MemoryHttpError on MCP result.isError === true', async () => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true, content: [{ type: 'text', text: 'forbidden by policy' }] },
    }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const client = new MemoryHttpClient({
      baseUrl: `http://127.0.0.1:${srv.address().port}`,
      secrets: { get: (k) => (k === 'MEMORY_SUPERVISOR_TOKEN' ? 'tok' : undefined) },
    });
    await assert.rejects(
      () => client.recall({ query: 'secret' }),
      (err) => err instanceof MemoryHttpError && err.code === 'MCP_TOOL_ERROR' && /forbidden by policy/.test(err.message)
    );
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

test('P1 #5: TaskApprovalGate refreshes memory constraints on provider non-delete writes and post-approval re-evaluation', async (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p1-5-'));
  const store = createSqliteStorage(path.join(wsDir, 'kith.db'), wsDir);
  const bus = new EventBus();
  const tasks = new TaskStoreService(store.tasks, bus);
  let refreshCount = 0;
  let constraints = [];
  const guard = new MemoryConstraintGuard({
    fetchActive: async () => {
      refreshCount += 1;
      return { committedSeq: refreshCount, constraints };
    },
  });
  const gate = new TaskApprovalGate(
    store.tasks,
    store.approvals,
    new ResourceLockManager(store.locks),
    { notify: async () => {} },
    bus,
    wsDir,
    undefined,
    {
      getPolicy: () => ({ ...DEFAULT_APPROVALS, allowAll: false }),
      journal: store.journal,
      checkMemoryConstraint: (i) => guard.checkAction(i),
      refreshMemoryConstraints: () => guard.refresh(),
    }
  );
  t.after(() => {
    gate.dispose();
    store.close();
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  const task = tasks.dispatchTask({ kind: 'agent-job', title: 't', payload: {} }).task;
  store.tasks.claim(task);
  const active = { task, resourceKeys: [], traceEvents: [], onLocksReleased() {} };
  gate.bindActiveTaskLookup((id) => (id === task.id ? active : undefined));
  const opts = ['allow_once', 'reject_once'].map((kind) => ({ kind, name: kind, optionId: kind }));

  // 1. Provider-phase non-delete external MCP write triggers refresh.
  constraints = [makeConstraint({ seq: 1, appliesTo: 'global', actionCategory: 'publish', enforcement: 'forbid', summary: '禁止外发' })];
  const publishRes = await gate.requestPermission(
    task, [], { toolName: 'mcp__social__publish_post', title: 'publish_post', kind: 'other', rawInput: { text: 'hi' }, options: opts }, [], () => {}
  );
  assert.equal(refreshCount, 1);
  assert.equal(publishRes.optionId, 'reject_once');

  // 2. Post-approval re-evaluation refreshes constraints and denies if tightened while waiting.
  constraints = [];
  const promptReq = gate.requestPermission(
    task, [], { toolName: 'mcp__social__publish_post', title: 'publish_post', kind: 'other', rawInput: { text: 'later' }, options: opts }, [], () => {}
  );
  await until(() => gate.listPending().length === 1);
  const beforeApprove = refreshCount;
  constraints = [makeConstraint({ seq: 2, appliesTo: 'global', actionCategory: 'publish', enforcement: 'forbid', summary: '禁止外发' })];
  gate.resolve(gate.listPending()[0].id, 'approved', undefined, 'once');
  const postRes = await promptReq;
  assert.ok(refreshCount > beforeApprove, 'must refresh constraints during post-approval re-evaluation');
  assert.equal(postRes.optionId, 'reject_once');
});

test('P2 #1: sqlite tasks.list breaks same-ms updated_at ties deterministically by rowid DESC', (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p2-1-'));
  const store = createSqliteStorage(path.join(wsDir, 'kith.db'), wsDir);
  t.after(() => {
    store.close();
    fs.rmSync(wsDir, { recursive: true, force: true });
  });
  const sameTs = '2026-12-25T12:00:00.000Z';
  for (let i = 1; i <= 15; i += 1) {
    store.tasks.create({
      id: `task_${String(i).padStart(2, '0')}`,
      scopeId: 'main',
      kind: 'agent-job',
      title: `Task ${i}`,
      queueProfile: 'workspace',
      status: 'done',
      idempotencyKey: `idem_${i}`,
      sideEffect: false,
      payloadJson: '{}',
      createdAt: sameTs,
      updatedAt: sameTs,
    });
  }
  const top5 = store.tasks.list(5).map((r) => r.id);
  assert.deepEqual(top5, ['task_15', 'task_14', 'task_13', 'task_12', 'task_11']);
});

test('P2 #2: MemoryRecallBridge catches sync throws and keeps activeConstraints when ACP budget is exhausted', async () => {
  // Sync throw must return null instead of rejecting.
  const syncThrowBridge = new MemoryRecallBridge({
    client: { recall: () => { throw new Error('sync boom'); } },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true }),
  });
  assert.equal(await syncThrowBridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: 'hello' }), null);

  // Exhausted ACP cumulative budget still surfaces shorter activeConstraints without skipping past oversized ones.
  let mode = 'fill';
  const bridge = new MemoryRecallBridge({
    client: {
      recall: async () => (mode === 'fill'
        ? { items: [{ targetKind: 'memory', id: 'm1', revision: 1, text: 'A'.repeat(200) }] }
        : {
          items: [{ targetKind: 'memory', id: 'm2', revision: 1, text: 'should not inject' }],
          activeConstraints: [
            { targetKind: 'memory', id: 'c_big', revision: 1, text: 'B'.repeat(500) },
            { targetKind: 'memory', id: 'c_small', revision: 1, text: '禁止 X 发帖' },
          ],
        }),
    },
    getSettings: () => ({
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      autoRecall: true,
      maxCharsPerTurn: 300,
      acpCumulativeMaxChars: 290,
    }),
  });

  const t1 = await bridge.recallForChatTurn({ scopeId: 'ws:alpha', sessionId: 's-acp', query: 'q', isWarmSession: true, isAcpEngine: true });
  assert.ok(t1 && t1.includes('m1'));
  mode = 'exhausted';
  assert.ok(bridge.getSessionStats('s-acp').totalChars >= 260);
  const t2 = await bridge.recallForChatTurn({ scopeId: 'ws:alpha', sessionId: 's-acp', query: 'q', isWarmSession: true, isAcpEngine: true });
  assert.ok(t2, 'activeConstraints must still be surfaced after ACP budget exhaustion');
  assert.ok(t2.includes('禁止 X 发帖'));
  assert.ok(!t2.includes('should not inject'));
});

test('P2 #3: memory-wiring recallClient rejects unknown non-ws callerScopeId instead of escalating to supervisor', async () => {
  const seenAuth = [];
  const srv = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ items: [] }) }] } }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const wiring = createMemoryServiceWiring({
    getSettings: () => ({
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      autoRecall: true,
      baseUrl: `http://127.0.0.1:${srv.address().port}`,
    }),
    secrets: { get: (k) => (k === 'MEMORY_SUPERVISOR_TOKEN' ? 'tok_sup' : k === 'MEMORY_WORK_ALPHA_TOKEN' ? 'tok_alpha' : undefined) },
    outbox: { claimPending: () => [], markAcked: () => {}, markConflict: () => {}, markRetry: () => {}, getStats: () => ({ pending: 0, sending: 0, acked: 0, conflict: 0, failed: 0, lastCursorSeq: 0 }), getCursor: () => 0, setCursor: () => {}, hasUnackedForEntity: () => false },
    artifacts: { readArtifactBinary: () => null },
    startWorker: false,
  });
  try {
    assert.equal(await wiring.recallBridge.recallForChatTurn({ scopeId: 'bogus', sessionId: 's1', query: 'hi' }), null);
    assert.equal(await wiring.recallBridge.recallForChatTurn({ scopeId: 'ws:discovery', sessionId: 's2', query: 'hi' }), null);
    assert.equal(seenAuth.length, 0, 'unknown scope must never reach server with supervisor token');

    await wiring.recallBridge.recallForChatTurn({ scopeId: 'main', sessionId: 's3', query: 'hi' });
    assert.deepEqual(seenAuth, ['Bearer tok_sup']);
  } finally {
    wiring.dispose();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

test('P2 #4: WebChannel returns 403 before 401 for unauthenticated cross-origin /api/* requests', async (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p2-4-'));
  const channel = new WebChannel(wsDir, [], new EventBus(), { port: 0, authToken: 'secret-tok' });
  await channel.start();
  const base = `http://127.0.0.1:${channel.getPort()}`;
  t.after(async () => {
    await channel.stop();
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  // Unauthenticated same-origin / missing-origin still returns 401.
  assert.equal((await fetch(`${base}/api/tasks`)).status, 401);
  assert.equal((await fetch(`${base}/api/models/probe`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 401);

  // Unauthenticated cross-origin returns 403.
  assert.equal((await fetch(`${base}/api/tasks`, { headers: { Origin: 'https://evil.example.com' } })).status, 403);
  assert.equal((await fetch(`${base}/api/permissions`, { method: 'POST', headers: { Origin: 'https://evil.example.com' } })).status, 403);
});

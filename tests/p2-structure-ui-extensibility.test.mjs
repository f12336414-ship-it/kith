import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { CompositeNotifier } from '../dist/adapters/channels/im-notifier.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createDefaultDiscoveryCollectors } from '../dist/adapters/signals/discovery-collectors.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../dist/contracts/discovery-types.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { DiscoveryService } from '../dist/runtime/discovery-service.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { PermissionSession } from '../dist/runtime/permissions/permission-session.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskCompletionCoordinator } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { recoverInterruptedWorkstreams } from '../dist/runtime/workstreams/workstream-startup-recovery.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { discoverySourceSummary } from '../web/growth-discovery.js';
import { initWorkInspectorPane } from '../web/work-inspector-pane.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p2-b8-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeFakeElement(tag) {
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    dataset: {},
    value: '',
    placeholder: '',
    readOnly: false,
    disabled: false,
    textContent: '',
    children: [],
    parent: null,
    _innerHTML: '',
    get innerHTML() { return this._innerHTML; },
    set innerHTML(val) {
      this._innerHTML = String(val);
      if (this.tagName === 'FORM' && val.includes('<textarea')) {
        const ta = makeFakeElement('textarea');
        ta.id = 'work-inspector-chat-input';
        ta.parent = this;
        const btn = makeFakeElement('button');
        btn.parent = this;
        this.children = [ta, btn];
      }
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatch(type, ev = {}) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    },
    append(...nodes) {
      for (const n of nodes) n.parent = this;
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      for (const n of nodes) n.parent = this;
      this.children = [...nodes];
    },
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
      this.parent = null;
    },
    querySelector(sel) {
      const match = (n) => (
        (sel.startsWith('#') && n.id === sel.slice(1)) ||
        n.tagName.toLowerCase() === sel.toLowerCase()
      );
      const walk = (nodes) => {
        for (const n of nodes) {
          if (match(n)) return n;
          const hit = walk(n.children || []);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this.children);
    },
    querySelectorAll() { return []; },
    focus() {},
    scrollIntoView() {},
  };
  return el;
}

test('T23: Work inspector isolates late async responses, preserves chat drafts across desk switches, and escapes discovery gaps', async () => {
  // 1. Discovery cursor gapReason renders warn tone (never ok) and escapes HTML.
  const pillHtml = discoverySourceSummary([
    { sourceKey: 'x_ai', source: 'x', enabled: true, consecutiveFailures: 0, gapReason: 'paidApisEnabled=false <script>alert(1)</script>' },
  ]);
  assert.match(pillHtml, /disc-source-pill warn/);
  assert.match(pillHtml, /缺口:/);
  assert.doesNotMatch(pillHtml, /<script>/);

  // 2. Work inspector late response + draft preservation in real DOM module.
  const prevDoc = globalThis.document;
  const root = makeFakeElement('div');
  globalThis.document = {
    createElement: (tag) => makeFakeElement(tag),
  };
  try {
    let resolveAlpha;
    const makeDetail = (slug, title, activitySummary) => ({
      workstream: {
        slug, title, status: 'active', autonomy: 'draft', cadences: [], platforms: [],
        platformHealth: [], body: 'goal', updatedAt: '2026-12-15T00:00:00Z',
      },
      activity: [{ id: `act_${slug}`, kind: 'trigger', at: '2026-12-15T00:00:00Z', summary: activitySummary }],
      messages: [],
      runs: [],
      artifacts: [],
      skills: [],
    });

    const pane = initWorkInspectorPane({
      root,
      api: async (url) => {
        if (url.includes('/alpha/detail')) {
          return new Promise((resolve) => {
            resolveAlpha = () => resolve({ detail: makeDetail('alpha', 'Alpha <script>1</script>', 'Alpha fresh') });
          });
        }
        if (url.includes('/beta/detail')) {
          return { detail: makeDetail('beta', 'Beta Desk', 'Beta settled <script>xss</script>') };
        }
        return {};
      },
      showToast: () => {},
      openPreview: () => {},
      openWorkInChat: () => {},
    });

    const panel = root.children[0];
    const alphaReq = pane.select('alpha', 'chat');
    // Immediately switch to beta before alpha detail resolves!
    await pane.select('beta', 'chat');
    assert.equal(pane.getSelectedSlug(), 'beta');
    assert.match(panel.innerHTML, /Beta Desk/);

    // Now alpha's late response resolves -> MUST NOT overwrite beta's panel or selected slug!
    resolveAlpha();
    await alphaReq;
    assert.equal(pane.getSelectedSlug(), 'beta');
    assert.match(panel.innerHTML, /Beta Desk/);
    assert.equal(panel.innerHTML.includes('Alpha fresh'), false);

    // Type draft in beta chat, switch to alpha (resolved quickly), switch back to beta -> draft retained!
    const betaForm = root.querySelector('#work-inspector-chat-form');
    const betaInput = betaForm.querySelector('textarea');
    betaInput.value = '继续检查 beta 未完成 草稿';
    betaInput.dispatch('input');

    const pAlpha2 = pane.select('alpha', 'chat');
    resolveAlpha();
    await pAlpha2;
    assert.equal(panel.innerHTML.includes('<script>1</script>'), false);

    await pane.select('beta', 'chat');
    const restoredInput = root.querySelector('#work-inspector-chat-form').querySelector('textarea');
    assert.equal(restoredInput.value, '继续检查 beta 未完成 草稿');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('T23: TaskCompletionCoordinator isolates non-critical mirror/notify errors and preserves un-acked retry on settlement error', () => {
  const bus = new EventBus();
  let ackCount = 0;
  let shouldThrowSettle = true;
  const taskRow = { id: 't_err_1', kind: 'ops', scopeId: 'ws:a', payloadJson: JSON.stringify({ originScopeId: 'main' }) };
  const coord = new TaskCompletionCoordinator({
    eventBus: bus,
    outbox: {
      getById: () => taskRow,
      listPendingDeliveries: () => [],
      ackDelivery: () => { ackCount++; },
    },
    deliverWorkerReceipt: () => {},
    onReceiptSettled: () => { if (shouldThrowSettle) throw new Error('DB transient error'); },
    recordScopeMirror: () => { throw new Error('Mirror non-critical failure'); },
    notifyCompleted: () => { throw new Error('Notice non-critical failure'); },
    sendSystemFollowup: async () => ({ reply: 'ok' }),
    deliverFallback: () => {},
    maxConsecutiveAutoTurns: 0,
  });

  coord.start();
  try {
    const receipt = { taskId: 't_err_1', scopeId: 'ws:a', status: 'done', summary: 'done', finishedAt: new Date().toISOString() };
    bus.emit('task.completed', { receipt });
    assert.equal(ackCount, 0, 'settlement failure must preserve un-acked delivery for retry');

    shouldThrowSettle = false;
    bus.emit('task.completed', { receipt });
    assert.equal(ackCount, 1, 'non-critical mirror/notify failures must NOT drop ack or block delivery');
  } finally {
    coord.dispose();
  }
});

test('T24: Brand-new forum RSS source integrates E2E without core edits; single policy rule governs all 4 task paths; action tools validate without unsafe casts', async () => {
  // Static check: action-tools.ts uses zero `as unknown as` casts.
  const actionToolsSrc = fs.readFileSync(path.join(process.cwd(), 'src/adapters/capabilities/action-tools.ts'), 'utf8');
  assert.equal(actionToolsSrc.includes('as unknown as'), false);

  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const settingsStore = new SettingsStore(ws);
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const proactive = new ProactiveEngine(store.proactive, mem, new CompositeNotifier([]), bus);
    const workstreams = new WorkstreamService({
      memory: mem, artifacts: store.artifacts, tasks, proactive,
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: store.workstreams, actionRepo: store.actions,
      monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events, eventBus: bus,
    });
    const actionGuard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });

    try {
      // 1. Add a brand-new 'forum' RSS source with ZERO code changes to core scheduling/permissions/notifier.
      settingsStore.update({
        discovery: {
          ...DEFAULT_DISCOVERY_SETTINGS,
          enabled: true,
          quietHoursStart: '00:00',
          quietHoursEnd: '00:00',
          defaultCreationWorkstream: 'policy-ws',
          sources: [{ key: 'forum_rust', source: 'forum', enabled: true, url: 'https://rust-forum.example/feed.xml' }],
        },
      });
      const forumFeed = `<?xml version="1.0"?><rss version="2.0"><channel><title>Rust Forum</title>
        <item><guid>topic-77</guid><title>Zero-copy SQLite WAL tips</title><link>https://rust-forum.example/t/77</link><pubDate>${new Date().toUTCString()}</pubDate><description>Discussion on WAL checkpoints</description></item>
      </channel></rss>`;
      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors({ fetchImpl: async () => new Response(forumFeed, { status: 200 }) }),
        messageRepo: store.messages,
        eventBus: bus,
        dispatchCreationTask: (i) => tasks.dispatchTask(i),
      });
      const col = await svc.collectSource({ key: 'forum_rust', source: 'forum', enabled: true, url: 'https://rust-forum.example/feed.xml' });
      assert.equal(col.insertedItems, 1);
      const discId = svc.listDiscoveries()[0].id;
      svc.saveResearch({ discoveryId: discId, score: 85, shareEligible: true, creationEligible: true, facts: ['Verified WAL checkpoint doc'] });
      const shared = await svc.deliverSelectedShares(Date.now());
      assert.equal(shared.shared.length, 1);
      const created = svc.handoffToCreation({ discoveryId: discId });
      assert.ok(created.taskId);

      // 2. Single policy rule (ws:policy-ws -> sandbox: 'deny') applies identically across ALL 4 paths:
      //    (a) chat-dispatched task, (b) scheduled workstream-step, (c) delegated child task, (d) startup-recovered task.
      workstreams.createWorkstream({ slug: 'policy-ws', title: 'Policy WS', status: 'active', autonomy: 'full' });
      store.localConstraints.upsert({scopeKey:'ws:policy-ws',actionKey:'sandbox',effect:'forbid',sourceText:'owner sandbox restriction'});
      const guard=new MemoryConstraintGuard({localConstraints:store.localConstraints});
      const perm = new PermissionSession({ checkMemoryConstraint:i=>guard.checkAction(i), autonomy: () => 'full' });
      const sandboxCall = { sessionId: 's', options: [], toolName: 'kith_sandbox_exec', kind: 'execute', title: 'sb', rawInput: { workDir: ws, command: 'ls' } };

      const tChat = tasks.dispatchTask({ kind: 'ops', title: 'Chat task', project: 'policy-ws', sideEffect: false }, undefined, { origin: 'user_web' }).task;
      const tStep = tasks.dispatchTask({
        kind: 'workstream-step', title: 'Step task', project: 'policy-ws', sideEffect: true,
        payload: { workstreamSlug: 'policy-ws' },
      }, undefined, { origin: 'workstream_schedule' }).task;
      const tChild = tasks.dispatchTask({ kind: 'research', title: 'Child task', project: 'policy-ws', sideEffect: false }, undefined, { origin: 'task', parentTaskId: tStep.id, parentScopeId: tStep.scopeId }).task;

      assert.equal(perm.evaluate(tChat, sandboxCall, { workspaceDir: ws, cwd: ws }).decision, 'deny');
      assert.equal(perm.evaluate(tStep, sandboxCall, { workspaceDir: ws, cwd: ws }).decision, 'deny');
      assert.equal(perm.evaluate(tChild, sandboxCall, { workspaceDir: ws, cwd: ws }).decision, 'deny');
      assert.equal(decideTaskPermission(sandboxCall, { scopeId: 'ws:policy-ws' }).decision, 'ask');

      // Interrupted task reconciled + recovered on startup also hits same deny policy!
      const lifecycle = new TaskLifecycleService(store.tasks);
      for (const tid of [created.taskId, tChat.id, tChild.id]) {
        const c = lifecycle.claim(store.tasks.getById(tid));
        lifecycle.complete(tid, c.attempt.id, { taskId: tid, status: 'done', summary: 'done', finishedAt: new Date().toISOString() });
      }
      lifecycle.claim(tStep);
      tasks.reconcileOnStartup();
      const recSlugs = recoverInterruptedWorkstreams({
        taskRepo: store.tasks, workstreams, schedule: store.schedule, actionRepo: store.actions,
        triggerStep: (slug, opts) => {
          const r = tasks.dispatchTask({
            kind: 'workstream-step', title: 'Rec', project: slug,
            payload: { project: slug, summary: opts.summary },
          }, undefined, { origin: 'recovery' });
          return { accepted: true, task: r.task };
        },
      });
      assert.deepEqual(recSlugs, ['policy-ws']);
      const tRecovered = store.tasks.list(10).find((t) => t.id !== tChat.id && t.id !== tStep.id && t.id !== tChild.id && t.title === 'Rec');
      assert.ok(tRecovered);
      assert.equal(perm.evaluate(tRecovered, sandboxCall, { workspaceDir: ws, cwd: ws }).decision, 'deny');

      // 3. Action tools validate valid & invalid Zod inputs cleanly across both MCP specs.
      const handlers = createInternalToolHandlers({
        workspaceDir: ws, workstreams, memory: mem, tasks,
        sandbox: { name: 's', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { listRuns: () => [], runSelfHeal: async () => ({}) },
        proactive, loginPrompts: { requestLogin: async () => ({ ok: false }) },
        cancelTask: async () => ({ ok: true, id: 'x', alreadyDone: false }),
        actionGuard,
      });
      const specs = createInternalToolSpecs(handlers, {
        workspaceDir: ws,
        notifier: new CompositeNotifier([]),
        run: (_id, _t, _i, fn) => fn(new AbortController().signal),
      });
      const reserveTool = specs.find((s) => s.name === 'kith_action_reserve');
      await assert.rejects(() => reserveTool.execute({ platform: '' }, { lane: 'task', taskId: tStep.id }));
      const reserved = await reserveTool.execute(
        { platform: 'blog', account: 'acc1', actionType: 'publish', content: 'hello', mediaKeys: ['a.png'] },
        { lane: 'task', taskId: tStep.id },
      );
      assert.equal(reserved.allowed, true);
    } finally {
      actionGuard.dispose();
      workstreams.dispose();
      proactive.dispose();
      store.close();
    }
  });
});

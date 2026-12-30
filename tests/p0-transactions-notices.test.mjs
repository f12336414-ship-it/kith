import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_DISCOVERY_SETTINGS } from '../dist/contracts/discovery-types.js';
import { shouldBroadcastTaskCompletion } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { buildWorkstreamNoticeJob } from '../dist/runtime/workstreams/workstream-notices.js';
import { bootP0Harness, sha256, withSqliteFault, withTempWs } from './helpers/p0-harness.mjs';
import { until } from './wait-for.mjs';

test('T11: Transaction A/B/C atomicity under SQLite fault injection & replay produces zero orphan tasks/notices', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      let env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });

      // 1. Inject fault during Transaction A (`INSERT INTO tasks`) -> no task row, no action row, no event increment!
      await withSqliteFault(
        env.dbPath,
        'fault_tx_a',
        "CREATE TRIGGER fault_tx_a BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'disk full tx A'); END;",
        async () => {
          assert.throws(() => env.tasks.dispatchTask({
            kind: 'workstream-step', title: 'Atomic A', project: 'blog-ops', queueProfile: 'workspace', sideEffect: true,
          }), /disk full tx A/);
        },
      );
      assert.equal(env.tasks.listTasks(20).length, 0);

      // 2. Dispatch real task + event, then fault Transaction C at notice insert -> rolls back ALL (applied=0, wait_for unchanged, event stays dispatched)!
      const evt = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'txc_1', targetSlug: 'blog-ops', priority: 1, title: 'TxC', summary: 'Need reply', payload: {},
      }).record;
      const res = env.runtime.triggerStep('blog-ops', { source: 'user', summary: 'handle', data: { eventIds: [evt.id] } });
      assert.equal(res.accepted, true);
      env.store.events.markDispatched([evt.id], res.task.id);
      const rawAsk = '需拍板\n```kith-result\n{"status":"blocked","blocker":"user","summary":"请拍板TxC"}\n```';
      const receipt = { taskId: res.task.id, scopeId: 'ws:blog-ops', status: 'done', summary: '需拍板', finishedAt: new Date().toISOString() };

      await withSqliteFault(
        env.dbPath,
        'fault_tx_c',
        "CREATE TRIGGER fault_tx_c BEFORE INSERT ON notice_deliveries BEGIN SELECT RAISE(ABORT, 'disk full tx C'); END;",
        async () => {
          assert.throws(() => env.runtime.onTaskCompleted(res.task, receipt, rawAsk), /disk full tx C/);
        },
      );
      assert.equal(env.store.schedule.canApplyStep('blog-ops', res.task.id), true);
      assert.notEqual(env.workstreams.getWorkstream('blog-ops').waitFor, 'user');
      assert.equal(env.store.events.listPendingBySlug('blog-ops')[0].status, 'dispatched');
      assert.equal(env.store.proactive.listNotices().length, 0);

      // 3. Complete Transaction C cleanly, then replay onTaskCompleted + reopen -> exact 1 notice delivery!
      const currentTask = env.store.tasks.getById(res.task.id);
      const attemptId = currentTask.status === 'queued'
        ? env.lifecycle.claim(currentTask).attempt.id
        : currentTask.activeAttemptId;
      env.lifecycle.complete(res.task.id, attemptId, receipt, rawAsk);
      env.bus.emit('task.completed', { receipt, rawOutput: rawAsk });
      await until(() => env.deliveries.length === 1);
      assert.equal(env.workstreams.getWorkstream('blog-ops').waitFor, 'user');
      assert.equal(env.store.schedule.canApplyStep('blog-ops', res.task.id), false);

      env.runtime.onTaskCompleted(res.task, receipt, rawAsk);
      env = await h.reopen();
      await env.proactive.checkTransitionWindow(new Date(Date.now() + 120_000));
      assert.equal(env.deliveries.length, 1);
    } finally {
      await h.close();
    }
  });
});

test('T12: SQLite authoritative workstream control fields block Markdown escalation and protect concurrent body edits', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      let env = h.env;
      env.workstreams.createWorkstream({ slug: 'douyin-ops', title: 'Douyin', autonomy: 'manual', goal: 'Original body' });
      env.workstreams.updateWorkstream('douyin-ops', { status: 'paused', autonomy: 'manual' });
      const initial = env.workstreams.getWorkstream('douyin-ops');
      assert.equal(initial.status, 'paused');
      assert.equal(initial.autonomy, 'manual');

      // Hand-edit Markdown frontmatter to attempt silent autonomy=full, status=active escalation + edit body.
      const docPath = path.join(ws, 'memory', 'projects', 'douyin-ops.md');
      fs.writeFileSync(docPath, '---\nstatus: active\nautonomy: full\nwaitFor: \n---\n# Douyin\n\n## 目标与定位\nEdited body directly on disk\n', 'utf8');
      env.workstreams.syncAllFromMemory();

      const afterSync = env.workstreams.getWorkstream('douyin-ops');
      assert.equal(afterSync.status, 'paused', 'Markdown sync cannot escalate SQLite status');
      assert.equal(afterSync.autonomy, 'manual', 'Markdown sync cannot escalate SQLite autonomy');
      assert.ok(afterSync.frontmatterDiff?.status);
      assert.ok(afterSync.frontmatterDiff?.autonomy);

      // Markdown projection must NOT clobber concurrent disk body edit when bodyRevision diverges!
      env.workstreams.projectControlMarkdown('douyin-ops');
      const diskAfterProject = fs.readFileSync(docPath, 'utf8');
      assert.match(diskAfterProject, /Edited body directly on disk/);

      env = await h.reopen();
      assert.equal(env.workstreams.getWorkstream('douyin-ops').autonomy, 'manual');
    } finally {
      await h.close();
    }
  });
});

test('T13: NoticeDelivery private_share excludes webhooks, suspends on fingerprint change, and filters internal broadcasts', async () => {
  await withTempWs(async (ws) => {
    let qqFp = 'fp-owner-v1';
    const sentQQ = [];
    const sentFeishu = [];
    const h = bootP0Harness(ws, {
      channels: [
        { destination: () => 'qq:app1:owner', recipientFingerprint: () => qqFp, notify: async (t, b) => { sentQQ.push({ t, b }); } },
        { destination: () => 'feishu:group1', recipientFingerprint: () => 'fp-feishu', notify: async (t, b) => { sentFeishu.push({ t, b }); } },
        { destination: () => 'desktop', notify: async () => {} },
      ],
    });
    try {
      const env = h.env;
      // 1. Excludes desktop & feishu group webhooks from private share targets.
      const targets = env.discovery.listShareTargets();
      assert.deepEqual(targets.map((t) => t.id), ['qq:app1:owner']);

      env.settings.update({
        discovery: {
          ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, quietHoursStart: '00:00', quietHoursEnd: '00:00',
          privateShareTarget: 'qq:app1:owner',
        },
      });

      // 2. First private share succeeds to fp-owner-v1.
      const res1 = await env.proactive.enqueuePrivateNotice({
        topicKey: 'discovery:d1', title: 'Discovery 1', body: 'Fact verified',
        channelId: 'qq:app1:owner', fingerprint: 'fp-owner-v1', dedupeKey: 'disc:d1:r1',
      });
      assert.equal(res1.status, 'delivered');
      assert.equal(sentQQ.length, 1);
      assert.equal(sentFeishu.length, 0);

      // 3. Recipient binding changes (fingerprint mutates to fp-stranger-v2) -> suspended, ZERO leakage!
      qqFp = 'fp-stranger-v2';
      const res2 = await env.proactive.enqueuePrivateNotice({
        topicKey: 'discovery:d2', title: 'Discovery 2', body: 'Private item',
        channelId: 'qq:app1:owner', fingerprint: 'fp-owner-v1', dedupeKey: 'disc:d2:r1',
      });
      assert.equal(res2.channelStatus, 'suspended');
      assert.equal(sentQQ.length, 1);
      assert.equal(sentFeishu.length, 0);

      // 4. shouldBroadcastTaskCompletion filters workstream-step, ws:discovery, discovery-*, and previewOnly tasks.
      assert.equal(shouldBroadcastTaskCompletion({ kind: 'workstream-step', scopeId: 'ws:blog-ops' }, { status: 'done' }), false);
      assert.equal(shouldBroadcastTaskCompletion({ kind: 'research', scopeId: 'ws:discovery' }, { status: 'done', scopeId: 'ws:discovery' }), false);
      assert.equal(shouldBroadcastTaskCompletion({ kind: 'discovery-research', scopeId: 'ws:douyin-ops' }, { status: 'done' }), false);
      assert.equal(shouldBroadcastTaskCompletion({ kind: 'media', scopeId: 'ws:douyin-ops', capabilityCeiling: { autonomy: 'draft', origin: 'discovery', previewOnly: true } }, { status: 'done' }), false);
      assert.equal(shouldBroadcastTaskCompletion({ kind: 'ad-hoc', scopeId: 'main' }, { status: 'done', scopeId: 'main' }), true);
    } finally {
      await h.close();
    }
  });
});

test('T14: Archive safety guards preserve tasks linked to unresolved actions, unapplied runs, open events, and active deliveries', async () => {
  await withTempWs(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      const env = h.env;
      const oldIso = '2020-01-10T00:00:00.000Z';
      const insTask = (id, status = 'done') => {
        const db = new DatabaseSync(env.dbPath);
        try {
          db.prepare(
            `INSERT INTO tasks (id, scope_id, kind, title, queue_profile, status, idempotency_key, side_effect, effect_started, payload_json, created_at, updated_at)
             VALUES (?, 'ws:blog-ops', 'workstream-step', ?, 'workspace', ?, ?, 1, 1, '{}', ?, ?)`,
          ).run(id, id, status, `k_${id}`, oldIso, oldIso);
        } finally {
          db.close();
        }
      };

      insTask('t_safe_old');
      insTask('t_guard_action');
      insTask('t_guard_unapplied');
      insTask('t_guard_event');
      insTask('t_guard_delivery');

      // Link guards onto the 4 protected old tasks.
      const act = env.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'k_arch', content: 'x',
        taskId: 't_guard_action', scopeId: 'ws:blog-ops',
      });
      env.actionGuard.finish({ actionId: act.actionId, status: 'uncertain', note: 'keep old task' }, { taskId: 't_guard_action', scopeId: 'ws:blog-ops' });

      const db = new DatabaseSync(env.dbPath);
      try {
        db.prepare(`INSERT INTO workstream_runs (workstream_slug, task_id, applied, created_at) VALUES ('blog-ops', 't_guard_unapplied', 0, ?)`).run(oldIso);
      } finally {
        db.close();
      }

      const ev = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'ev_arch_1', targetSlug: 'blog-ops', priority: 1, title: 'Old ev', summary: 'S', payload: {},
      }).record;
      env.store.events.markDispatched([ev.id], 't_guard_event');
      env.store.events.resolveByIds([ev.id], 'needs_check', 'keep old task');

      env.store.discovery.commitSourceBatch({
        sourceKey: 'gh', source: 'github', accountScope: 'public', enabled: true, ok: true,
        checkedAt: oldIso, nextRunAt: oldIso,
        items: [{ source: 'github', accountScope: 'public', rawItemId: 'g1', url: 'https://github.com/a/b', canonicalUrl: 'https://github.com/a/b', entityKey: 'gh:a/b', title: 'ab', summary: 'ab', publishedAt: oldIso }],
      });
      const discId = env.store.discovery.listDiscoveries({ limit: 5 })[0].id;
      env.store.discovery.reserveDelivery({
        discoveryId: discId, revision: 1, destinationKind: 'creation', destinationTarget: 'douyin-ops', taskId: 't_guard_delivery',
      });

      const res = env.store.archive.archiveOlderThan(90, new Date('2026-12-15T00:00:00.000Z'));
      assert.equal(res.archivedTasks, 1);
      assert.equal(env.store.tasks.getById('t_safe_old'), null);
      assert.ok(env.store.tasks.getById('t_guard_action'));
      assert.ok(env.store.tasks.getById('t_guard_unapplied'));
      assert.ok(env.store.tasks.getById('t_guard_event'));
      assert.ok(env.store.tasks.getById('t_guard_delivery'));
    } finally {
      await h.close();
    }
  });
});

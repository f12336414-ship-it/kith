import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiscoveryRoutes } from '../dist/adapters/channels/web-routes-discovery.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createDefaultDiscoveryCollectors } from '../dist/adapters/signals/discovery-collectors.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../dist/contracts/discovery-types.js';
import { sanitizePublicText, normalizeAngleKey } from '../dist/domain/discovery/creation.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { DiscoveryService } from '../dist/runtime/discovery-service.js';
import { TaskCompletionCoordinator } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { PermissionSession } from '../dist/runtime/permissions/permission-session.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { discoveryCardHtml } from '../web/growth-discovery.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-disc-p3-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

test('Phase 3: Sanitization & normalization block secret/private leaks and deduplicate cosmetic angle changes', () => {
  assert.equal(normalizeAngleKey('  Day2 · Demo! '), 'day2-demo');
  assert.equal(normalizeAngleKey(''), 'default');

  const dirty = '联系 alice@private.com 或 http://127.0.0.1:3190 读取 /home/fdl/kith/.env token=sk-secret123456789012 Bearer abcdefghij1234';
  const clean = sanitizePublicText(dirty);
  assert.doesNotMatch(clean, /alice@private\.com|127\.0\.0\.1:3190|\/home\/fdl|sk-secret123456|abcdefghij1234/);
});

test('Phase 3: Deduplicated single creation task, previewOnly boundary, zero external writes, and natural chat handoff', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const settingsStore = new SettingsStore(ws);
    settingsStore.update({
      discovery: { ...DEFAULT_DISCOVERY_SETTINGS, defaultCreationWorkstream: 'douyin-ops' },
    });
    settingsStore.update({
      discovery: { ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, pausePublish: true, defaultCreationWorkstream: 'douyin-ops' },
    });
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const workstreams = new WorkstreamService({
      memory: mem, artifacts: store.artifacts, tasks, proactive,
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: store.workstreams, actionRepo: store.actions,
      monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
      eventBus: bus,
    });
    // Markdown says full mode, structured record starts as draft; pausePublish=true still restricts creation.
    workstreams.createWorkstream({ slug: 'douyin-ops', title: '抖音运营', status: 'active', autonomy: 'draft', goal: 'AI 赛博人生短视频' });

    try {
      assert.ok(store.getSchemaVersion() >= 17);
      const batch = store.discovery.commitSourceBatch({
        sourceKey: 'gh_ai', source: 'github', accountScope: 'public', enabled: true, ok: true,
        checkedAt: '2026-12-15T04:00:00.000Z', nextRunAt: '2026-12-15T05:00:00.000Z',
        items: [
          {
            source: 'github', accountScope: 'public', rawItemId: 'gh-7',
            url: 'https://github.com/foo/plant-guard', canonicalUrl: 'https://github.com/foo/plant-guard',
            entityKey: 'github:foo/plant-guard', title: 'foo/plant-guard', summary: 'Timelapse plant guard',
            publishedAt: '2026-12-15T03:00:00.000Z',
          },
          {
            source: 'hackernews', accountScope: 'public', rawItemId: 'hn-8',
            url: 'https://github.com/foo/plant-guard', canonicalUrl: 'https://github.com/foo/plant-guard',
            entityKey: 'github:foo/plant-guard', title: 'Show HN: Plant Guard', summary: 'HN discussion',
            publishedAt: '2026-12-15T03:30:00.000Z',
          },
        ],
      });
      const discId = batch.affectedDiscoveryIds[0];
      store.discovery.upsertResearch({
        discoveryId: discId, score: 85, creationEligible: true,
        kithTake: '当一天赛博园丁，测试夜间缺水抗议动画。联系 bob@secret.org Bearer secrettoken12345',
        facts: ['支持定时拍延时 + 叶片识别', '私聊地址 http://127.0.0.1:3190/admin 不可泄露'],
        openQuestions: ['夜间低光照误判未见作者实测'],
      });

      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors(),
        messageRepo: store.messages,
        eventBus: bus,
        getWorkstreamAutonomy: (s) => store.workstreams.getBySlug(s)?.autonomy,
        dispatchCreationTask: (input) => tasks.dispatchTask(input),
        hashArtifact: (rel) => store.artifacts.hashArtifact?.(rel) ?? null,
      });

      // Clicking/calling twice + auto-handoff creates ONLY 1 task and 1 delivery.
      const first = svc.handoffToCreation({ discoveryId: discId });
      const second = svc.handoffToCreation({ discoveryId: discId });
      const auto = svc.dispatchAutoCreationHandoffs();
      assert.equal(first.deduplicated, false);
      assert.equal(second.deduplicated, true);
      assert.equal(second.taskId, first.taskId);
      assert.equal(auto.length, 0, 'already created for (discId, douyin-ops), auto sweep skips');
      assert.equal(store.discovery.listDeliveries({ discoveryId: discId, destinationKind: 'workstream_creation' }).length, 1);

      // Natural-language "做成视频" in chat context assembly is strictly read-only (0 auto-dispatches).
      store.messages.append({
        id: 'discovery-share-1', sessionId: 's', scopeId: 'main', role: 'assistant',
        content: `推荐 [发现编号: ${discId}]`, createdAt: new Date().toISOString(),
      });
      const chatRes = svc.resolveChatContext('做成视频');
      assert.ok(chatRes && chatRes.includes(discId) && chatRes.includes('只读意图提示'));
      assert.equal(store.tasks.list(20).filter((t) => t.title.includes('发现选题')).length, 1);

      // Verify strict preview-only & public-only constraints in dispatched task payload, plus zero external actions.
      const task = store.tasks.getById(first.taskId);
      assert.equal(task.sideEffect, false);
      assert.equal(task.scopeId, 'ws:douyin-ops');
      const payload = JSON.parse(task.payloadJson);
      assert.equal(payload.autonomyLimit, 'draft');
      assert.equal(payload.previewOnly, true);
      assert.doesNotMatch(JSON.stringify(payload.publicBrief), /bob@secret\.org|secrettoken12345|127\.0\.0\.1:3190/);
      assert.match(payload.publicBrief.objective, /https:\/\/github\.com\/foo\/plant-guard/);
      assert.equal(store.actions.listRecent({}).length, 0);

      // Even if target workstream switches to 'full', PermissionSession MUST hard-deny publish/draft on previewOnly task!
      const permSession = new PermissionSession({ checkMemoryConstraint:()=>null, autonomy: () => 'full' });
      const pubCheck = permSession.evaluate(task, {
        sessionId: 's', options: [], toolName: 'mcp__kith-core__kith_action_reserve', kind: 'other', title: 'pub',
        rawInput: { platform: 'douyin', account: 'kith', actionType: 'publish', content: 'hi' },
      }, { workspaceDir: ws, cwd: ws, allowedWriteRoots: [ws] });
      assert.equal(pubCheck.decision, 'deny');
      const writeCheck = permSession.evaluate(task, {
        sessionId: 's', options: [], toolName: 'write_file', kind: 'edit', title: 'write preview',
        rawInput: { path: path.join(ws, 'artifacts', 'douyin-ops', 'script.md') },
      }, { workspaceDir: ws, cwd: ws, allowedWriteRoots: [ws] });
      assert.equal(writeCheck.decision, 'allow');
    } finally {
      workstreams.dispose();
      proactive.dispose();
      store.close();
    }
  });
});

test('Phase 3: Preview hash consistency, select/revise/reject retention, and HTTP review endpoint', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const settingsStore = new SettingsStore(ws);
    settingsStore.update({
      discovery: { ...DEFAULT_DISCOVERY_SETTINGS, defaultCreationWorkstream: 'douyin-ops' },
    });

    try {
      const batch = store.discovery.commitSourceBatch({
        sourceKey: 'gh_ai', source: 'github', accountScope: 'public', enabled: true, ok: true,
        checkedAt: '2026-12-15T04:00:00.000Z', nextRunAt: '2026-12-15T05:00:00.000Z',
        items: [{
          source: 'github', accountScope: 'public', rawItemId: 'vid-1',
          url: 'https://github.com/demo/vid-1', canonicalUrl: 'https://github.com/demo/vid-1',
          entityKey: 'github:demo/vid-1', title: 'Demo Video Topic', summary: 'Visual repo',
        }],
      });
      const discId = batch.affectedDiscoveryIds[0];
      store.discovery.upsertResearch({ discoveryId: discId, score: 80, creationEligible: true, facts: ['Verified demo'] });

      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors(),
        getWorkstreamAutonomy: () => 'draft',
        dispatchCreationTask: (input) => tasks.dispatchTask(input),
        hashArtifact: (rel) => store.artifacts.hashArtifact?.(rel) ?? null,
      });
      const routes = createDiscoveryRoutes({
        getSettings: () => svc.getSettings(),
        listDiscoveries: (q) => svc.listDiscoveries(q),
        getDiscovery: (x) => svc.getDiscovery(x),
        listCursors: () => svc.listCursors(),
        collectDueSources: (n, k) => svc.collectDueSources(n, k),
        handoffToCreation: (i) => svc.handoffToCreation(i),
        reviewCreationDelivery: (i) => svc.reviewCreationDelivery(i),
      });
      const call = async (method, urlPath, body) => {
        let code = 0, payload;
        await routes.handle({
          method, url: new URL(`http://127.0.0.1:3190${urlPath}`),
          readJson: async () => body ?? {}, sendJson: (s, d) => { code = s; payload = d; },
        });
        return { code, payload };
      };

      const created = await call('POST', `/api/discovery/${discId}/create`, {});
      assert.equal(created.code, 200);
      const del1 = created.payload.delivery;
      const task1Id = created.payload.taskId;

      // Simulate creation worker producing a local preview video + markdown script.
      const relVideo = store.artifacts.offloadArtifactBinary(task1Id, 'preview.mp4', Buffer.from('video-bytes-v1'));
      const receipt1 = {
        taskId: task1Id, scopeId: 'ws:douyin-ops', status: 'done',
        summary: '本地预览已完成', finishedAt: new Date().toISOString(),
      };
      const rawOut = `成片预览：[preview.mp4](/api/artifacts?path=${encodeURIComponent(relVideo)}&raw=1)`;
      assert.equal(svc.onTaskCompleted(receipt1, rawOut), true);

      const detail1 = svc.getDiscovery(discId);
      const dRow1 = detail1.deliveries[0];
      assert.equal(dRow1.decisionStatus, 'awaiting_review');
      assert.equal(dRow1.previewPath, relVideo);
      assert.ok(dRow1.previewSha256 && dRow1.previewSha256.length === 64);

      // Mismatched expectedSha256 MUST fail with HTTP 409.
      await assert.rejects(
        call('POST', `/api/discovery/deliveries/${del1.id}/review`, { action: 'select', expectedSha256: 'deadbeef' }),
        (e) => e.statusCode === 409,
      );

      // Request revision with reason -> preserves reason + spawns new rev2 task carrying that reason!
      const rev = await call('POST', `/api/discovery/deliveries/${del1.id}/review`, {
        action: 'revise', reason: '开头前3秒节奏太慢，直接上实机画面 <script>1</script>',
      });
      assert.equal(rev.code, 200);
      assert.equal(rev.payload.delivery.decisionStatus, 'revision_requested');
      assert.match(rev.payload.delivery.decisionReason, /节奏太慢/);
      assert.ok(rev.payload.revision?.taskId && rev.payload.revision.taskId !== task1Id);

      const task2 = store.tasks.getById(rev.payload.revision.taskId);
      assert.match(JSON.parse(task2.payloadJson).publicBrief.revisionReason, /节奏太慢/);

      // Complete rev2, select matching SHA -> succeeds; then verify UI card renders safely.
      const del2 = rev.payload.revision.delivery;
      const relVid2 = store.artifacts.offloadArtifactBinary(task2.id, 'preview-v2.mp4', Buffer.from('video-bytes-v2'));
      svc.onTaskCompleted(
        { taskId: task2.id, scopeId: 'ws:douyin-ops', status: 'done', summary: 'v2 ok', finishedAt: new Date().toISOString() },
        `预览 /api/artifacts?path=${encodeURIComponent(relVid2)}&raw=1`,
      );
      const sha2 = svc.getDiscovery(discId).deliveries.find((x) => x.id === del2.id).previewSha256;
      const sel = await call('POST', `/api/discovery/deliveries/${del2.id}/review`, {
        action: 'select', expectedSha256: sha2,
      });
      assert.equal(sel.code, 200);
      assert.equal(sel.payload.delivery.decisionStatus, 'selected');

      // Also test reject preserves decisionStatus='rejected' and reason.
      const third = svc.handoffToCreation({ discoveryId: discId, angleKey: 'alt-angle' });
      const rej = await call('POST', `/api/discovery/deliveries/${third.delivery.id}/review`, {
        action: 'reject', reason: '画风不合适',
      });
      assert.equal(rej.code, 200);
      assert.equal(rej.payload.delivery.decisionStatus, 'rejected');
      assert.equal(rej.payload.delivery.decisionReason, '画风不合适');

      // UI card escapes decisionReason and renders preview link + SHA.
      const card = discoveryCardHtml(svc.getDiscovery(discId), 0);
      assert.doesNotMatch(card, /<script>/);
      assert.match(card, /查看本地预览/);
      assert.match(card, /已选定版本/);
      assert.match(card, /画风不合适/);
    } finally {
      store.close();
    }
  });
});

test('Phase 3 hardening: Rollback failed handoff, collision-free revise, multi-source block precision, and force collect', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const settingsStore = new SettingsStore(ws);
    settingsStore.update({
      discovery: { ...DEFAULT_DISCOVERY_SETTINGS, defaultCreationWorkstream: 'douyin-ops' },
    });
    settingsStore.update({
      discovery: {
        ...DEFAULT_DISCOVERY_SETTINGS, enabled: true, defaultCreationWorkstream: 'douyin-ops',
        sources: [
          { key: 'gh_ai', source: 'github', enabled: true, query: 'ai', intervalSec: 3600 },
          { key: 'gh_rust', source: 'github', enabled: true, query: 'rust', intervalSec: 3600 },
        ],
      },
    });
    const fakeFetch = async (url) => {
      const q = new URL(String(url)).searchParams.get('q');
      const id = q === 'rust' ? 202 : 101;
      const name = q === 'rust' ? 'rust-org/fast-cli' : 'ai-org/smart-agent';
      return new Response(JSON.stringify({
        items: [{ id, full_name: name, html_url: `https://github.com/${name}`, owner: { login: 'o' }, description: q }],
      }), { status: 200 });
    };

    try {
      let shouldFail = true;
      const svc = new DiscoveryService({
        repo: store.discovery,
        getSettings: () => settingsStore.get().discovery,
        collectors: createDefaultDiscoveryCollectors({ fetchImpl: fakeFetch }),
        dispatchCreationTask: (input) => {
          if (shouldFail) throw new Error('Simulated dispatch outage');
          return tasks.dispatchTask(input);
        },
        hashArtifact: (rel) => store.artifacts.hashArtifact?.(rel) ?? null,
      });

      // Manual force collect bypasses cooldown even immediately after prior collect.
      const r1 = await svc.collectDueSources(1_797_310_000_000, { force: true });
      assert.equal(r1.length, 2);
      const rCooldown = await svc.collectDueSources(1_797_310_001_000);
      assert.equal(rCooldown.length, 0);
      const rForceAgain = await svc.collectDueSources(1_797_310_001_000, { force: true });
      assert.equal(rForceAgain.length, 2);

      // Two GitHub sources stay isolated on block_source (blocking gh_rust must NOT zero out gh_ai).
      const aiRec = svc.listDiscoveries().find((d) => d.entityKey === 'github:ai-org/smart-agent');
      const rustRec = svc.listDiscoveries().find((d) => d.entityKey === 'github:rust-org/fast-cli');
      assert.ok(aiRec && rustRec);
      svc.recordFeedback({ discoveryId: rustRec.id, scope: 'user', kind: 'block_source' });
      assert.equal(svc.getDiscovery(rustRec.id).discovery.score, -100);
      assert.ok(svc.getDiscovery(aiRec.id).discovery.score > 0);

      // Dispatch failure MUST roll back pending delivery so subsequent retry succeeds!
      assert.throws(() => svc.handoffToCreation({ discoveryId: aiRec.id }), /Simulated dispatch outage/);
      assert.equal(store.discovery.listDeliveries({ discoveryId: aiRec.id, destinationKind: 'workstream_creation' }).length, 0);
      shouldFail = false;
      const okHandoff = svc.handoffToCreation({ discoveryId: aiRec.id });
      assert.equal(okHandoff.deduplicated, false);
      assert.ok(okHandoff.taskId);

      // Replay safety: user decision 'selected' is NEVER overwritten by replayed task completion.
      const rel = store.artifacts.offloadArtifactBinary(okHandoff.taskId, 'demo.mp4', Buffer.from('v1'));
      svc.onTaskCompleted({ taskId: okHandoff.taskId, scopeId: 'ws:douyin-ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() }, `/api/artifacts?path=${encodeURIComponent(rel)}&raw=1`);
      const sha = svc.getDiscovery(aiRec.id).deliveries[0].previewSha256;
      svc.reviewCreationDelivery({ deliveryId: okHandoff.delivery.id, action: 'select', expectedSha256: sha });
      assert.equal(svc.onTaskCompleted({ taskId: okHandoff.taskId, scopeId: 'ws:douyin-ops', status: 'done', summary: 'replay', finishedAt: new Date().toISOString() }, ''), false);
      assert.equal(svc.getDiscovery(aiRec.id).deliveries[0].decisionStatus, 'selected');

      // Already selected delivery rejects subsequent revise with CONFLICT; awaiting delivery avoids rev2 collision.
      assert.throws(
        () => svc.reviewCreationDelivery({ deliveryId: okHandoff.delivery.id, action: 'revise', reason: '换个开场' }),
        (e) => e.code === 'CONFLICT',
      );
      const rev2Seed = svc.handoffToCreation({ discoveryId: aiRec.id, angleKey: 'default-rev2' });
      const rel2 = store.artifacts.offloadArtifactBinary(rev2Seed.taskId, 'demo-r2.mp4', Buffer.from('v2'));
      svc.onTaskCompleted({ taskId: rev2Seed.taskId, scopeId: 'ws:douyin-ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() }, `/api/artifacts?path=${encodeURIComponent(rel2)}&raw=1`);
      const revRes = svc.reviewCreationDelivery({ deliveryId: rev2Seed.delivery.id, action: 'revise', reason: '换个开场' });
      assert.equal(revRes.revision.delivery.angleKey, 'default-rev3');

      // TaskCompletionCoordinator must settle kind='ops' discovery deliveries BEFORE acking outbox.
      const bus = new EventBus();
      const coord = new TaskCompletionCoordinator({
        eventBus: bus,
        outbox: store.tasks,
        readArtifact: (relPath) => store.maintenance.readArtifact(relPath),
        deliverWorkerReceipt: () => {},
        onReceiptSettled: (receipt, raw) => { svc.onTaskCompleted(receipt, raw); },
        sendSystemFollowup: async () => ({ reply: '已生成预览版本' }),
        deliverFallback: () => {},
      });
      const opsHandoff = svc.handoffToCreation({ discoveryId: aiRec.id, angleKey: 'ops-flow' });
      const opsVideo = store.artifacts.offloadArtifactBinary(opsHandoff.taskId, 'ops-preview.mp4', Buffer.from('ops-mp4'));
      const opsArtifactText = `预览已就绪：/api/artifacts?path=${encodeURIComponent(opsVideo)}&raw=1`;
      const opsReceipt = {
        taskId: opsHandoff.taskId, scopeId: 'ws:douyin-ops', status: 'done',
        summary: opsArtifactText, artifactPath: store.artifacts.offloadArtifact(opsHandoff.taskId, 'receipt.md', opsArtifactText),
        finishedAt: new Date().toISOString(),
      };
      coord.start();
      const lifecycle = new TaskLifecycleService(store.tasks);
      const opsClaim = lifecycle.claim(store.tasks.getById(opsHandoff.taskId));
      lifecycle.complete(opsHandoff.taskId, opsClaim.attempt.id, opsReceipt, opsArtifactText);
      bus.emit('task.completed', { receipt: opsReceipt });
      await new Promise((r) => setTimeout(r, 30));
      const opsRow = store.discovery.getDelivery(opsHandoff.delivery.id);
      assert.equal(opsRow.status, 'accepted');
      assert.equal(opsRow.decisionStatus, 'awaiting_review');
      assert.equal(opsRow.previewPath, opsVideo);
      assert.match(opsRow.previewSha256, /^[a-f0-9]{64}$/);
      assert.equal(store.tasks.listPendingDeliveries().some((d) => d.taskId === opsHandoff.taskId), false);
      coord.dispose();

      // Startup reconcile settles orphaned pending deliveries, and transient failure retries cleanly without blocking.
      const retryHandoff = svc.handoffToCreation({ discoveryId: rustRec.id, angleKey: 'default' });
      assert.equal(retryHandoff.deduplicated, false);
      const retryClaim = lifecycle.claim(store.tasks.getById(retryHandoff.taskId));
      lifecycle.complete(retryHandoff.taskId, retryClaim.attempt.id, {
        taskId: retryHandoff.taskId, scopeId: 'ws:douyin-ops', status: 'failed',
        summary: 'Worker stalled (no progress for 181s)', finishedAt: new Date().toISOString(),
      });
      assert.equal(svc.reconcilePendingDeliveries((id) => store.tasks.getById(id), (p) => store.maintenance.readArtifact(p)), 1);
      const failedRow = store.discovery.getDelivery(retryHandoff.delivery.id);
      assert.equal(failedRow.status, 'failed');
      assert.match(failedRow.error, /Worker stalled/);
      const retried = svc.handoffToCreation({ discoveryId: rustRec.id, angleKey: 'default' });
      assert.equal(retried.deduplicated, false);
      assert.notEqual(retried.taskId, retryHandoff.taskId);
      assert.equal(retried.delivery.status, 'pending');

      // Explicit user rejection still prevents auto re-creation on default angle.
      const rejVideo = store.artifacts.offloadArtifactBinary(retried.taskId, 'rej.mp4', Buffer.from('rej'));
      svc.onTaskCompleted({ taskId: retried.taskId, scopeId: 'ws:douyin-ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() }, rejVideo);
      svc.reviewCreationDelivery({ deliveryId: retried.delivery.id, action: 'reject', reason: '不合适' });
      const blockedAfterReject = svc.handoffToCreation({ discoveryId: rustRec.id, angleKey: 'default' });
      assert.equal(blockedAfterReject.deduplicated, true);
    } finally {
      store.close();
    }
  });
});

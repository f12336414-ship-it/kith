import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_APPROVALS } from '../dist/contracts/permissions.js';
import { MonitorCoordinator } from '../dist/runtime/workstreams/monitor-coordinator.js';
import { EventRouter } from '../dist/runtime/workstreams/event-router.js';
import { bootP0Harness, sha256, withTempWs } from './helpers/p0-harness.mjs';

test('T08: Single MonitorCoordinator path rejects non-JSON and Zod-invalid output without advancing cursor', async () => {
  await withTempWs(async (ws) => {
    const rel = 'monitors/csdn.mjs';
    const full = path.join(ws, 'tools', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const body = 'console.log("{}");\n';
    fs.writeFileSync(full, body, 'utf8');
    const policy = structuredClone(DEFAULT_APPROVALS);
    policy.registeredMonitors = [{ path: rel, sha256: sha256(body), allowNetwork: false, runner: 'node', scopeId: 'ws:blog-ops' }];
    let mode = 'valid';
    const h = bootP0Harness(ws, {
      approvals: policy,
      onSandboxExec: async () => {
        if (mode === 'valid') return { exitCode: 0, stdout: JSON.stringify({ ok: true, changed: false, cursor: 'c_100', events: [] }), stderr: '', timedOut: false };
        if (mode === 'nonjson') return { exitCode: 0, stdout: 'not valid json <<>>', stderr: '', timedOut: false };
        if (mode === 'badschema') return { exitCode: 0, stdout: JSON.stringify({ ok: 'yes_string_invalid', events: [{ requiredOutcome: 'hack_outcome' }] }), stderr: '', timedOut: false };
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, changed: true, cursor: 'c_200', events: [{ rawEventId: 'ev_200', title: 'New', summary: 'Hi' }] }), stderr: '', timedOut: false };
      },
    });
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      const plan = env.store.monitors.upsertPlan({
        id: 'p_zod', slug: 'blog-ops', name: 'CSDN Poll', platform: 'csdn', kind: 'l2_script',
        target: rel, eventType: 'comment.new', intervalSec: 60, nextRunAt: new Date(1000).toISOString(),
      });
      await env.runtime.tickMonitors(2000);
      assert.equal(env.store.monitors.getPlan(plan.id).cursor, 'c_100');

      mode = 'nonjson';
      await env.runtime.tickMonitors(100_000);
      const afterBadJson = env.store.monitors.getPlan(plan.id);
      assert.equal(afterBadJson.cursor, 'c_100');
      assert.match(afterBadJson.lastError, /JSON/);

      mode = 'badschema';
      await env.runtime.tickMonitors(500_000);
      const afterBadSchema = env.store.monitors.getPlan(plan.id);
      assert.equal(afterBadSchema.cursor, 'c_100');
      assert.match(afterBadSchema.lastError, /契约/);
      assert.equal(env.store.events.listBySlug('blog-ops').length, 0);
    } finally {
      await h.close();
    }
  });
});

test('T09: planRevision optimistic commit skips stale poll result if plan modified or paused mid-flight', async () => {
  await withTempWs(async (ws) => {
    const rel = 'monitors/juejin.mjs';
    const full = path.join(ws, 'tools', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const body = 'console.log("{}");\n';
    fs.writeFileSync(full, body, 'utf8');
    const policy = structuredClone(DEFAULT_APPROVALS);
    policy.registeredMonitors = [{ path: rel, sha256: sha256(body), allowNetwork: false, runner: 'node', scopeId: 'ws:blog-ops' }];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const h = bootP0Harness(ws, {
      approvals: policy,
      onSandboxExec: async () => {
        entered.resolve();
        await release.promise;
        return {
          exitCode: 0, stderr: '', timedOut: false,
          stdout: JSON.stringify({ ok: true, cursor: 'stale_cursor', events: [{ rawEventId: 'stale_ev', title: 'Stale', summary: 'Should skip' }] }),
        };
      },
    });
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      const plan = env.store.monitors.upsertPlan({
        id: 'p_opt', slug: 'blog-ops', name: 'Juejin Poll', platform: 'juejin', kind: 'l2_script',
        target: rel, eventType: 'comment.new', intervalSec: 60, nextRunAt: new Date(1000).toISOString(),
      });
      const initialRev = plan.planRevision;

      const inflight = env.runtime.tickMonitors(2000);
      await entered.promise;

      // User pauses/edits the plan mid-flight -> planRevision increments and status='paused'.
      const paused = env.store.monitors.upsertPlan({
        id: plan.id, slug: 'blog-ops', name: 'Juejin Poll', platform: 'juejin', kind: 'l2_script',
        target: 'monitors/juejin.mjs', eventType: 'comment.new', intervalSec: 120, status: 'paused',
      });
      assert.ok(paused.planRevision > initialRev);

      release.resolve();
      await inflight;

      const finalPlan = env.store.monitors.getPlan(plan.id);
      assert.equal(finalPlan.status, 'paused');
      assert.notEqual(finalPlan.cursor, 'stale_cursor');
      assert.equal(env.store.events.listBySlug('blog-ops').length, 0);
    } finally {
      await h.close();
    }
  });
});

test('T10: SHA-256 registeredMonitors governance passes content via stdin and rejects tampered or unregistered scripts', async () => {
  await withTempWs(async (ws) => {
    const rel = 'monitors/blog-csdn-comments.mjs';
    const full = path.join(ws, 'tools', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const scriptBody = 'console.log(JSON.stringify({ ok: true, cursor: "c1", events: [] }));\n';
    fs.writeFileSync(full, scriptBody, 'utf8');
    const hash = sha256(scriptBody);

    const policy = structuredClone(DEFAULT_APPROVALS);
    policy.registeredMonitors = [{ path: rel, sha256: hash, allowNetwork: true, runner: 'node', scopeId: 'ws:blog-ops' }];
    const h = bootP0Harness(ws, { approvals: policy });
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      env.store.monitors.upsertPlan({
        id: 'p_reg', slug: 'blog-ops', name: 'Registered', platform: 'csdn', kind: 'l2_script',
        target: rel, eventType: 'comment.new', intervalSec: 60, allowNetwork: true, nextRunAt: new Date(1000).toISOString(),
      });

      // 1. Registered script executes without sandbox prompt and includes verified monitorScript stdin payload.
      await env.runtime.tickMonitors(2000);
      assert.equal(env.sandboxCalls.length, 1);
      assert.equal(env.sandboxCalls[0].monitorScript?.path, rel);
      assert.equal(env.sandboxCalls[0].monitorScript?.sha256, hash);
      assert.equal(env.sandboxCalls[0].monitorScript?.content, scriptBody);
      assert.equal(env.store.approvals.listPending().length, 0);

      // 2. Tamper script bytes on disk -> SHA-256 no longer matches registeredMonitors -> requires sandbox approval / blocked.
      fs.writeFileSync(full, 'console.log(JSON.stringify({ ok: true, pwned: true }));\n', 'utf8');
      const tamperReq = env.runtime.tickMonitors(100_000);
      // Wait for pending sandbox approval created by TaskApprovalGate instead of auto-allowing via publicRead!
      let pending;
      for (let i = 0; i < 40; i++) {
        pending = env.gate.listPending()[0];
        if (pending) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(pending, 'tampered monitor script must trigger mandatory sandbox ask instead of publicRead');
      assert.equal(pending.explanation.rule, 'sandbox');
      await env.taskLane.resolveApproval(pending.id, 'denied', 'tampered hash');
      await tamperReq;
      assert.equal(env.sandboxCalls.length, 1);
    } finally {
      await h.close();
    }
  });
});

test('T11: MonitorCoordinator suppresses own confirmed-reply count echoes while preserving real concurrent reader comments', async () => {
  await withTempWs(async (ws) => {
    const rel = 'monitors/cnblogs.mjs';
    const full = path.join(ws, 'tools', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const scriptBody = 'console.log("{}");\n';
    fs.writeFileSync(full, scriptBody, 'utf8');
    const policy = structuredClone(DEFAULT_APPROVALS);
    policy.registeredMonitors = [{ path: rel, sha256: sha256(scriptBody), allowNetwork: true, runner: 'node', scopeId: 'ws:blog-ops' }];
    let pollRound = 0;
    const h = bootP0Harness(ws, {
      approvals: policy,
      onSandboxExec: async () => {
        pollRound += 1;
        if (pollRound === 1) {
          return {
            exitCode: 0, stderr: '', timedOut: false,
            stdout: JSON.stringify({
              ok: true, changed: true, cursor: JSON.stringify({ initialized: true, counts: { 23946497: 17 } }),
              events: [{
                eventType: 'comment.new', platform: 'cnblogs',
                rawEventId: 'cnblogs:23946497:count:17', businessKey: 'cnblogs:post:23946497:count:17',
                title: 'Ep01 +1 echo', summary: 'count 16->17',
                payload: { postId: 23946497, previousCount: 16, feedbackCount: 17 },
              }],
            }),
          };
        }
        return {
          exitCode: 0, stderr: '', timedOut: false,
          stdout: JSON.stringify({
            ok: true, changed: true, cursor: JSON.stringify({ initialized: true, counts: { 23946497: 19 } }),
            events: [{
              eventType: 'comment.new', platform: 'cnblogs',
              rawEventId: 'cnblogs:23946497:count:19', businessKey: 'cnblogs:post:23946497:count:19',
              title: 'Ep01 +2 real comment', summary: 'count 17->19',
              payload: { postId: 23946497, previousCount: 17, feedbackCount: 19 },
            }],
          }),
        };
      },
    });
    try {
      const env = h.env;
      env.workstreams.createWorkstream({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full' });
      const plan = env.store.monitors.upsertPlan({
        id: 'p_echo', slug: 'blog-ops', name: 'Cnblogs Poll', platform: 'cnblogs', kind: 'l2_script',
        target: rel, eventType: 'comment.new', intervalSec: 60, allowNetwork: true, nextRunAt: new Date(1000).toISOString(),
      });
      const act = env.actionGuard.reserve({
        platform: 'cnblogs', account: 'smilexmr', actionType: 'reply', targetKey: 'comment:5432937', content: 'own reply',
        taskId: 't_rep', scopeId: 'ws:blog-ops',
      });
      env.actionGuard.finish({
        actionId: act.actionId, status: 'confirmed', externalId: '5432946',
        externalUrl: 'https://www.cnblogs.com/smilexmr/p/23946497#5432946', note: 'posted',
      }, { taskId: 't_rep', scopeId: 'ws:blog-ops' });

      // Round 1: +1 increment matches our 1 confirmed reply -> suppressed while cursor advances to 17
      await env.runtime.tickMonitors();
      assert.equal(env.store.events.listBySlug('blog-ops').length, 0);
      assert.match(env.store.monitors.getPlan(plan.id).cursor, /"23946497":17/);

      // Round 2: +2 increment exceeds 1 recent reply -> emits real reader event cleanly
      await env.runtime.tickMonitors(Date.now() + 120_000);
      const emitted = env.store.events.listBySlug('blog-ops');
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0].businessKey, 'cnblogs:post:23946497:count:19');
    } finally {
      await h.close();
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveMcpGatewayRoot } from '../dist/adapters/memory/gateway-root-resolver.js';
import { WorkstreamGatewaySync } from '../dist/adapters/memory/workstream-gateway-sync.js';

function makeTempGateway() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-ws-gw-'));
  const scriptDir = path.join(dir, 'scripts');
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.writeFileSync(path.join(scriptDir, 'sync-workstreams.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  return dir;
}

test('WorkstreamGatewaySync runs registerWork -> script -> secrets.reload -> restricted-read verification', async (t) => {
  const gwDir = makeTempGateway();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-root-'));
  t.after(() => {
    fs.rmSync(gwDir, { recursive: true, force: true });
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const order = [];
  const client = {
    registerWork: async (input, auth) => {
      order.push(['registerWork', input.workId, input.alias, auth.role]);
      return { ok: true, workId: input.workId, alias: input.alias };
    },
    probeMcp: async (auth) => {
      order.push(['probeMcp', auth.role, auth.workSlug]);
      return {
        ok: true,
        viaGateway: true,
        tools: ['memory_recall', 'memory_source', 'memory_timeline'],
        toolCount: 3,
        roleKey: `work:${auth.workSlug}`,
        checkedAt: new Date().toISOString(),
      };
    },
    recall: async (input, auth) => {
      order.push(['recall', input.query, input.workHint, auth.role, auth.workSlug]);
      return {
        items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
        committedSeq: 1, indexedThrough: 1, extractedThrough: 1, indexLagSeq: 0,
        tailScanned: false, engineStatus: 'ok', degraded: false,
      };
    },
  };

  const sync = new WorkstreamGatewaySync({
    rootDir,
    workspaceDir: path.join(rootDir, 'workspace'),
    gatewayRoot: gwDir,
    client,
    secrets: {
      get: () => undefined,
      reload: () => order.push(['reload']),
    },
    execFileImpl: async (file, args) => {
      order.push(['exec', file, path.basename(args[0]), args.includes('--reload')]);
      return { stdout: 'ok', stderr: '' };
    },
  });

  const res = await sync.syncWorkstream({ slug: 'csdn-ops', workId: 'work_csdn', title: 'CSDN', status: 'active' });
  assert.equal(res.ok, true);
  assert.equal(res.synced, true);
  assert.equal(res.verifiedRead, true);
  assert.deepEqual(res.tools, ['memory_recall', 'memory_source', 'memory_timeline']);
  assert.deepEqual(order, [
    ['registerWork', 'work_csdn', 'csdn-ops', 'sync'],
    ['exec', 'bash', 'sync-workstreams.sh', true],
    ['reload'],
    ['probeMcp', 'work', 'csdn-ops'],
    ['recall', 'workstream-init-probe', 'work_csdn', 'work', 'csdn-ops'],
  ]);
});

test('WorkstreamGatewaySync fails verification if memory_reflect leaks to work role', async (t) => {
  const gwDir = makeTempGateway();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-root-leak-'));
  t.after(() => {
    fs.rmSync(gwDir, { recursive: true, force: true });
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  let recalled = false;
  const sync = new WorkstreamGatewaySync({
    rootDir,
    workspaceDir: path.join(rootDir, 'workspace'),
    gatewayRoot: gwDir,
    client: {
      registerWork: async (i) => ({ ok: true, workId: i.workId, alias: i.alias }),
      probeMcp: async (auth) => ({
        ok: true,
        viaGateway: true,
        tools: ['memory_recall', 'memory_reflect', 'memory_source', 'memory_timeline'],
        toolCount: 4,
        roleKey: `work:${auth.workSlug}`,
        checkedAt: new Date().toISOString(),
      }),
      recall: async () => { recalled = true; return {}; },
    },
    secrets: { get: () => undefined, reload: () => {} },
    execFileImpl: async () => ({ stdout: '', stderr: '' }),
  });

  const res = await sync.syncWorkstream({ slug: 'leaked', workId: 'work_leak', status: 'active' });
  assert.equal(res.ok, false);
  assert.equal(res.synced, true);
  assert.equal(res.verifiedRead, false);
  assert.match(res.detail, /RBAC tool set mismatch/);
  assert.equal(recalled, false);
});

test('WorkstreamGatewaySync fails closed as pending_sync when gateway script is absent (default gateway mode)', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-root-noscr-'));
  const wsDir = path.join(rootDir, 'workspace');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const sync = new WorkstreamGatewaySync({
    rootDir,
    workspaceDir: wsDir,
    gatewayRoot: path.join(rootDir, 'missing-gateway'),
    client: { registerWork: async (i) => ({ ok: true, workId: i.workId, alias: i.alias }) },
    secrets: { get: () => undefined },
  });

  const res = await sync.syncWorkstream({ slug: 'alpha', workId: 'work_alpha', status: 'active' });
  assert.equal(res.ok, false);
  assert.equal(res.state, 'pending_sync');
  assert.equal(res.synced, false);
  assert.equal(res.verifiedRead, false);
  assert.match(res.detail, /pending sync/i);

  const readinessFile = path.join(wsDir, 'workstream-gateway-readiness.json');
  assert.ok(fs.existsSync(readinessFile));
  const persisted = JSON.parse(fs.readFileSync(readinessFile, 'utf8'));
  assert.equal(persisted.alpha.state, 'pending_sync');
  assert.equal(persisted.alpha.attempts, 1);

  const batch = await sync.syncAll([{ slug: 'alpha', workId: 'work_alpha', status: 'active' }]);
  assert.equal(batch.ok, false);
  assert.equal(batch.synced, false);
  assert.equal(batch.results[0].state, 'pending_sync');
});

test('WorkstreamGatewaySync records skipped_direct when gatewayEnabled is explicitly false', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-root-direct-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const sync = new WorkstreamGatewaySync({
    rootDir,
    workspaceDir: path.join(rootDir, 'workspace'),
    gatewayRoot: path.join(rootDir, 'missing-gateway'),
    gatewayEnabled: false,
    client: { registerWork: async (i) => ({ ok: true, workId: i.workId, alias: i.alias }) },
    secrets: { get: () => undefined },
  });

  const res = await sync.syncWorkstream({ slug: 'direct', workId: 'work_direct', status: 'active' });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'skipped_direct');
  assert.equal(res.synced, false);
  assert.equal(res.verifiedRead, false);
});

test('WorkstreamGatewaySync.retryPending transitions pending_sync workstream to ready once script appears', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-root-retry-'));
  const gwDir = path.join(rootDir, 'delayed-gw');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const sync = new WorkstreamGatewaySync({
    rootDir,
    workspaceDir: path.join(rootDir, 'workspace'),
    gatewayRoot: gwDir,
    client: {
      registerWork: async (i) => ({ ok: true, workId: i.workId, alias: i.alias }),
      probeMcp: async (auth) => ({
        ok: true, viaGateway: true,
        tools: ['memory_recall', 'memory_source', 'memory_timeline'],
        toolCount: 3, roleKey: `work:${auth.workSlug}`, checkedAt: new Date().toISOString(),
      }),
      recall: async () => ({
        items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
        committedSeq: 1, indexedThrough: 1, extractedThrough: 1, indexLagSeq: 0,
        tailScanned: false, engineStatus: 'ok', degraded: false,
      }),
    },
    secrets: { get: () => undefined, reload: () => {} },
    execFileImpl: async () => ({ stdout: 'ok', stderr: '' }),
  });

  const target = { slug: 'beta', workId: 'work_beta', status: 'active' };
  const first = await sync.syncWorkstream(target);
  assert.equal(first.state, 'pending_sync');

  fs.mkdirSync(path.join(gwDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(gwDir, 'scripts', 'sync-workstreams.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

  const retried = await sync.retryPending([target]);
  assert.equal(retried.ok, true);
  assert.equal(retried.results[0].state, 'ready');
  assert.equal(sync.listReadiness().find((r) => r.slug === 'beta')?.state, 'ready');
});

test('resolveMcpGatewayRoot obeys explicit > env > sibling > home_project without falling back past explicit/env', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-gw-res-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rootDir = path.join(base, 'repo');
  const homeDir = path.join(base, 'home');
  const siblingGw = path.join(base, 'mcp-gateway');
  const homeGw = path.join(homeDir, 'project', 'mcp-gateway');
  fs.mkdirSync(path.join(homeGw, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(homeGw, 'scripts', 'sync-workstreams.sh'), '#!/bin/sh\n');

  const explicit = resolveMcpGatewayRoot({ explicitRoot: path.join(base, 'no-such'), envRoot: homeGw, rootDir, homeDir });
  assert.equal(explicit.source, 'explicit');
  assert.equal(explicit.exists, false);

  const fromEnv = resolveMcpGatewayRoot({ envRoot: path.join(base, 'no-env'), rootDir, homeDir });
  assert.equal(fromEnv.source, 'env');
  assert.equal(fromEnv.exists, false);

  const fromHome = resolveMcpGatewayRoot({ envRoot: '', rootDir, homeDir });
  assert.equal(fromHome.source, 'home_project');
  assert.equal(fromHome.exists, true);
  assert.equal(fromHome.root, path.resolve(homeGw));

  fs.mkdirSync(path.join(siblingGw, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(siblingGw, 'scripts', 'sync-workstreams.sh'), '#!/bin/sh\n');
  const fromSibling = resolveMcpGatewayRoot({ envRoot: '', rootDir, homeDir });
  assert.equal(fromSibling.source, 'sibling');
  assert.equal(fromSibling.root, path.resolve(siblingGw));
});

test('WorkstreamGatewaySync re-evaluates skipped_direct when switching from direct mode to gateway mode', async (t) => {
  const gwDir = makeTempGateway();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-mode-switch-'));
  const workspaceDir = path.join(rootDir, 'workspace');
  t.after(() => {
    fs.rmSync(gwDir, { recursive: true, force: true });
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  let execCalls = 0;
  let verifyCalls = 0;
  const makeClient = () => ({
    registerWork: async (i) => ({ ok: true, workId: i.workId, alias: i.alias }),
    probeMcp: async (auth) => {
      verifyCalls += 1;
      return {
        ok: true, viaGateway: true,
        tools: ['memory_recall', 'memory_source', 'memory_timeline'],
        toolCount: 3, roleKey: `work:${auth.workSlug}`, checkedAt: new Date().toISOString(),
      };
    },
    recall: async () => ({
      items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
      committedSeq: 1, indexedThrough: 1, extractedThrough: 1, indexLagSeq: 0,
      tailScanned: false, engineStatus: 'ok', degraded: false,
    }),
  });
  const target = { slug: 'csdn-ops', workId: 'work_csdn', title: 'CSDN', status: 'active' };

  // Instance 1: direct HTTP mode writes skipped_direct
  const directSync = new WorkstreamGatewaySync({
    rootDir, workspaceDir, gatewayRoot: gwDir, gatewayEnabled: false,
    client: makeClient(), secrets: { get: () => undefined, reload: () => {} },
    execFileImpl: async () => { execCalls += 1; return { stdout: 'ok', stderr: '' }; },
  });
  const directRes = await directSync.syncAll([target]);
  assert.equal(directRes.ok, true);
  assert.equal(directRes.results[0].state, 'skipped_direct');
  assert.deepEqual(directSync.getUnreadyActiveWorkstreams(['csdn-ops']), []);
  assert.equal(execCalls, 0);
  assert.equal(verifyCalls, 0);

  // Instance 2: gateway mode enabled on the SAME workspace must flag skipped_direct & missing, then sync + verify!
  const gwSync = new WorkstreamGatewaySync({
    rootDir, workspaceDir, gatewayRoot: gwDir, gatewayEnabled: true,
    client: makeClient(), secrets: { get: () => undefined, reload: () => {} },
    execFileImpl: async () => { execCalls += 1; return { stdout: 'ok', stderr: '' }; },
  });
  assert.deepEqual(gwSync.getUnreadyActiveWorkstreams(['csdn-ops', 'x-ops']), [
    { slug: 'csdn-ops', state: 'skipped_direct' },
    { slug: 'x-ops', state: 'missing' },
  ]);

  const retried = await gwSync.retryPending([target]);
  assert.equal(retried.ok, true);
  assert.equal(execCalls, 1);
  assert.equal(verifyCalls, 1);
  assert.equal(retried.results[0].state, 'ready');
  assert.equal(retried.results[0].verifiedRead, true);
  assert.deepEqual(gwSync.getUnreadyActiveWorkstreams(['csdn-ops']), []);
});

test('WorkstreamGatewaySync invalidates readiness across gateway A -> B, A -> direct -> B, workId change, and probes unchanged ready', async (t) => {
  const gwA = makeTempGateway();
  const gwB = makeTempGateway();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-gw-target-'));
  const workspaceDir = path.join(rootDir, 'workspace');
  t.after(() => {
    fs.rmSync(gwA, { recursive: true, force: true });
    fs.rmSync(gwB, { recursive: true, force: true });
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  let execCalls = 0;
  let probeCalls = 0;
  let probeOk = true;
  const makeClient = () => ({
    registerWork: async (i) => ({ ok: true, workId: i.workId, alias: i.alias }),
    probeMcp: async (auth) => {
      probeCalls += 1;
      return probeOk
        ? {
            ok: true, viaGateway: true,
            tools: ['memory_recall', 'memory_source', 'memory_timeline'],
            toolCount: 3, roleKey: `work:${auth.workSlug}`, checkedAt: new Date().toISOString(),
          }
        : {
            ok: false, viaGateway: true, tools: [], toolCount: 0,
            roleKey: `work:${auth.workSlug}`, error: '403 route missing on gateway B',
            checkedAt: new Date().toISOString(),
          };
    },
    recall: async () => ({
      items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
      committedSeq: 1, indexedThrough: 1, extractedThrough: 1, indexLagSeq: 0,
      tailScanned: false, engineStatus: 'ok', degraded: false,
    }),
  });
  const makeSync = (opts) => new WorkstreamGatewaySync({
    rootDir, workspaceDir, client: makeClient(),
    secrets: { get: () => undefined, reload: () => {} },
    execFileImpl: async () => { execCalls += 1; return { stdout: 'ok', stderr: '' }; },
    ...opts,
  });

  const targetV1 = { slug: 'csdn-ops', workId: 'work_v1', title: 'CSDN', status: 'active' };
  const targetV2 = { slug: 'csdn-ops', workId: 'work_v2', title: 'CSDN', status: 'active' };

  // 1. Sync & verify on Gateway A
  const syncA = makeSync({ gatewayRoot: gwA, gatewayUrl: 'http://127.0.0.1:3000', memoryBaseUrl: 'http://127.0.0.1:3195', gatewayEnabled: true });
  assert.equal((await syncA.syncAll([targetV1])).ok, true);
  assert.equal(execCalls, 1);
  assert.equal(probeCalls, 1);
  assert.deepEqual(syncA.getUnreadyActiveWorkstreams([targetV1]), []);

  // 2. Unchanged restart on Gateway A performs lightweight read probe ONLY (0 sync-workstreams.sh calls)
  const syncARestart = makeSync({ gatewayRoot: gwA, gatewayUrl: 'http://127.0.0.1:3000/', memoryBaseUrl: 'http://127.0.0.1:3195/', gatewayEnabled: true });
  assert.deepEqual(syncARestart.getUnreadyActiveWorkstreams([targetV1]), []);
  assert.equal((await syncARestart.retryPending([targetV1])).ok, true);
  assert.equal(execCalls, 1);
  assert.equal(probeCalls, 2);

  // 3. Same slug with changed workId flags work_id_changed and re-syncs + verifies
  assert.deepEqual(syncARestart.getUnreadyActiveWorkstreams([targetV2]), [{ slug: 'csdn-ops', state: 'work_id_changed' }]);
  assert.equal((await syncARestart.retryPending([targetV2])).ok, true);
  assert.equal(execCalls, 2);
  assert.equal(probeCalls, 3);
  assert.deepEqual(syncARestart.getUnreadyActiveWorkstreams([targetV2]), []);

  // 4. Switch to Gateway B with failing probe -> flagged gateway_changed, retries, stays unready (failed)
  probeOk = false;
  const syncB = makeSync({ gatewayRoot: gwB, gatewayUrl: 'http://127.0.0.1:4000', memoryBaseUrl: 'http://127.0.0.1:3195', gatewayEnabled: true });
  assert.deepEqual(syncB.getUnreadyActiveWorkstreams([targetV2]), [{ slug: 'csdn-ops', state: 'gateway_changed' }]);
  const resB = await syncB.retryPending([targetV2]);
  assert.equal(resB.ok, false);
  assert.equal(execCalls, 3);
  assert.equal(probeCalls, 4);
  assert.deepEqual(syncB.getUnreadyActiveWorkstreams([targetV2]), [{ slug: 'csdn-ops', state: 'failed' }]);

  // 5. Gateway A ready -> direct -> Gateway B invalidates stale ready during direct and re-syncs on B
  probeOk = true;
  assert.equal((await syncA.syncAll([targetV2])).ok, true);
  const syncDirect = makeSync({ gatewayRoot: gwA, memoryBaseUrl: 'http://127.0.0.1:3195', gatewayEnabled: false });
  assert.deepEqual(syncDirect.getUnreadyActiveWorkstreams([targetV2]), [{ slug: 'csdn-ops', state: 'mode_changed' }]);
  assert.equal((await syncDirect.retryPending([targetV2])).ok, true);
  assert.equal(syncDirect.listReadiness()[0].state, 'skipped_direct');
  assert.deepEqual(syncB.getUnreadyActiveWorkstreams([targetV2]), [{ slug: 'csdn-ops', state: 'skipped_direct' }]);
  const resB2 = await syncB.retryPending([targetV2]);
  assert.equal(resB2.ok, true);
  assert.deepEqual(syncB.getUnreadyActiveWorkstreams([targetV2]), []);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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

test('WorkstreamGatewaySync skips gracefully when gateway script is absent', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-root-noscr-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const sync = new WorkstreamGatewaySync({
    rootDir,
    workspaceDir: path.join(rootDir, 'workspace'),
    gatewayRoot: path.join(rootDir, 'missing-gateway'),
    client: { registerWork: async (i) => ({ ok: true, workId: i.workId, alias: i.alias }) },
    secrets: { get: () => undefined },
  });

  const res = await sync.syncWorkstream({ slug: 'alpha', workId: 'work_alpha', status: 'active' });
  assert.equal(res.ok, true);
  assert.equal(res.synced, false);
  assert.equal(res.verifiedRead, false);
  assert.match(res.detail, /skipped/i);
});

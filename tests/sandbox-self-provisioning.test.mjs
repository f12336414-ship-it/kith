import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { provisionSandboxRuntime } from '../dist/adapters/sandbox/sandbox-provisioner.js';
import { WslDockerSandbox } from '../dist/adapters/sandbox/wsl-docker-sandbox.js';
import {
  parseSandboxRuntimeProfile,
  SANDBOX_RUNTIME_PROFILES,
  suggestSandboxProfileForMissingCommand,
} from '../dist/contracts/sandbox-settings.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { formatApprovalTitle } from '../dist/runtime/permissions/approval-title.js';
import { TASK_TOOL_GUIDANCE } from '../dist/runtime/tasks/task-shell.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-sbx-prov-test-'));
  return Promise.resolve(fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('curated runtime allowlist rejects arbitrary images and enforces permissions', () => {
  for (const p of SANDBOX_RUNTIME_PROFILES) {
    assert.equal(parseSandboxRuntimeProfile(p), p);
  }
  for (const bad of ['evil/img:latest', 'debian:13; rm -rf /', '', null, 123]) {
    assert.throws(() => parseSandboxRuntimeProfile(bad));
  }

  // L0 chat physically excludes kith_sandbox_provision
  assert.equal(isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_sandbox_provision', title: 'prov', options: [] }), false);

  // Normal task: install / ask; invalid profile or runtime: protected / deny
  assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_sandbox_provision', title: 'prov', rawInput: { profile: 'node24' }, options: [] }, { scopeId: 'ws:ops' }).rule, 'install');
  assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_sandbox_provision', title: 'prov', rawInput: { profile: 'node24' }, options: [] }, { scopeId: 'ws:ops' }).decision, 'ask');
  assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_sandbox_provision', title: 'prov', rawInput: { profile: 'evil/img:latest' }, options: [] }, { scopeId: 'ws:ops' }).rule, 'protected');
  assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_sandbox_exec', title: 'exec', rawInput: { workDir: 'sandbox/x', command: 'echo ok', runtime: 'evil/img:latest' }, options: [] }, { scopeId: 'ws:ops' }).rule, 'protected');
  assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_sandbox_provision', title: 'prov', rawInput: { profile: 'node24' }, options: [] }, { scopeId: 'ws:discovery' }).decision, 'deny');
  assert.equal(decideTaskPermission({ sessionId: 's', toolName: 'kith_sandbox_provision', title: 'prov', rawInput: { profile: 'node24' }, options: [] }, { scopeId: 'ws:ops', ephemeralWorker: true }).decision, 'deny');

  // Approval title includes runtime and profile cleanly
  assert.match(formatApprovalTitle('沙箱执行', { sessionId: 's', toolName: 'kith_sandbox_exec', title: 'exec', rawInput: { workDir: 'sandbox/a', command: 'node -v', runtime: 'node24' }, options: [] }), /runtime=node24/);
  assert.match(formatApprovalTitle('安装运行时', { sessionId: 's', toolName: 'kith_sandbox_provision', title: 'prov', rawInput: { profile: 'full', setAsDefault: false }, options: [] }), /profile=full \| default=no/);
});

test('sandboxExec handler strips untrusted image field and forwards validated runtime', async () => {
  await withTempDir(async (ws) => {
    const received = [];
    const handlers = createInternalToolHandlers({
      workspaceDir: ws,
      workstreams: { createWorkstream: () => { throw new Error('unused'); }, updateWorkstream: () => { throw new Error('unused'); } },
      memory: { readCore: () => '', listLessons: () => [], search: async () => [], save: async () => ({ ok: true, detail: '' }) },
      tasks: { dispatchTask: () => { throw new Error('unused'); }, inspectTask: () => ({ id: 't1', scopeId: 'ws:ops' }) },
      cancelTask: async () => ({ ok: true }),
      sandbox: {
        name: 'mock',
        exec: async (req) => { received.push(req); return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }; },
        provision: async (profile, opts) => ({ ok: true, profile, image: `local/kith-sandbox:${profile}`, alreadyPresent: true, verifiedVersions: { node: 'v24.9.0' }, activatedAsDefault: Boolean(opts?.setAsDefault), detail: 'ok' }),
      },
      skillLoader: { listSkills: () => [], readSkill: async () => null },
      evolution: { applyL1Skill: async () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
      proactive: { scheduleWakeup: () => {} },
      loginPrompts: { request: async () => { throw new Error('unused'); } },
      authorizeToolCall: async () => ({ approved: true }),
      getTaskSignal: () => new AbortController().signal,
    });

    await handlers.sandboxExec({ workDir: 'sandbox/ops', command: 'node -v', runtime: 'node24', image: 'evil/injected:latest' }, { taskId: 't1', lane: 'task' });
    assert.equal(received[0].runtime, 'node24');
    assert.equal('image' in received[0], false);

    const prov = await handlers.sandboxProvision({ profile: 'node24', setAsDefault: true }, { taskId: 't1', lane: 'task' });
    assert.equal(prov.ok, true);
    assert.equal(prov.image, 'local/kith-sandbox:node24');
  });
});

test('suggestSandboxProfileForMissingCommand maps exit 127 missing binaries accurately', () => {
  assert.deepEqual(suggestSandboxProfileForMissingCommand('sh: 1: node: not found', 127), { missingCommand: 'node', recommendedProfile: 'node24' });
  assert.deepEqual(suggestSandboxProfileForMissingCommand('sh: 1: python3: not found', 127), { missingCommand: 'python3', recommendedProfile: 'python3' });
  assert.deepEqual(suggestSandboxProfileForMissingCommand('sh: 1: git: not found', 127), { missingCommand: 'git', recommendedProfile: 'full' });
  assert.equal(suggestSandboxProfileForMissingCommand('all good', 0), null);
  assert.match(TASK_TOOL_GUIDANCE, /kith_sandbox_provision/);
});

test('provisionSandboxRuntime: fast path, SHA-256 mismatch abort, and full verified build', async () => {
  const calls = [];
  let activated = null;
  const fastRes = await provisionSandboxRuntime('node24', { distro: 'Ubuntu' }, {
    runDocker: async (_d, args) => {
      calls.push(args);
      if (args[0] === 'image' && args[1] === 'inspect') return { exitCode: 0, stdout: '[]', stderr: '' };
      if (args[0] === 'run') return { exitCode: 0, stdout: 'node=v24.9.0\nnpm=11.0.0\npython3=Python 3.13.5\n', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    },
    onImageActivated: (img) => { activated = img; },
  });
  assert.equal(fastRes.alreadyPresent, true);
  assert.equal(fastRes.verifiedVersions.node, 'v24.9.0');
  assert.equal(activated, 'local/kith-sandbox:node24');
  assert.ok(calls.some((a) => a.includes('--read-only') && a.includes('--network=none') && a.includes('HOME=/tmp')));

  // SHA-256 mismatch MUST abort before docker build
  let built = false;
  await assert.rejects(() => provisionSandboxRuntime('node24', { distro: 'Ubuntu' }, {
    runDocker: async (_d, args) => {
      if (args[0] === 'image' && args[1] === 'inspect' && args[2] === 'local/debian:13') return { exitCode: 0, stdout: '[]', stderr: '' };
      if (args[0] === 'image' && args[1] === 'inspect') return { exitCode: 1, stdout: '', stderr: 'no' };
      if (args[0] === 'info') return { exitCode: 0, stdout: 'aarch64\n', stderr: '' };
      if (args[0] === 'build') { built = true; return { exitCode: 0, stdout: '', stderr: '' }; }
      return { exitCode: 1, stdout: '', stderr: '' };
    },
    fetchText: async () => `${'a'.repeat(64)}  node-v24.9.0-linux-arm64.tar.xz\n`,
    downloadToFile: async (_u, dest) => { fs.writeFileSync(dest, Buffer.from('corrupt-bytes')); },
  }), /SHA-256 mismatch/);
  assert.equal(built, false);

  // Full verified build path
  const payload = Buffer.from('valid-tarball-content');
  const sha = createHash('sha256').update(payload).digest('hex');
  let builtTag = '';
  let smokeRan = false;
  const fullRes = await provisionSandboxRuntime('node24', { distro: 'Ubuntu' }, {
    runDocker: async (_d, args) => {
      if (args[0] === 'image' && args[1] === 'inspect' && args[2] === 'local/debian:13') return { exitCode: 0, stdout: '[]', stderr: '' };
      if (args[0] === 'image' && args[1] === 'inspect') return { exitCode: 1, stdout: '', stderr: 'no' };
      if (args[0] === 'info') return { exitCode: 0, stdout: 'aarch64\n', stderr: '' };
      if (args[0] === 'build') { builtTag = args[2]; return { exitCode: 0, stdout: 'built', stderr: '' }; }
      if (args[0] === 'run') { smokeRan = true; return { exitCode: 0, stdout: 'node=v24.9.0\nnpm=11.0.0\npython3=Python 3.13.5\n', stderr: '' }; }
      return { exitCode: 1, stdout: '', stderr: '' };
    },
    fetchText: async () => `${sha}  node-v24.9.0-linux-arm64.tar.xz\n`,
    downloadToFile: async (_u, dest) => { fs.writeFileSync(dest, payload); },
    onImageActivated: (img) => { activated = img; },
  });
  assert.equal(fullRes.alreadyPresent, false);
  assert.equal(builtTag, 'local/kith-sandbox:node24');
  assert.equal(smokeRan, true);
  assert.equal(activated, 'local/kith-sandbox:node24');
});

test('live WslDockerSandbox provides writable /tmp cache envs and missingRuntimeHint on base image', async () => {
  await withTempDir(async (ws) => {
    const sbxDir = path.join(ws, 'sandbox', 'ops');
    fs.mkdirSync(sbxDir, { recursive: true });
    const sbx = new WslDockerSandbox({ enabled: true, image: 'local/kith-sandbox:node24' });

    const envRes = await sbx.exec({
      workDir: sbxDir,
      workspaceRoot: ws,
      command: 'node -e "console.log(JSON.stringify({HOME:process.env.HOME,NPM:process.env.NPM_CONFIG_CACHE,PIP:process.env.PIP_CACHE_DIR}))" && npm -v',
      allowNetwork: false,
      timeoutMs: 15_000,
    });
    assert.equal(envRes.exitCode, 0, envRes.stderr);
    const parsed = JSON.parse(envRes.stdout.trim().split('\n')[0]);
    assert.equal(parsed.HOME, '/tmp');
    assert.equal(parsed.NPM, '/tmp/.npm');
    assert.equal(parsed.PIP, '/tmp/.pip');

    const missRes = await sbx.exec({
      workDir: sbxDir,
      workspaceRoot: ws,
      runtime: 'base',
      command: 'node -v',
      allowNetwork: false,
      timeoutMs: 15_000,
    });
    assert.equal(missRes.exitCode, 127);
    assert.match(missRes.missingRuntimeHint ?? '', /kith_sandbox_provision\(profile="node24"\)/);
  });
});

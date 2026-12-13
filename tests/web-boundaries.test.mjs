import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPairForm } from '../web/pair.js';
import { localWakeValue, wakeChange } from '../web/work-time.js';
import { BrowserProfiles } from '../dist/adapters/browser/browser-profiles.js';
import { taskResources, connectBrowser } from '../dist/runtime/task-resources.js';
import { ExternalMcpManager } from '../dist/adapters/capabilities/mcp-manager.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permission-policy.js';
import { LoginPromptManager } from '../dist/runtime/login-prompt-manager.js';

test('Browser form sends a single request, explains rejected codes and navigates only after pairing', async () => {
  let submit, calls = 0, navigated = 0, selections = 0;
  const fields = { input: { value: '  test-code  ', select: () => selections++ }, button: {}, output: {} };
  const form = {
    querySelector: name => fields[name],
    addEventListener(name, fn) { assert.equal(name, 'submit'); submit = () => fn({ preventDefault() {} }); },
  };
  bindPairForm(form, async (url, req) => {
    assert.equal(url, '/api/session/pair');
    assert.equal(req.method, 'POST');
    assert.deepEqual(JSON.parse(req.body), { code: 'test-code' });
    const ok = ++calls === 2;
    return { ok, json: async () => ok ? { paired: true } : { error: '已过期' } };
  }, () => navigated++);
  await Promise.all([submit(), submit()]);
  assert.equal(calls, 1);
  assert.equal(navigated, 0);
  assert.equal(selections, 1);
  assert.equal(fields.output.textContent, '已过期');
  assert.equal(fields.button.disabled, false);
  await submit();
  assert.equal(navigated, 1);
});

test('Work form round-trips local time, retains untouched precision, cancels and rejects expired times', () => {
  const iso = '2027-06-01T10:30:00.123Z';
  const local = localWakeValue(iso);
  assert.equal(wakeChange(local, local), undefined);
  assert.equal(wakeChange(local, ''), null);
  assert.equal(wakeChange('', local, 0), '2027-06-01T10:30:00.000Z');
  assert.throws(() => wakeChange('', local, Date.parse(iso)), /未来/);
  assert.throws(() => wakeChange('', 'invalid'), /未来/);
});

test('Shared tasks retain the existing CDP and serialize, named tasks isolate the endpoint and daemon', async t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-browser-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const pool = new BrowserProfiles(workspace, () => undefined);
  const mcps = new ExternalMcpManager(workspace, { get: () => undefined });
  const env = { BU_CDP_URL: 'http://127.0.0.1:9222', BH_RUNTIME_DIR: '/tmp/test-bh' };
  mcps.listConfigs = () => [{ enabled: true, name: 'browser-use', allowedLanes: ['task'], tags: ['browser', 'web'],
    transport: 'stdio', command: 'browser-use', args: ['--mcp'], env }];
  const mounts = name => taskResources({ kind: 'ops', payloadJson: JSON.stringify({ _model: { browserProfile: name } }) }, mcps);
  const shared = mounts();
  assert.ok(shared.keys.includes('browser:default'));
  assert.deepEqual(shared.keys, mounts('default').keys);
  const read = mounted => Object.fromEntries(mounted.servers[0].env.map(v => [v.name, v.value]));
  assert.deepEqual(read(shared), env);
  const a = mounts('writer'), b = mounts('editor');
  assert.deepEqual(a.keys, ['browser:writer']);
  assert.deepEqual(mounts('none').servers, []);
  assert.throws(() => pool.get('../test'));
  assert.throws(() => pool.get('none'));
  assert.strictEqual(pool.get('writer'), pool.get('writer'));
  for (const mounted of [a, b]) {
    await assert.rejects(connectBrowser(mounted), /独立浏览器/);
    await connectBrowser(mounted, async name => pool.get(name).cdpUrl);
  }
  for (const key of ['BU_NAME', 'BH_RUNTIME_DIR', 'BU_CDP_URL']) assert.notEqual(read(a)[key], read(b)[key]);
  assert.deepEqual(read(shared), env);
  pool.dispose();
});

test('Both lanes reject direct local control navigation and protect credentials, retaining public reads', async () => {
  const req = rawInput => ({ toolName: 'mcp__browser-use__browser_navigate', title: 'Navigate', kind: 'other', rawInput });
  const chat = r => isL0ChatPermissionAllowed(r, undefined, new Set(['browser-use']));
  const task = r => decideTaskPermission(r, { scopeId: 'ws:writer', autonomy: 'full' }).decision;
  for (const url of ['http://127.0.0.1:3190/', 'ws://[::1]:9222/', 'http://localhost:9223', 'http://127.0.0.1:19102']) {
    assert.equal(chat(req({ url })), false);
    assert.equal(task(req({ url })), 'deny');
    assert.equal(task({ toolName: 'run_command', kind: 'execute', rawInput: { command: 'curl ' + url } }), 'deny');
  }
  for (const command of ['npm run pair', 'cat /home/user/.local/state/kith/web-admin/index', 'cat browser-profiles/writer/history']) {
    assert.equal(task({ toolName: 'run_command', kind: 'execute', rawInput: { command } }), 'deny', command);
  }
  assert.equal(chat(req({ url: 'https://example.org:3190/' })), true);
  await assert.rejects(new LoginPromptManager({}).request({ url: 'http://localhost:3190/' }), /管理端口/);
});

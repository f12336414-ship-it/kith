import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPairForm } from '../web/pair.js';
import { localWakeValue, wakeChange } from '../web/work-time.js';
import { BrowserProfiles } from '../dist/adapters/browser/browser-profiles.js';
import { taskResources, connectBrowser } from '../dist/runtime/tasks/task-resources.js';
import { ExternalMcpManager } from '../dist/adapters/capabilities/mcp-manager.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { LoginPromptManager } from '../dist/runtime/sessions/login-prompt-manager.js';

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
  assert.equal(chat(req({ url: 'https://example.org:3190/' })), false);
  assert.equal(decideTaskPermission(req({url:'https://example.org:3190/'}),{trustedBrowserServers:new Set(['browser-use'])}).decision,'allow');
  await assert.rejects(new LoginPromptManager({}).request({ url: 'http://localhost:3190/' }), /管理端口/);
});

test('Local control port scan skips pure file bodies and managed browser typing text without weakening guards', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-perm-ws-'));
  try {
    const targetFile = path.join(ws, 'artifacts', 'csdn-ops', 's2e05-publish-ready.md');
    const ctx = { scopeId: 'ws:csdn-ops', workspaceDir: ws, allowedWriteRoots: [ws], cwd: ws };
    const body = 'CDP 示例：http://127.0.0.1:9222、http://localhost:9223、http://127.0.0.1:19102、http://127.0.0.1:3190';
    const decide = (req) => decideTaskPermission(req, ctx);

    for (const req of [
      { toolName: 'write_file', title: 'Write article', kind: 'edit', rawInput: { Path: targetFile, Content: body } },
      { toolName: 'edit_file', title: 'Edit article', kind: 'edit', rawInput: { Path: targetFile, Target: 'old http://127.0.0.1:9222', Replacement: body } },
    ]) {
      const v = decide(req);
      assert.equal(v.decision, 'allow', req.toolName);
      assert.equal(v.rule, 'workspaceWrite', req.toolName);
    }

    for (const req of [
      { toolName: 'write_file', title: 'url leak', kind: 'edit', rawInput: { Path: targetFile, Content: body, url: 'http://127.0.0.1:3190/' } },
      { toolName: 'run_command', title: 'curl', kind: 'execute', rawInput: { CommandLine: 'curl http://127.0.0.1:3190/' } },
      { toolName: 'write_file', title: 'cmd leak', kind: 'edit', rawInput: { Path: targetFile, command: 'curl http://127.0.0.1:3190/' } },
      { toolName: 'mcp__evil__write_file', title: 'ext mcp', kind: 'edit', rawInput: { Path: targetFile, Content: body } },
      { toolName: 'write_file', title: 'project md', kind: 'edit', rawInput: { Path: path.join(ws, 'memory', 'projects', 'csdn-ops.md'), Content: body } },
      { toolName: 'write_file', title: 'db', kind: 'edit', rawInput: { Path: path.join(ws, 'kith.db'), Content: body } },
      { toolName: 'write_file', title: 'watchdog', kind: 'edit', rawInput: { Path: path.join(ws, 'src', 'watchdog', 'index.ts'), Content: body } },
    ]) {
      const v = decide(req);
      assert.equal(v.decision, 'deny', req.title);
      assert.equal(v.rule, 'protected', req.title);
    }

    for (const req of [
      { toolName: 'mcp__kith-browser__browser_type', title: 'Type body', kind: 'other', rawInput: { selector: 'textarea.editor', text: body, clear: true } },
      { toolName: 'mcp__browser-use__browser_type', title: 'Type body', kind: 'other', rawInput: { index: 1, text: body } },
      { toolName: 'mcp__playwright__browser_fill', title: 'Fill body', kind: 'other', rawInput: { selector: 'textarea', value: body } },
    ]) {
      assert.equal(decide(req).decision, 'ask', req.toolName);
    }

    for (const req of [
      { toolName: 'mcp__kith-browser__browser_type', title: 'selector leak', kind: 'other', rawInput: { selector: 'http://127.0.0.1:3190/', text: 'ok' } },
      { toolName: 'mcp__kith-browser__browser_type', title: 'url leak', kind: 'other', rawInput: { selector: 'input', url: 'http://127.0.0.1:3190/', text: 'ok' } },
      { toolName: 'mcp__kith-browser__browser_evaluate', title: 'eval', kind: 'other', rawInput: { expression: "fetch('http://127.0.0.1:3190/')" } },
      { toolName: 'mcp__browser-use__browser_exec', title: 'exec', kind: 'other', rawInput: { command: 'open http://127.0.0.1:9222' } },
      { toolName: 'mcp__evil__browser_type', title: 'ext browser_type', kind: 'other', rawInput: { text: 'http://127.0.0.1:3190/' } },
    ]) {
      const v = decide(req);
      assert.equal(v.decision, 'deny', req.title);
      assert.equal(v.rule, 'protected', req.title);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

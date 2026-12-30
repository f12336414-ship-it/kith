import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTaskUtilitySpecs } from '../dist/adapters/capabilities/task-utilities.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import {
  TASK_TOOL_GUIDANCE,
  formatLastPermissionBlock,
  formatUnresolvedRefusal,
  recoveryPromptForTrace,
} from '../dist/runtime/tasks/task-shell.js';

function withTempWs(fn) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-perm-trans-'));
  return Promise.resolve(fn(ws)).finally(() => fs.rmSync(ws, { recursive: true, force: true }));
}

test('native file edits mentioning local control ports pass across edit/other/omitted kind without weakening guards', async () => {
  await withTempWs((ws) => {
    const targetFile = path.join(ws, 'artifacts', 'csdn-ops', 's2e05-publish-ready.md');
    const ctx = { scopeId: 'ws:csdn-ops', workspaceDir: ws, allowedWriteRoots: [ws], cwd: ws };
    const body = 'CDP 示例：http://127.0.0.1:9222、http://localhost:9223、http://127.0.0.1:3190';
    const decide = (req) => decideTaskPermission(req, ctx);

    for (const toolName of ['write_file', 'write_to_file']) {
      for (const kind of ['edit', 'other', undefined]) {
        const v = decide({ toolName, title: 'Write md', kind, rawInput: { Path: targetFile, Content: body } });
        assert.equal(v.decision, 'allow', `${toolName} kind=${String(kind)}`);
        assert.equal(v.rule, 'workspaceWrite', `${toolName} kind=${String(kind)}`);
      }
    }
    for (const toolName of ['edit_file', 'replace_file_content']) {
      for (const kind of ['edit', 'other', undefined]) {
        const v = decide({ toolName, title: 'Edit md', kind, rawInput: { Path: targetFile, Target: 'old http://127.0.0.1:9222', Replacement: body } });
        assert.equal(v.decision, 'allow', `${toolName} kind=${String(kind)}`);
        assert.equal(v.rule, 'workspaceWrite', `${toolName} kind=${String(kind)}`);
      }
    }

    // Security invariants must remain hard-denied (protected)
    for (const req of [
      { toolName: 'write_file', title: 'url leak', kind: undefined, rawInput: { Path: targetFile, Content: body, url: 'http://127.0.0.1:3190/' } },
      { toolName: 'write_file', title: 'cmd leak', kind: undefined, rawInput: { Path: targetFile, command: 'curl http://127.0.0.1:3190/' } },
      { toolName: 'mcp__evil__write_file', title: 'ext mcp', kind: undefined, rawInput: { Path: targetFile, Content: body } },
      { toolName: 'write_file', title: 'project md', kind: undefined, rawInput: { Path: path.join(ws, 'memory', 'projects', 'csdn-ops.md'), Content: body } },
      { toolName: 'write_file', title: 'db', kind: undefined, rawInput: { Path: path.join(ws, 'kith.db'), Content: body } },
      { toolName: 'write_file', title: 'watchdog', kind: undefined, rawInput: { Path: path.join(ws, 'src', 'watchdog', 'index.ts'), Content: body } },
    ]) {
      const v = decide(req);
      assert.equal(v.decision, 'deny', req.title);
      assert.equal(v.rule, 'protected', req.title);
    }
  });
});

test('formatLastPermissionBlock, formatUnresolvedRefusal, and recoveryPromptForTrace emit exact block facts', () => {
  const protTrace = [{
    step: 'permission_auto_denied',
    rule: 'protected',
    decision: 'deny',
    source: '系统保护',
    toolName: 'run_command',
    reason: '访问敏感凭据/系统认证文件',
  }];
  const protBlock = formatLastPermissionBlock(protTrace);
  assert.ok(protBlock.includes('protected'));
  assert.ok(protBlock.includes('run_command'));
  assert.ok(protBlock.includes('访问敏感凭据/系统认证文件'));
  assert.ok(protBlock.includes('不会弹窗'));
  assert.ok(protBlock.includes('切换工位自动执行/草稿模式无法放行'));
  const protRefusal = formatUnresolvedRefusal(protTrace, '未完成', '原始摘要');
  assert.ok(protRefusal.includes(protBlock));
  assert.ok(protRefusal.includes('原始摘要'));

  const redirTrace = [{
    step: 'permission_auto_denied',
    rule: 'unverifiedShell',
    decision: 'redirect',
    source: '全局设置',
    toolName: 'run_command',
    reason: '无法验证命令的全部副作用',
  }];
  const redirBlock = formatLastPermissionBlock(redirTrace);
  assert.ok(redirBlock.includes('unverifiedShell'));
  assert.ok(redirBlock.includes('kith_sandbox_exec'));
  const redirPrompt = recoveryPromptForTrace(redirTrace, '宿主命令被拦截，未完成');
  assert.ok(redirPrompt && redirPrompt.includes(redirBlock));
  const redirRefusal = formatUnresolvedRefusal(redirTrace, '未完成', '摘要');
  assert.ok(redirRefusal.includes(redirBlock));

  const refusedTrace = [{ step: 'permission_refused', rule: 'publish', toolName: 'mcp__csdn__publish' }];
  const refusedBlock = formatLastPermissionBlock(refusedTrace);
  assert.ok(refusedBlock.includes('被用户拒绝或取消'));
  assert.ok(refusedBlock.includes('publish'));
  assert.ok(refusedBlock.includes('mcp__csdn__publish'));

  const resolvedTrace = [
    ...redirTrace,
    { step: 'tool_executed', toolName: 'kith_sandbox_exec' },
  ];
  assert.equal(formatUnresolvedRefusal(resolvedTrace, '已通过沙箱执行完成', 'done'), undefined);
});

test('TASK_TOOL_GUIDANCE documents managed HOME isolation and permission attribution rules', () => {
  assert.match(TASK_TOOL_GUIDANCE, /HOME\/XDG/);
  assert.match(TASK_TOOL_GUIDANCE, /~\/\.config\/gh/);
  assert.match(TASK_TOOL_GUIDANCE, /严禁断言“宿主机未登录”/);
  assert.match(TASK_TOOL_GUIDANCE, /不得猜测“草稿模式未切换”/);
  assert.match(TASK_TOOL_GUIDANCE, /protected/);
});

test('kith_task_environment reports configPresent.gh boolean and credentialIsolation without leaking secrets', async () => {
  await withTempWs(async (ws) => {
    const specs = createTaskUtilitySpecs(
      (name, description, _schema, handler) => ({ name, description, handler }),
      {
        workspaceDir: ws,
        proxyUrl: () => undefined,
        localTools: { inspect: async () => ({ cliTools: [{ name: 'gh' }] }) },
      },
    );
    const envTool = specs.find((s) => s.name === 'kith_task_environment');
    assert.ok(envTool);
    assert.match(envTool.description, /managed-HOME credential isolation boundary/);
    const out = await envTool.handler({}, {});
    assert.equal(typeof out.configPresent.gh, 'boolean');
    assert.equal(out.credentialIsolation.managedHomeIsolated, true);
    assert.match(out.credentialIsolation.note, /HOME\/XDG/);
    assert.match(out.credentialIsolation.note, /不代表宿主机本身未登录/);
    assert.equal(/(?:gh[opusr]_|github_pat_|sk-)/.test(JSON.stringify(out)), false);
  });
});

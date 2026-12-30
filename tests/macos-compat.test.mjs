import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountedChrome, resolveLocalBrowserBinary } from '../dist/adapters/browser/browser-launch-config.js';
import { buildPtySpawnSpec } from '../dist/adapters/config/oauth-helpers.js';
import { resolveRcloneBinary } from '../dist/adapters/capabilities/drive-authorization.js';
import { buildMacOsToastArgs, resolveToastBackend } from '../dist/adapters/channels/toast-notifier.js';
import {
  resolveDockerCommand,
  shouldPassHostUser,
  WslDockerSandbox,
} from '../dist/adapters/sandbox/wsl-docker-sandbox.js';
import { resolveSafeSandboxWorkDir, samePath } from '../dist/runtime/permissions/permission-paths.js';

function withTempDir(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kith-macos-')));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function touchExec(filePath, mode = 0o755) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '#!/bin/sh\necho ok\n', { mode });
  fs.chmodSync(filePath, mode);
  return filePath;
}

test('resolveLocalBrowserBinary discovers macOS Playwright Chrome/Chromium, fallback caches, system apps, and KITH_BROWSER_BIN', async () => {
  await withTempDir((home) => {
    const libCache = path.join(home, 'Library', 'Caches', 'ms-playwright');
    const dotCache = path.join(home, '.cache', 'ms-playwright');
    const legacy = touchExec(path.join(dotCache, 'chromium-1100', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    assert.equal(resolveLocalBrowserBinary({}, 'darwin', { arch: 'arm64', homeDir: home, systemApps: [] }), legacy);

    const armCft = touchExec(path.join(
      libCache, 'chromium-1200', 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'
    ));
    const x64Cft = touchExec(path.join(
      libCache, 'chromium-1200', 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'
    ));
    touchExec(path.join(libCache, 'chromium-1150', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));

    assert.equal(resolveLocalBrowserBinary({}, 'darwin', { arch: 'arm64', homeDir: home, systemApps: [] }), armCft);
    assert.equal(resolveLocalBrowserBinary({}, 'darwin', { arch: 'x64', homeDir: home, systemApps: [] }), x64Cft);

    const sysApp = touchExec(path.join(home, 'FakeApps', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
    const emptyHome = path.join(home, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    assert.equal(resolveLocalBrowserBinary({}, 'darwin', { arch: 'arm64', homeDir: emptyHome, systemApps: [sysApp] }), sysApp);

    const override = touchExec(path.join(home, 'custom-chrome'));
    assert.equal(resolveLocalBrowserBinary({ KITH_BROWSER_BIN: override }, 'darwin', { arch: 'arm64', homeDir: home, systemApps: [sysApp] }), override);
  });
});

test('buildPtySpawnSpec formats Linux/macOS specs and runs Python 3 PTY bridge cleanly over piped stdio', async () => {
  const linuxSpec = buildPtySpawnSpec(['agy', 'acp', '--login'], 'linux');
  assert.equal(linuxSpec.command, 'script');
  assert.deepEqual(linuxSpec.args, ['-q', '-e', '-c', 'agy acp --login', '/dev/null']);

  const darwinStubFallback = buildPtySpawnSpec(
    ['agy', 'acp', '--login'],
    'darwin',
    { PATH: '/usr/bin:/bin' },
    (p) => p === '/usr/bin/python3' || p === '/opt/homebrew/bin/python3'
  );
  assert.equal(darwinStubFallback.command, '/opt/homebrew/bin/python3');
  assert.equal(darwinStubFallback.args[0], '-u');
  assert.equal(darwinStubFallback.args[1], '-c');
  assert.deepEqual(darwinStubFallback.args.slice(3), ['agy', 'acp', '--login']);

  const childScript = [
    'const fs=require("fs");',
    'process.stdout.write("IS_TTY="+Boolean(process.stdin.isTTY&&process.stdout.isTTY)+"\\n");',
    'let buf="";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data",d=>{',
    '  buf+=d;',
    '  if(buf.includes("\\n")||buf.includes("\\r")){',
    '    process.stdout.write("ECHO:"+buf.trim()+"\\n");',
    '    process.exit(7);',
    '  }',
    '});',
  ].join('');
  const liveSpec = buildPtySpawnSpec([process.execPath, '-e', childScript], 'darwin', process.env);
  const res = await new Promise((resolve, reject) => {
    const child = spawn(liveSpec.command, liveSpec.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let sent = false;
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (!sent && stdout.includes('IS_TTY=true')) {
        sent = true;
        child.stdin.write('oauth-code-123\r');
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(res.code, 7, res.stderr);
  assert.match(res.stdout, /IS_TTY=true/);
  assert.match(res.stdout, /ECHO:oauth-code-123/);
});

test('resolveRcloneBinary validates Homebrew Cellar symlinks and rejects unsafe targets on darwin', async () => {
  assert.equal(resolveRcloneBinary('win32'), undefined);

  await withTempDir((dir) => {
    const binDir = path.join(dir, 'opt', 'homebrew', 'bin');
    const cellarRoot = path.join(dir, 'opt', 'homebrew', 'Cellar', 'rclone');
    const validTarget = touchExec(path.join(cellarRoot, '1.68.0', 'bin', 'rclone'), 0o755);
    const linkPath = path.join(binDir, 'rclone');
    fs.mkdirSync(binDir, { recursive: true });
    fs.symlinkSync(validTarget, linkPath);

    assert.equal(
      resolveRcloneBinary('darwin', dir, {
        candidates: [linkPath],
        symlinkDirs: [binDir],
        trustedSymlinkRoots: [`${cellarRoot}${path.sep}`],
      }),
      validTarget
    );

    const regularBin = touchExec(path.join(dir, 'usr', 'local', 'bin', 'rclone'), 0o755);
    assert.equal(
      resolveRcloneBinary('darwin', dir, { candidates: [regularBin], symlinkDirs: [], trustedSymlinkRoots: [] }),
      regularBin
    );

    const outsideTarget = touchExec(path.join(dir, 'tmp', 'evil-rclone'), 0o755);
    const badLink = path.join(binDir, 'rclone-outside');
    fs.symlinkSync(outsideTarget, badLink);
    assert.equal(
      resolveRcloneBinary('darwin', dir, {
        candidates: [badLink],
        symlinkDirs: [binDir],
        trustedSymlinkRoots: [`${cellarRoot}${path.sep}`],
      }),
      undefined
    );

    const writableTarget = touchExec(path.join(cellarRoot, '1.68.0', 'bin', 'rclone-writable'), 0o775);
    const writableLink = path.join(binDir, 'rclone-writable');
    fs.symlinkSync(writableTarget, writableLink);
    assert.equal(
      resolveRcloneBinary('darwin', dir, {
        candidates: [writableLink],
        symlinkDirs: [binDir],
        trustedSymlinkRoots: [`${cellarRoot}${path.sep}`],
      }),
      undefined
    );
  });
});

test('ToastNotifier resolves osascript on darwin and passes UTF-8/metacharacters safely via argv', () => {
  assert.deepEqual(
    resolveToastBackend('darwin', {}, (p) => p === '/usr/bin/osascript'),
    { kind: 'osascript', bin: '/usr/bin/osascript' }
  );
  assert.equal(resolveToastBackend('darwin', { NODE_TEST_CONTEXT: '1' }, () => true), null);
  assert.equal(resolveToastBackend('darwin', { KITH_DISABLE_TOAST: '1' }, () => true), null);

  const urgentArgs = buildMacOsToastArgs('标题 "提醒"\n副行', '内容含 "引号" & $(shell) 中文', 'urgent');
  const sepIdx = urgentArgs.indexOf('--');
  assert.ok(sepIdx > 0);
  const scriptParts = urgentArgs.slice(0, sepIdx).join('\n');
  assert.equal(scriptParts.includes('on run argv'), true);
  assert.equal(scriptParts.includes('sound name "default"'), true);
  assert.equal(scriptParts.includes('标题'), false);
  assert.equal(scriptParts.includes('$(shell)'), false);
  assert.deepEqual(urgentArgs.slice(sepIdx + 1), ['标题 "提醒" 副行', '内容含 "引号" & $(shell) 中文']);

  const normalArgs = buildMacOsToastArgs('普通通知', '正文内容', 'normal');
  assert.equal(normalArgs.join('\n').includes('sound name'), false);
});

test('samePath, macOS temp paths with +, shouldPassHostUser, and resolveDockerCommand behave correctly', async () => {
  assert.equal(samePath('/Users/Alice/Kith', '/users/alice/kith', 'darwin'), true);
  assert.equal(samePath('/Users/Alice/Kith', '/users/alice/kith', 'linux'), false);
  assert.equal(samePath('C:\\Kith\\Ws', 'c:\\kith\\ws', 'win32'), true);

  assert.equal(shouldPassHostUser('linux'), true);
  assert.equal(shouldPassHostUser('darwin'), false);
  assert.equal(shouldPassHostUser('win32'), false);

  assert.equal(resolveDockerCommand('win32'), 'wsl');
  assert.equal(resolveDockerCommand('linux'), 'docker');
  assert.equal(
    resolveDockerCommand('darwin', { PATH: '/opt/homebrew/bin' }, (p) => p === '/opt/homebrew/bin/docker'),
    'docker'
  );
  assert.equal(
    resolveDockerCommand(
      'darwin',
      { PATH: '/usr/bin', HOME: '/Users/alice' },
      (p) => p === '/Users/alice/.orbstack/bin/docker' || p === '/Applications/Docker.app/Contents/Resources/bin/docker'
    ),
    '/Users/alice/.orbstack/bin/docker'
  );
  assert.equal(
    resolveDockerCommand(
      'darwin',
      { PATH: '/usr/bin', HOME: '/Users/alice' },
      (p) => p === '/Applications/OrbStack.app/Contents/MacOS/xbin/docker'
    ),
    '/Applications/OrbStack.app/Contents/MacOS/xbin/docker'
  );
  assert.equal(
    resolveDockerCommand(
      'darwin',
      { PATH: '/usr/bin', HOME: '/Users/alice' },
      (p) => p === '/Applications/Docker.app/Contents/Resources/bin/docker'
    ),
    '/Applications/Docker.app/Contents/Resources/bin/docker'
  );

  await withTempDir(async (dir) => {
    const plusWs = path.join(dir, 'var+folders', 'T', 'ws+1');
    fs.mkdirSync(plusWs, { recursive: true });
    assert.equal(resolveSafeSandboxWorkDir(plusWs, 'sandbox/run+1'), path.join(plusWs, 'sandbox', 'run+1'));
    assert.throws(() => resolveSafeSandboxWorkDir(plusWs, 'sandbox/x$(id)'), /disallowed characters/);
    assert.throws(() => resolveSafeSandboxWorkDir(plusWs, 'sandbox/x`id`'), /disallowed characters/);
    assert.throws(() => resolveSafeSandboxWorkDir(plusWs, 'sandbox/a:/etc:rw'), /disallowed characters/);

    const sbx = new WslDockerSandbox();
    sbx.docker = async () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
    const res = await sbx.exec({ workDir: plusWs, command: 'echo ok', allowNetwork: false });
    assert.equal(res.exitCode, 0);
    await assert.rejects(() => sbx.exec({ workDir: path.join(plusWs, 'bad$(id)'), command: 'echo 1' }), /Invalid workDir/);
    await assert.rejects(() => sbx.exec({ workDir: path.join(plusWs, 'bad:rw'), command: 'echo 1' }), /Invalid workDir/);
  });
});

test('scripts/setup-macos.sh passes bash syntax check, is executable, and renders escaped launchd plist', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const scriptPath = path.join(rootDir, 'scripts', 'setup-macos.sh');
  assert.notEqual(fs.statSync(scriptPath).mode & 0o111, 0);
  execFileSync('bash', ['-n', scriptPath], { stdio: 'ignore' });

  const helpOut = execFileSync('bash', [scriptPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /--no-sandbox/);
  assert.match(helpOut, /--no-launchd/);
  assert.match(helpOut, /--print-plist/);

  const plistOut = execFileSync('bash', [scriptPath, '--print-plist'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      KITH_PORT: '3199',
      KITH_SANDBOX_IMAGE: 'local/debian:13',
      KITH_WORKSPACE_DIR: '/tmp/a&b<c>"d"\'e',
    },
  });
  assert.match(plistOut, /<string>com\.kith\.agent<\/string>/);
  assert.match(plistOut, /<string>dist\/watchdog\/supervisor\.js<\/string>/);
  assert.match(plistOut, /\/\.orbstack\/bin/);
  assert.match(plistOut, /<key>KITH_PORT<\/key>\s*<string>3199<\/string>/);
  assert.match(plistOut, /<key>KITH_SANDBOX_IMAGE<\/key>\s*<string>local\/debian:13<\/string>/);
  assert.match(plistOut, /<string>\/tmp\/a&amp;b&lt;c&gt;&quot;d&quot;&apos;e<\/string>/);
});

test('mounted Chrome requires a real executable and a verified Google signature', () => withTempDir(root => {
  const bundle = path.join(root, 'Work SSD', 'Applications', 'Google Chrome.app');
  const bin = path.join(bundle, 'Contents', 'MacOS', 'Google Chrome');
  assert.equal(mountedChrome(root, () => true), null);
  fs.mkdirSync(path.dirname(bin), {recursive:true});
  fs.writeFileSync(bin, 'fake', {mode:0o600});
  if (process.platform !== 'win32') assert.equal(mountedChrome(root, () => true), null);
  fs.chmodSync(bin, 0o755);
  assert.equal(mountedChrome(root, () => false), null);
  assert.equal(mountedChrome(root, app => app === bundle), bin);
  assert.equal(mountedChrome(root), null);
  if (process.platform !== 'win32') {
    fs.renameSync(bin, bin + '.real');
    fs.symlinkSync(bin + '.real', bin);
    assert.equal(mountedChrome(root, () => true), null);
  }
}));

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const [mode, candidate, stable, previousBoot] = process.argv.slice(2);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const marker = '.kith-stable-commit';
const hash = /^[a-f0-9]{40}$/;

function check() {
  if (!hash.test(candidate) || !hash.test(stable) || git('rev-parse', 'HEAD') !== candidate ||
    git('rev-parse', 'HEAD^1') !== stable || readFileSync(marker, 'utf8').trim() !== stable) {
    throw Error('Candidate, previous release and stable marker do not match');
  }
  if (git('status', '--porcelain', '--untracked-files=no') || git('ls-files', 'workspace')) {
    throw Error('Tracked source must be clean and workspace must stay outside the code repository');
  }
}

async function health() {
  const port = Number(process.env.KITH_PORT || 3190);
  const response = await fetch('http://127.0.0.1:' + port + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(1500) });
  const id = response.headers.get('x-kith-boot-id');
  if (!response.ok || !id || id === previousBoot || !(await response.json()).ok) throw Error('New supervised boot not healthy');
  return id;
}

if (!['check', 'promote'].includes(mode)) throw Error('Expected check or promote, candidate SHA and previous stable SHA');
check();
if (mode === 'promote') {
  if (!previousBoot) throw Error('Supply the boot ID recorded before restarting');
  const start = await health();
  for (let i = 0; i < 11; i++) {
    await delay(1000);
    if (await health() !== start) throw Error('Boot changed during verification');
  }
  check();
  const temp = marker + '.' + randomUUID();
  writeFileSync(temp, candidate + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, marker);
}
console.log('Release ' + mode + ' passed for ' + candidate);

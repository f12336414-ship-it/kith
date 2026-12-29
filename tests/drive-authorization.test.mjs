import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DriveAuthorization, runDriveAuthorization } from '../dist/adapters/capabilities/drive-authorization.js';

const link = 'http://127.0.0.1:53682/auth?state=untrusted-test-state_1';

function setup(t) {
  const workspaceDir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-drive-'));
  t.after(()=>fs.rmSync(workspaceDir,{force:true,recursive:true}));
  const opened=[],notices=[],killed=[];
  const child=Object.assign(new EventEmitter(),{stderr:new PassThrough(),exitCode:null,signalCode:null});
  child.finish=code=>{
    child.exitCode=code;
    child.emit('close',code,child.signalCode);
  };
  child.kill=signal=>{
    killed.push(signal);
    child.signalCode=signal;
    child.finish(null);
    return true;
  };
  const spawn=t.mock.method(childProcess,'spawn',()=>child);
  const controller=new AbortController();
  const opts={
    workspaceDir,proxyUrl:()=>undefined,
    browser:{async openUrl(url){opened.push(url);return {launched:true}}},
    notifier:{async notify(...args){notices.push(args)}},
  };
  const start=()=>runDriveAuthorization(opts,'/usr/bin/rclone',workspaceDir,controller.signal);
  return {opts,controller,spawn,opened,notices,killed,child,start};
}

test('Rclone uses fixed argv, strips parent env, accepts only the local consent URL and sends one notice without state',async t=>{
  const {start,opened,notices,killed,child,spawn,opts}=setup(t);
  const result=start();
  const [bin,argv,options]=spawn.mock.calls[0].arguments;
  assert.equal(bin,'/usr/bin/rclone');
  assert.equal(options.shell,false);
  assert.equal(options.cwd,opts.workspaceDir);
  assert.deepEqual(Object.keys(options.env).sort(),['HOME','NO_PROXY','PATH']);
  assert.ok(argv.includes('scope=drive.file') && argv.includes('config_auth_no_browser=true') && argv.includes('--no-output'));
  assert.deepEqual(options.stdio,['ignore','ignore','pipe']);
  for(const url of [link.replace('127.0.0.1','example.com'),link+'&extra=1',link.replace('53682','8080'),link.replace('http','https')]){
    child.stderr.write(url+'\n');
  }
  assert.deepEqual(opened,[]);
  child.stderr.write('Please open '+link.slice(0,20));
  child.stderr.write(link.slice(20)+'\n'+link+'\n');
  await Promise.resolve();
  child.finish(0);
  assert.equal(await result,true);
  assert.deepEqual(opened,[link]);
  assert.deepEqual(killed,[]);
  assert.equal(notices.length,1);
  assert.doesNotMatch(JSON.stringify(notices),/http|state|untrusted|argv/);
});

test('Cancelling only kills the owned child. A late browser result cannot send a stale login prompt',async t=>{
  const {opts,child,controller,notices,start,killed}=setup(t);
  let resolve;
  opts.browser.openUrl=()=>new Promise(done=>{resolve=done});
  const result=start();
  child.stderr.write(link+'\n');
  controller.abort();
  assert.equal(await result,false);
  resolve({launched:true});
  await Promise.resolve();
  assert.deepEqual(killed,['SIGKILL']);
  assert.deepEqual(notices,[]);
});

test('Failure to open a browser ends the helper immediately without leaking its output',async t=>{
  const {opts,child,start,killed,notices}=setup(t);
  opts.browser.openUrl=async()=>{throw Error('private detail')};
  const result=start();
  child.stderr.write(link+'\n');
  assert.equal(await result,false);
  assert.deepEqual(killed,['SIGKILL']);
  assert.deepEqual(notices,[]);
});

test('An existing managed config is never overwritten and a pre-cancelled task never spawns',async t=>{
  const {opts,controller,spawn}=setup(t);
  const config=path.join(opts.workspaceDir,'auth-profiles','drive','rclone.conf');
  fs.mkdirSync(path.dirname(config),{recursive:true});
  fs.writeFileSync(config,'existing');
  const drive=new DriveAuthorization(opts);
  const signal=controller.signal;
  assert.equal((await drive.connect(signal,signal)).status,'already_configured');
  assert.equal(fs.readFileSync(config,'utf8'),'existing');
  controller.abort();
  await assert.rejects(drive.connect(signal,signal));
  assert.equal(spawn.mock.callCount(),0);
});

test('Callback ownership is checked without killing foreign listeners',async t=>{
  const {opts,spawn}=setup(t);
  const busy=new EventEmitter();
  busy.listen=()=>queueMicrotask(()=>busy.emit('error',new Error('EADDRINUSE')));
  t.mock.method(net,'createServer',()=>busy);
  const drive=new DriveAuthorization(opts);
  const status=await drive.status();
  assert.equal(status.callbackPortFree,false);
  const signal=new AbortController().signal;
  assert.equal((await drive.connect(signal,signal)).status,status.available?'port_busy':'rclone_unavailable');
  assert.equal(spawn.mock.callCount(),0);
});

test('unsupported SOCKS or malformed Drive proxy never spawns login helper, including no direct fallback',async t=>{
  const {opts,spawn,start}=setup(t);
  for(const raw of ['socks5://127.0.0.1:1080','socks5h://127.0.0.1:1080','bad://127.0.0.1:1080','http://user@127.0.0.1']){
    opts.proxyUrl=()=>raw;
    await assert.rejects(start(),/代理|Invalid proxy URL/);
  }
  assert.equal(spawn.mock.callCount(),0);
});

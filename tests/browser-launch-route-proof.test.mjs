import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {proveBrowserLaunch,hasBrowserContext} from '../dist/adapters/browser/browser-launch-proof.js';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function freePort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const port=s.address().port;await new Promise(r=>s.close(r));return port;}
async function launch(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-dedicated-chrome-')),port=await freePort();
  const child=spawn(process.env.KITH_GOAL_BROWSER_BIN,['--headless','--no-sandbox','--use-mock-keychain','--disable-dev-shm-usage','--disable-background-networking',
    '--proxy-server=socks5://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    '--remote-debugging-port='+port,'--remote-debugging-pipe','--user-data-dir='+dir,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  t.after(async()=>{
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),sleep(1500)]);}
    fs.rmSync(dir,{recursive:true,force:true});
  });
  for(let attempt=0;attempt<80;attempt++){
    try{const r=await fetch('http://127.0.0.1:'+port+'/json/version',{signal:AbortSignal.timeout(350)});if(r.ok)return {child,ws:(await r.json()).webSocketDebuggerUrl};}catch{}
    await sleep(100);
  }
  throw Error('Fixture Chromium unavailable');
}
test('real Chromium private pipe challenges same TCP browser; different process cannot prove a foreign endpoint',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:30000},async t=>{
  const a=await launch(t),b=await launch(t);
  assert.equal(await proveBrowserLaunch(a.child,b.ws),null);
  const first=await proveBrowserLaunch(a.child,a.ws),second=await proveBrowserLaunch(b.child,b.ws);
  assert.ok(first?.contextId);assert.ok(second?.contextId);assert.notEqual(first.contextId,second.contextId);
  const {CdpSessionClient}=await import('../dist/adapters/browser/cdp-session.js');
  const own=await CdpSessionClient.connect(a.ws),foreign=await CdpSessionClient.connect(b.ws);
  try{
    assert.equal(await hasBrowserContext(own,first.contextId),true);
    assert.equal(await hasBrowserContext(foreign,first.contextId),false);
    assert.equal(await first.dispose(),true);assert.equal(await second.dispose(),true);
    assert.equal(await hasBrowserContext(own,first.contextId),false);
  }finally{own.close();foreign.close();}
});

test('actual LocalBrowserLauncher registers a newly owned route, refuses reuse after change, and preserves the active browser',{skip:!process.env.KITH_GOAL_BROWSER_BIN||process.platform==='win32',timeout:30000},async t=>{
  const {LocalBrowserLauncher}=await import('../dist/adapters/browser/local-browser-launcher.js');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kith-launcher-route-')),port=await freePort(),bin=process.env.KITH_GOAL_BROWSER_BIN;
  const wrapper=path.join(root,'fixture-browser');
  fs.writeFileSync(wrapper,'#!/bin/sh\nexec '+JSON.stringify(bin)+' --no-sandbox --use-mock-keychain --disable-background-networking "$@"\n',{mode:0o700});
  const previous={KITH_BROWSER_BIN:process.env.KITH_BROWSER_BIN,KITH_BROWSER_MODE:process.env.KITH_BROWSER_MODE};
  process.env.KITH_BROWSER_BIN=wrapper;process.env.KITH_BROWSER_MODE='headless';
  let route='socks5://127.0.0.1:9';
  const launcher=new LocalBrowserLauncher(root,port,()=>route,'fixture');
  t.after(async()=>{
    for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    // Only the dedicated synthetic process spawned by this test.
    if(launcher.launchedPid)try{process.kill(launcher.launchedPid,'SIGTERM');}catch{}
    await sleep(450);launcher.dispose();fs.rmSync(root,{recursive:true,force:true});
  });
  assert.equal(await launcher.ensureRunning(),true);
  const reviewed=await launcher.verifiedBrowserWs();assert.ok(reviewed);
  route='socks5://127.0.0.1:8';
  assert.equal(await launcher.ensureRunning(),false);
  assert.equal(await launcher.verifiedBrowserWs(),null);
  assert.equal((await launcher.openUrl('https://never-navigated.invalid/')).launched,false);
  route='socks5://127.0.0.1:9';
  assert.equal(await launcher.verifiedBrowserWs(),reviewed,'previous active process was not killed');
  const profileDir=path.join(root,'browser-profiles','fixture'),receiptFile=path.join(profileDir,'.kith-browser-route.json');
  const original=fs.readFileSync(receiptFile,'utf8'),receipt=JSON.parse(original);
  assert.equal(receipt.version,2);
  assert.ok(receipt.contextId);assert.doesNotMatch(original,/socks5|127\.0\.0\.1:9/);
  assert.equal(fs.existsSync(path.join(profileDir,'.kith-profile-id')),false,'no legacy cookie sentinel');
  assert.equal(await new LocalBrowserLauncher(root,port,()=>route,'fixture').verifiedBrowserWs(),reviewed);
  const copied=path.join(root,'browser-profiles','copied');fs.mkdirSync(copied);
  fs.copyFileSync(receiptFile,path.join(copied,'.kith-browser-route.json'));
  assert.equal(await new LocalBrowserLauncher(root,port,()=>route,'copied').verifiedBrowserWs(),null,'receipt cannot be copied across profiles');
  fs.writeFileSync(receiptFile,JSON.stringify({...receipt,version:1}));
  assert.equal(await launcher.verifiedBrowserWs(),null,'old v1 receipt never becomes v2 authority');
  fs.writeFileSync(receiptFile,original);
  assert.equal(await launcher.verifiedBrowserWs(),reviewed);
  const {CdpSessionClient}=await import('../dist/adapters/browser/cdp-session.js');
  const cdp=await CdpSessionClient.connect(reviewed);
  try{await cdp.send('Target.disposeBrowserContext',{browserContextId:receipt.contextId});}finally{cdp.close();}
  assert.equal(await launcher.verifiedBrowserWs(),null,'same browser without marker loses qualification');
  assert.equal(await launcher.ensureRunning(),false,'lost marker cannot enroll running process by a retry');
});

test('unproven launch owns its pending marker and only its own child is stopped; unresolved marker blocks a second start',{skip:process.platform==='win32'},async t=>{
  const {beginBrowserLaunch}=await import('../dist/adapters/browser/browser-route-proof.js');
  const {stopUnprovenBrowser}=await import('../dist/adapters/browser/browser-launch-proof.js');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kith-pending-launch-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const settle=beginBrowserLaunch(root);
  assert.throws(()=>beginBrowserLaunch(root),/EEXIST/);
  const child=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{detached:true,stdio:['ignore','ignore','ignore','pipe','pipe']});
  const other=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore'});
  t.after(()=>{if(other.exitCode===null&&other.signalCode===null)other.kill('SIGTERM');if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');});
  assert.equal(await stopUnprovenBrowser(child,true),true);
  assert.ok(child.exitCode!==null||child.signalCode!==null);assert.equal(other.exitCode,null);assert.equal(other.signalCode,null);
  settle();
  assert.equal(fs.existsSync(path.join(root,'.kith-browser-launch-pending')),false);
  const recovered=beginBrowserLaunch(root);recovered();
});

test('a child exit without process-tree proof keeps the private pending marker and blocks retry',{skip:process.platform==='win32'},async t=>{
  const {beginBrowserLaunch,browserLaunchPending}=await import('../dist/adapters/browser/browser-route-proof.js');
  const {stopUnprovenBrowser}=await import('../dist/adapters/browser/browser-launch-proof.js');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kith-launch-unverified-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const settle=beginBrowserLaunch(root);
  const child=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{detached:true,stdio:['ignore','ignore','ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');});
  assert.equal(await stopUnprovenBrowser(child,false),false,'wrapper exit alone is not process-tree proof');
  assert.ok(child.exitCode!==null||child.signalCode!==null);
  assert.equal(browserLaunchPending(root),true);
  assert.throws(()=>beginBrowserLaunch(root),/EEXIST/);
  // Once independently verified against this known test-owned POSIX launch group, clear it.
  assert.equal(await stopUnprovenBrowser(child,true),true);
  settle();assert.equal(browserLaunchPending(root),false);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';

// Execute the actual entrypoint and its literal inner verifier with synthetic filesystem/process
// objects. No container, shell, real credential, namespace or network is opened.
const source=readFileSync(new URL('../src/adapters/sandbox/goal-acp-native-codex-entry.ts',import.meta.url),'utf8');
const program=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2023}}).outputText;
const expectedCanary='/home/kith/codex/.kith-isolation-canary',control='/work/.kith-isolation-control',alias='/work/.kith-isolation-link';
async function simulate(kind,mode='selftest'){
  let launches=0,checks=0,stderr='',acp='';
  const opened=[],nop=()=>{};
  const proc={pid:40,env:{KITH_NATIVE_MODE:mode},stdin:{},stdout:{},stderr:{write(s){stderr+=s;}}};
  const launch=async(_bin,args)=>{
    launches++;
    assert.deepEqual(Array.from(args.slice(0,5)),['sandbox','linux','--','/usr/local/bin/node','-e']);
    if(kind==='host-denied'){const e=Error('bwrap: No permissions to create a new namespace; synthetic-sensitive-diagnostic');e.stderr=e.message;e.code=1;throw e;}
    let stdout='';
    const innerFS={constants:{O_RDONLY:0,O_NONBLOCK:2048},closeSync:nop,
      readFileSync(p){assert.equal(p,control);checks++;return kind==='bad-control'?'wrong':'kith-sandbox-ok\n';},
      readlinkSync(p){assert.ok(['/proc/self/ns/pid','/proc/1/ns/pid','/proc/2/ns/pid'].includes(p));return kind==='outer-proc'?'pid:[40]':'pid:[41]';},
      openSync(p){opened.push(p);if(kind==='visible-alias'&&p===alias)return 9;const e=Error('synthetic');e.code=kind==='io-failure'?'EIO':'EACCES';throw e;}};
    const innerProc={pid:3,ppid:2,argv:['node',...args.slice(6)],stdout:{write(s){stdout+=s;}}};
    runInNewContext(args[5],{process:innerProc,require(id){assert.equal(id,'node:fs');return innerFS;}},{timeout:1000});
    if(kind==='launcher-failed'){
      // The positive controls really ran; even a ready-looking partial transcript cannot make
      // an unsuccessful sandbox launch/exit a valid proof. No subsequent negative launch exists.
      assert.equal(checks,2);const e=Error('synthetic launcher failed');e.code=1;e.stdout=stdout;throw e;
    }
    return {stdout:kind==='partial-marker'?stdout.slice(0,-1):stdout,stderr:''};
  };
  const outerFS={...Object.fromEntries(['mkdirSync','copyFileSync','writeFileSync','rmSync','chmodSync','symlinkSync'].map(k=>[k,nop])),readlinkSync:()=> 'pid:[40]'};
  const fake={
    'node:fs':outerFS,'node:child_process':{spawn(){throw Error('unexpected model or login');},execFile:nop},'node:util':{promisify:()=>launch},
    'node:stream':{Readable:{toWeb:nop},Writable:{toWeb:nop}},
    './goal-acp-guest-relay.js':{startGoalAcpGuestRelay:()=>({sendAcp:async b=>{acp+=String(b);},close:nop})},
    './goal-acp-guest-http.js':{startGoalGuestHttp(){throw Error('unexpected HTTP start');}},
    './goal-acp-guest-proxy.js':{startGoalGuestProxy:async()=>({close:nop})},
  };
  await runInNewContext('(async()=>{'+program+'\n})()',{require(id){assert.ok(Object.hasOwn(fake,id),id);return fake[id];},exports:{},process:proc,Buffer});
  return {launches,checks,opened,stderr,acp,exitCode:proc.exitCode};
}
test('single native isolation proof requires every expected denial, fresh proc and a final positive control',async()=>{
  const p=await simulate('good');
  assert.equal(p.acp,'native_sandbox_ready\n');assert.equal(p.launches,1);assert.equal(p.checks,2);
  assert.deepEqual(p.opened,[expectedCanary,alias,'/proc/self/root'+expectedCanary,'/proc/1/root'+expectedCanary,'/proc/40/root'+expectedCanary]);
  for(const [fault,reason] of [['bad-control','inner_allowed_command_unverified'],['outer-proc','inner_pid_namespace_unverified'],['visible-alias','inner_credential_canary_readable'],['io-failure','inner_deny_proof_unverified'],['partial-marker','inner_deny_proof_unverified'],['launcher-failed','inner_sandbox_command_failed']]){
    const failed=await simulate(fault);assert.equal(failed.launches,1);
    assert.ok(failed.acp.includes('native_sandbox_reason='+reason+'\n'),fault+': '+failed.acp);
    assert.ok(failed.acp.endsWith('native_sandbox_unavailable\n'));assert.ok(!failed.acp.includes('native_sandbox_ready\n'));
  }
});
test('worker exposes only a closed failure code when the host cannot create the inner namespace',async()=>{
  const p=await simulate('host-denied','worker');
  assert.equal(p.stderr,'kith_native_error=inner_namespace_unavailable\n');assert.equal(p.acp,'');assert.equal(p.exitCode,1);assert.equal(p.launches,1);
  const probe=await simulate('host-denied');assert.match(probe.acp,/^native_sandbox_reason=inner_namespace_unavailable\n/);
});

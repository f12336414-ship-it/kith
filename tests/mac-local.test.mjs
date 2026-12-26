import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { profileEnv } from '../dist/contracts/cli-providers.js';
import { hostInfo } from '../dist/adapters/capabilities/host-info.js';
import { ExternalMcpManager } from '../dist/adapters/capabilities/mcp-manager.js';
import { taskResources } from '../dist/runtime/tasks/task-resources.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { classifyHostShellBoundary } from '../dist/runtime/permissions/shell-danger-rules.js';

test('isolated agy credentials',()=>{
  assert.equal(profileEnv('agy','/a','darwin').SSH_TTY,'/dev/null');
  assert.equal(profileEnv('agy','/b','darwin').HOME,'/b');
  assert.equal(profileEnv('claude','/a','darwin').SSH_TTY,undefined);
});
test('hardware reporting and strict probes',async()=>{
  assert.equal((await hostInfo()).memoryBytes,os.totalmem());
  const read=s=>classifyHostShellBoundary(s,()=>false).every(x=>x.rule==='shellRead');
  assert.ok(read('uname -m && sw_vers && sysctl -n machdep.cpu.brand_string'));
  assert.ok(!read('sysctl -w hw.memsize=0'));
});
test('desktop explicitly requested and approved with exclusive lock',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const m=new ExternalMcpManager(dir,{get:()=>undefined});
  const tags=['desktop:freefall'];
  m.saveConfigs([{name:'freefall',command:'ff',transport:'stdio',tags,allowedLanes:['chat','task'],useHostHome:true,enabled:true,lockKey:'device:mac'}]);
  const mount=(mcpTags,sideEffect=true,readOnly=false)=>taskResources({scopeId:'main',kind:'ops',sideEffect,capabilityCeiling:{readOnly},payloadJson:JSON.stringify({mcpTags})},m);
  assert.deepEqual(m.getServersForLane('chat',tags),[]);
  for(const r of [mount(),mount(tags,false),mount(tags,true,true)]) assert.deepEqual(r.servers,[]);
  assert.deepEqual(mount(tags).keys,['desktop:default','device:mac']);
  assert.equal(mount(tags).servers[0].env[0].value,os.homedir());
  const req={toolName:'desktop_mcp_mount',rawInput:{},options:[]};
  assert.equal(decideTaskPermission(req).decision,'ask');
  assert.equal(decideTaskPermission(req,{readOnly:true}).decision,'deny');
});

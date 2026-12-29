import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hostProcessGone} from '../dist/adapters/storage/goal-host-process-proof.js';
test('host process death proof never confuses PID reuse, unrelated host or unsupported namespace; same audited Mac reboot is recoverable',()=>{
  const a={platform:'darwin',boot:'A',namespace:'darwin:A',pid:123,start:'Mon Jan 1 00:00:00 2026',machine:'machineA'},b={...a,pid:456,start:'Mon Jan 1 01:00:00 2026'};
  assert.equal(hostProcessGone(a,b,()=>a.start,()=>false),false);
  assert.equal(hostProcessGone(a,b,()=>b.start,()=>false),true);
  assert.equal(hostProcessGone(a,b,()=>null,()=>true),true);
  assert.equal(hostProcessGone(a,{...b,boot:'B',namespace:'darwin:B'},()=>null,()=>false),true);
  assert.equal(hostProcessGone(a,{...b,boot:'B',namespace:'darwin:B',machine:'machineB'},()=>null,()=>true),false);
  const linux={...a,platform:'linux',namespace:'pid:[12]'};assert.equal(hostProcessGone(linux,{...linux,boot:'B'},()=>null,()=>true),false);
});

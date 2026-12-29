import {test} from 'node:test';
import assert from 'node:assert/strict';
import {encodeRelayFrame,RelayFrameDecoder} from '../dist/adapters/sandbox/goal-acp-relay-frame.js';
import {connectGoalAcpRelay} from '../dist/adapters/sandbox/goal-acp-host-relay.js';
import {startGoalAcpGuestRelay} from '../dist/adapters/sandbox/goal-acp-guest-relay.js';
test('binary relay preserves split and coalesced frames; rejects malformed headers, overflow, truncation',()=>{
  const expected=[{kind:1,id:0,body:Buffer.from('ACP')},{kind:2,id:1,body:Buffer.from('{}')},{kind:4,id:1,body:Buffer.alloc(0)}];
  const data=Buffer.concat(expected.map(encodeRelayFrame)),decoder=new RelayFrameDecoder(),actual=[];
  for(const b of data)actual.push(...decoder.push(Uint8Array.of(b)));
  decoder.finish();assert.deepEqual(actual,expected);
  const truncated=new RelayFrameDecoder();truncated.push(data.subarray(0,4));assert.throws(()=>truncated.finish(),/Truncated/);
  const invalid=Buffer.from(data);invalid[0]=0;assert.throws(()=>new RelayFrameDecoder().push(invalid),/protocol/);
  assert.throws(()=>encodeRelayFrame({kind:2,id:0,body:Buffer.from('{}')}),/Invalid/);
  assert.throws(()=>encodeRelayFrame({kind:3,id:1,body:Buffer.alloc(131073)}),/Invalid/);
});
test('host and guest relay exchange ACP and typed services; host cancels on scope loss',async()=>{
  const hostToGuest=new TransformStream(),guestToHost=new TransformStream();
  let stopped=0,active=true,guestMessage='';
  const guest=startGoalAcpGuestRelay(hostToGuest.readable,guestToHost.writable,async bytes=>{guestMessage+=Buffer.from(bytes).toString();},()=>{});
  const host=connectGoalAcpRelay({readable:guestToHost.readable,writable:hostToGuest.writable,exited:new Promise(()=>{}),cwd:'/work',mcpServers:[],authMethod:'',diagnostic:()=>'',stop:async()=>{stopped++;guest.close();}},
    {active:()=>active,model:async input=>({text:input.text}),mcp:async input=>({tool:input.tool})});
  const writer=host.writable.getWriter(),reader=host.readable.getReader();
  await writer.write(Buffer.from('request'));
  assert.equal(guestMessage,'request');
  const sending=guest.sendAcp(Buffer.from('response'));
  assert.equal(Buffer.from((await reader.read()).value).toString(),'response');
  await sending;
  const signal=new AbortController().signal;
  assert.deepEqual(await guest.service(2,{text:'model'},signal),{text:'model'});
  assert.deepEqual(await guest.service(3,{tool:'lookup'},signal),{tool:'lookup'});
  active=false;
  const rejected=guest.service(2,{text:'denied'},signal);
  await assert.rejects(rejected,/closed/);
  await host.stop();
  assert.equal(stopped,1);
});

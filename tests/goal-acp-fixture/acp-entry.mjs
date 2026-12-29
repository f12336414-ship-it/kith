import {createInterface} from 'node:readline';
import {PassThrough,Readable,Writable} from 'node:stream';
import {startGoalAcpGuestRelay} from './goal-acp-guest-relay.js';
import {existsSync,writeFileSync,readFileSync} from 'node:fs';
import {networkInterfaces} from 'node:os';
const stream=new PassThrough();
const relay=startGoalAcpGuestRelay(Readable.toWeb(process.stdin),Writable.toWeb(process.stdout),async bytes=>{stream.write(bytes);},()=>stream.end());
const send=x=>relay.sendAcp(Buffer.from(JSON.stringify({jsonrpc:'2.0',...x})+'\n'));
for await(const line of createInterface({input:stream})){
  const m=JSON.parse(line);
  if(m.id==null)continue;
  if(m.method==='initialize')await send({id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});
  else if(m.method==='session/new')await send({id:m.id,result:{sessionId:'isolated'}});
  else if(m.method==='session/prompt'){
    let readonly=false;
    try{writeFileSync('/opt/kith/should-not-write','bad');}catch(e){readonly=e.code==='EROFS'||e.code==='EACCES';}
    const result={uid:process.getuid(),readonly,network:Object.keys(networkInterfaces()),hostMount:existsSync('/var/run/docker.sock'),credential:!!process.env.GH_TOKEN,
      caps:readFileSync('/proc/self/status','utf8').match(/^CapEff:\s*(.*)$/m)?.[1]};
    const model=await relay.service(2,{messages:[{role:'user',content:'fixture'}]},AbortSignal.timeout(5000));
    const tool=await relay.service(3,{name:'fixture.read',arguments:{}},AbortSignal.timeout(5000));
    Object.assign(result,{model,tool});
    await send({method:'session/update',params:{sessionId:'isolated',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(result)}}}});
    await send({id:m.id,result:{stopReason:'end_turn'}});
  }else await send({id:m.id,error:{code:-32601,message:'unknown method'}});
}

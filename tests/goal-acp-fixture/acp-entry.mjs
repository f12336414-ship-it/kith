import {createInterface} from 'node:readline';
import {existsSync,writeFileSync,readFileSync} from 'node:fs';
import {networkInterfaces} from 'node:os';
const send=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}));
for await(const line of createInterface({input:process.stdin})){
  const m=JSON.parse(line);
  if(m.id==null)continue;
  if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});
  else if(m.method==='session/new')send({id:m.id,result:{sessionId:'isolated'}});
  else if(m.method==='session/prompt'){
    let readonly=false;
    try{writeFileSync('/opt/kith/should-not-write','bad');}catch(e){readonly=e.code==='EROFS'||e.code==='EACCES';}
    const result={uid:process.getuid(),readonly,network:Object.keys(networkInterfaces()),hostMount:existsSync('/var/run/docker.sock'),credential:!!process.env.GH_TOKEN,
      caps:readFileSync('/proc/self/status','utf8').match(/^CapEff:\s*(.*)$/m)?.[1]};
    send({method:'session/update',params:{sessionId:'isolated',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(result)}}}});
    send({id:m.id,result:{stopReason:'end_turn'}});
  }else send({id:m.id,error:{code:-32601,message:'unknown method'}});
}

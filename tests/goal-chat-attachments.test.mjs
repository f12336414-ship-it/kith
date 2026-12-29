import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createGoalRuntimeHost} from '../dist/wiring/goal-runtime-host.js';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {SqliteArtifactStore} from '../dist/adapters/storage/sqlite-artifacts.js';
import {GoalApiModel} from '../dist/adapters/engines/llm/goal-api-model.js';
import {GoalAcpProvider} from '../dist/adapters/engines/acp/goal-acp-provider.js';
import {CHAT_ATTACHMENT_LIMITS,validateChatAttachments} from '../dist/contracts/chat-attachment-policy.js';
const pin={connectionId:'fixture',version:1,name:'fixture',model:'fixture',source:'worker'};
const text={name:'notes.txt',mimeType:'text/plain',dataBase64:Buffer.from('private synthetic marker').toString('base64')};
const pic={name:'pixel.png',mimeType:'image/png',dataBase64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6U4Xf0AAAAASUVORK5CYII='};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(f,msg){for(let n=0;n<300;n++){if(f())return;await wait(25);}assert.fail(msg);}
test('attachment limits, one durable message, exact request replay and owner artifact identity survive real SQLite restart',t=>{
  const root=mkdtempSync(join(tmpdir(),'goal-attachments-')),file=join(root,'kith.db');let db,chat;
  const open=()=>{db?.close();db=new DatabaseSync(file);db.exec('PRAGMA foreign_keys=ON');chat=new SqliteGoalChat(db,new SqliteArtifactStore(file,join(root,'artifacts')));};
  open();t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const m=chat.submit('request1','fixture',1,[text,pic]);assert.equal(m.attachments.length,2);
  assert.deepEqual(chat.submit('request1','fixture',2,[text,pic]),m);
  assert.equal(chat.submit('request1','fixture',3,[pic]),null);
  assert.equal(chat.submit('request1','different',3,[text,pic]),null);
  assert.throws(()=>chat.submit('invalid','','4',[{...text,savedRelPath:'/etc/passwd'}]),/格式|无效/);
  assert.throws(()=>chat.submit('invalid','x',4,[{...pic,dataBase64:text.dataBase64}]),/实际文件格式/);
  assert.throws(()=>validateChatAttachments(Array(5).fill(text)));
  assert.throws(()=>validateChatAttachments([{...text,dataBase64:Buffer.alloc(CHAT_ATTACHMENT_LIMITS.maxFileBytes+1).toString('base64')}]));
  assert.equal(chat.history(100).length,1);assert.equal(db.prepare('SELECT count(*) n FROM goal_chat_attachments').get().n,2);
  open();assert.deepEqual(chat.history(100)[0],m);assert.deepEqual(chat.loadAttachments(m.id),[text,pic]);
  assert.equal(chat.attachment(m.attachments[0].id).data.toString(),'private synthetic marker');
  assert.equal(chat.attachment('00000000-0000-0000-0000-000000000000'),null);
});
test('actual Goal Main, planner, Worker inherit only their attached source, and later context uses exact historical text by ID', {timeout:20000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'goal-attachment-run-'));let host,seen=[],attachedId,priorGoal=false;
  t.after(async()=>{await host?.close();rmSync(root,{recursive:true,force:true});});
  const open=()=>createGoalRuntimeHost({workspace:root,intervalMs:40,model:()=>({pin,catalogRevision:1,capacity:2}),openModel:()=>({pin,async prompt(p,tools,l,s,files=[]){
    const data=files.map(f=>f.dataBase64);seen.push({p,data});
    let answer,calls=0;
    if(p.includes('You are Kith Main')){
      if(p.includes('"ownerMessage":"保存材料"')){assert.deepEqual(data,[text.dataBase64,pic.dataBase64]);answer={kind:'goal',title:'direct fixture',goalKind:'once',acceptance:['marker'],capabilities:['goal.compute']};}
      else if(p.includes('"ownerMessage":"处理上次文本材料"')){
        const tool=tools.find(t=>t.name==='read_chat_attachment');assert.ok(tool);const r=await tool.invoke({id:attachedId,offset:0},s);calls++;
        assert.equal(r.content,'private synthetic marker');assert.equal(data.length,0);priorGoal=true;
        answer={kind:'goal',title:'fixture',goalKind:'once',acceptance:['marker'],capabilities:['goal.compute']};
      }else assert.fail('unexpected Main prompt');
    }else if(p.includes('You are the Goal planner')){assert.deepEqual(data,priorGoal?[text.dataBase64]:[text.dataBase64,pic.dataBase64]);answer={tasks:[{key:'read',objective:'process material',acceptance:['marker'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}]};}
    else if(p.includes('Independently verify')){assert.equal(data.length,0);const v=JSON.parse(p.slice(p.lastIndexOf('\n')+1));answer={criteria:v.criteria.map((_,index)=>({index,passed:true,refs:[v.facts[0].ref],reason:'fixture'}))};}
    else if(p.includes('Owner Goal and current constraints')){assert.deepEqual(data,priorGoal?[text.dataBase64]:[text.dataBase64,pic.dataBase64]);answer='marker verified';}
    else assert.fail('unexpected fixture prompt');
    return {text:typeof answer==='string'?answer:JSON.stringify(answer),stopReason:'stop',toolCalls:calls,modelSteps:calls+1,inputTokens:10,outputTokens:5,durationMs:1};
  },stop:async()=>({confirmed:true,evidence:'fixture stopped'})})});
  host=open();host.start();const message=host.chat.submit('materials','保存材料',[text,pic]);attachedId=message.attachments[0].id;
  await until(()=>host.port.listRuns(5).filter(r=>r.state==='succeeded').length===1,'direct attached Goal did not complete');await host.close();
  host=open();host.start();host.chat.submit('continue','处理上次文本材料');
  await until(()=>host.port.listRuns(5).filter(r=>r.state==='succeeded').length===2,'historical attached Goal did not finish');
  assert.equal(host.chat.history(20).filter(m=>m.role==='user').length,2);assert.ok(seen.some(x=>x.p.includes('Owner Goal and current constraints')));
});
test('actual API adapter forwards text data and binary image to supported model protocol; ACP relay binary fails explicitly before transport',async t=>{
  const seen=[];t.mock.method(globalThis,'fetch',async(_url,init)=>{
    const b=JSON.parse(init.body);seen.push(b);return new Response('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const provider=new GoalApiModel(pin,{provider:'openai-compatible',baseUrl:'http://127.0.0.1:1/v1',model:'fixture'},'synthetic');
  const limits={steps:1,outputTokens:256,toolCalls:0},signal=AbortSignal.timeout(1000);
  try{
    await provider.prompt('Read attached data',[],limits,signal,[text,pic]);
    const request=JSON.stringify(seen[0].messages);
    assert.match(request,/private synthetic marker/);assert.match(request,/image_url|image\/png/);assert.ok(request.includes(pic.dataBase64));
  }finally{assert.ok((await provider.stop()).confirmed);}
  const acp=new GoalAcpProvider(pin,'fixture',()=>assert.fail('binary relay opened unexpectedly'),{baseUrl:'http://127.0.0.1:1/v1',key:'synthetic'},()=>true);
  await assert.rejects(acp.prompt('read attachment',[],limits,signal,[pic]),/ACP API 中转仅支持文本附件/);
});
import {GoalNativeAcpProvider} from '../dist/adapters/engines/acp/goal-native-acp-provider.js';
for(const supported of [false,true])test('native ACP honors declared image capability only, never submits a silently stripped attachment: '+supported,async()=>{
  let observed,stopped=false,out,buf='';const enc=new TextEncoder(),dec=new TextDecoder(),mode='permission-profile:kith_native';
  const readable=new ReadableStream({start(c){out=c;}});
  const send=m=>out.enqueue(enc.encode(JSON.stringify({jsonrpc:'2.0',...m})+'\n'));
  const writable=new WritableStream({write(chunk){buf+=dec.decode(chunk,{stream:true});for(let n;(n=buf.indexOf('\n'))!==-1;){
    const m=JSON.parse(buf.slice(0,n));buf=buf.slice(n+1);if(m.id===undefined)continue;
    if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentCapabilities:supported?{promptCapabilities:{image:true}}:{}}});
    else if(m.method==='session/new')send({id:m.id,result:{sessionId:'fixture',configOptions:[{id:'mode',name:'mode',category:'mode',type:'select',currentValue:mode,options:[{value:mode,name:'mode'}]},{id:'model',name:'model',category:'model',type:'select',currentValue:pin.model,options:[{value:pin.model,name:'model'}]}]}});
    else if(m.method==='session/prompt'){observed=m.params.prompt;send({method:'session/update',params:{sessionId:'fixture',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}});send({id:m.id,result:{stopReason:'end_turn'}});}
    else assert.fail(m.method);
  }}});
  const provider=new GoalNativeAcpProvider(pin,'fixture',()=>({open:async()=>({readable,writable,exited:new Promise(()=>{}),cwd:'/work',mcpServers:[],requiredMode:mode,authMethod:'',diagnostic:()=>'',stop:async()=>{if(!stopped){stopped=true;try{out.close();}catch{}}}})}),()=>true);
  try{
    const flight=provider.prompt('Read image',[],{steps:1,outputTokens:256,toolCalls:0},AbortSignal.timeout(2000),[pic]);
    if(supported){await flight;assert.equal(observed[1].type,'image');assert.equal(observed[1].data,pic.dataBase64);}
    else{await assert.rejects(flight,/ACP 客户端未声明/);assert.equal(observed,undefined);}
  }finally{assert.ok((await provider.stop()).confirmed);}
});

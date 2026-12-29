import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {Readable,Writable} from 'node:stream';
import {mkdtempSync,copyFileSync,readFileSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readArtifactOutput} from '../dist/contracts/goal-model-output.js';
import {GoalAcpProvider} from '../dist/adapters/engines/acp/goal-acp-provider.js';
import {connectGoalAcpRelay} from '../dist/adapters/sandbox/goal-acp-host-relay.js';
import {GoalAcpDockerSandbox} from '../dist/adapters/sandbox/goal-acp-docker-sandbox.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalResources} from '../dist/adapters/storage/sqlite-goal-resources.js';
import {SqliteGoalAcpResources} from '../dist/adapters/storage/sqlite-goal-acp-resources.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
const pin={connectionId:'fixture',name:'fixture',version:1,model:'upstream-fixture',source:'worker'};
async function fixture(t,structured){
  const seen=[];
  const server=http.createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const x of req)chunks.push(x);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(req.url,'/v1/chat/completions');assert.equal(req.headers.authorization,'Bearer synthetic-host-only');assert.equal(body.model,pin.model);
      seen.push(body);
      const completed=body.messages.some(m=>m.role==='tool'&&JSON.stringify(m.content).includes('fixture-evidence'));
      const tool=body.tools?.find(x=>x.function.name.includes('lookup'));
      const final=structured?'```json\n'+JSON.stringify({answer:'verified fixture-evidence',artifacts:{proof:'fixture-evidence'}})+'\n```':'verified fixture-evidence';
      const message=completed?{role:'assistant',content:final}:tool?{role:'assistant',content:structured?'I will check the fixture.':null,tool_calls:[{id:'call_one',type:'function',function:{name:tool.function.name,arguments:'{}'}}]}:{role:'assistant',content:'no gateway found'};
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'synthetic',object:'chat.completion',created:1,model:pin.model,choices:[{index:0,message,finish_reason:completed||!tool?'stop':'tool_calls'}],usage:{prompt_tokens:20,completion_tokens:5,total_tokens:25}}));
    }catch(e){res.writeHead(400).end(String(e));}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  return {seen,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'};
}
function localFactory(t){
  const dir=mkdtempSync(join(tmpdir(),'kith-real-cli-')),work=join(dir,'work'),home=join(dir,'home');
  mkdirSync(work);mkdirSync(home);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const name of ['goal-acp-guest-entry','goal-acp-guest-http','goal-acp-guest-relay','goal-acp-relay-frame','goal-acp-guest-tunnels'])copyFileSync('dist/adapters/sandbox/'+name+'.js',join(dir,name+'.mjs'));
  for(const name of ['goal-acp-guest-entry','goal-acp-guest-http','goal-acp-guest-relay','goal-acp-guest-tunnels']){
    const p=join(dir,name+'.mjs');
    writeFileSync(p,readFileSync(p,'utf8').replaceAll("./goal-acp-guest-http.js","./goal-acp-guest-http.mjs").replaceAll("./goal-acp-guest-relay.js","./goal-acp-guest-relay.mjs").replaceAll("./goal-acp-relay-frame.js","./goal-acp-relay-frame.mjs").replaceAll("./goal-acp-guest-tunnels.js","./goal-acp-guest-tunnels.mjs")
      .replaceAll('/usr/local/bin/opencode',resolve(process.env.KITH_GOAL_OPENCODE_BIN)).replaceAll('/home/kith',home).replaceAll("cwd: '/work'","cwd: "+JSON.stringify(work)));
  }
  return services=>({open:async()=>{
    const child=spawn(process.execPath,[join(dir,'goal-acp-guest-entry.mjs')],{cwd:work,stdio:['pipe','pipe','pipe']});
    const exited=new Promise(r=>child.on('exit',()=>r(Error('local test CLI exited'))));
    child.stderr.on('data',x=>console.error(String(x)));
    const transport=connectGoalAcpRelay({readable:Readable.toWeb(child.stdout),writable:Writable.toWeb(child.stdin),exited,cwd:work,mcpServers:[],authMethod:'',diagnostic:()=>'',stop:async()=>{child.kill();await exited;}},services);
    return {...transport,mcpServers:[{type:'http',name:'kith_goal_gateway',url:'http://127.0.0.1:18765/mcp',headers:[]}]};
  }});
}
function dockerFactory(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
  new SqliteGoalResources(db);
  const journal=new SqliteGoalAcpResources(db,()=>true),sandbox=new GoalAcpDockerSandbox(journal,undefined,()=>3);
  kernel.createGoal({id:'g',kind:'once',title:'g',objective:'g',acceptance:['proof'],constraints:[],authorizationRef:null,triggerSpec:null});
  kernel.registerWorker({id:'w',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:'s',version:'1'}],mcp:[]}},
    {skills:[{id:'s',version:'1',enabled:true,provides:['compute'],requiresMcp:[]}],mcp:[]},0);
  const run=kernel.trigger('g','once',[{key:'task',objective:'goal',acceptance:['proof'],capabilities:['compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1);
  const task=port.listTasks(run.id)[0],attempt=port.claim(task.id,2,100000).attempt;
  return {taskId:task.id,factory:services=>sandbox.factory(attempt,process.env.KITH_GOAL_OPENCODE_IMAGE.replace(/^sha256:/,''),services,true),verifyStop:()=>assert.equal(journal.outstanding().length,0)};
}
for(const structured of [false,true])test('actual pinned OpenCode ACP CLI uses only host model and managed MCP gateway: structured='+structured,{skip:!(process.env.KITH_GOAL_OPENCODE_BIN||process.env.KITH_GOAL_OPENCODE_IMAGE),timeout:90000},async t=>{
  const f=await fixture(t,structured),d=process.env.KITH_GOAL_OPENCODE_IMAGE?dockerFactory(t):{taskId:'fixture-task',factory:localFactory(t),verifyStop:()=>{}};
  const provider=new GoalAcpProvider(pin,d.taskId,d.factory,{baseUrl:f.baseUrl,key:'synthetic-host-only'},()=>true);
  let calls=0;
  const marker='Exact ACP source attachment fixture 918273';
  try{
    const result=await provider.prompt('Use lookup once, then return its verified evidence.',[{name:'lookup',description:'Read fixture',inputSchema:{type:'object',properties:{},additionalProperties:false},invoke:async()=>{calls++;return {data:'fixture-evidence'};}}],{steps:6,outputTokens:1024,toolCalls:2,...(structured?{outputFormat:'json-object'}:{})},AbortSignal.timeout(60000),[{name:'fixture-source.txt',mimeType:'text/plain',dataBase64:Buffer.from(marker).toString('base64')}]);
    assert.ok(f.seen.length>=2&&f.seen.every(body=>JSON.stringify(body.messages).includes(marker)),'actual ACP loop carries exact source attachment across tool continuation');
    if(structured)assert.equal(readArtifactOutput(result.text,['proof']).artifacts.proof,'fixture-evidence');
    assert.match(result.text,/verified fixture-evidence/);assert.equal(calls,1);
    assert.equal(result.toolCalls,1);assert.ok(f.seen.length>=2);assert.ok(f.seen.length<=6);
  }finally{const proof=await provider.stop();assert.equal(proof.confirmed,true);d.verifyStop();}
});

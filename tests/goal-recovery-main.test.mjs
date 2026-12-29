import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=20000){const end=Date.now()+ms;while(Date.now()<end){const v=await fn();if(v)return v;await wait(50);}throw Error('fixture timeout');}
for(const mode of ['api',...(process.env.KITH_GOAL_OPENCODE_IMAGE?['acp']:[])])test('reconstructed actual Main '+mode+' uses one Goal scheduler, artifact DAG, verifies, restarts and provisions temporary Worker',{timeout:mode==='acp'?150000:90000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'kith-recovery-main-')),workspace=join(root,'work'),home=join(root,'home');
  mkdirSync(join(workspace,'config'),{recursive:true});mkdirSync(home);
  const seen=[];
  const server=http.createServer(async(req,res)=>{
    const parts=[];for await(const c of req)parts.push(c);
    const body=JSON.parse(Buffer.concat(parts).toString()),raw=body.messages.at(-1).content,prompt=typeof raw==='string'?raw:JSON.stringify(raw);
    seen.push({prompt,body,path:req.url});
    let answer;
    if(prompt.includes('You are Kith Main'))answer=JSON.stringify({kind:'goal',title:'second',goalKind:'once',acceptance:['final 42'],capabilities:['goal.compute']});
    else if(prompt.includes('You are the Goal planner'))answer=JSON.stringify({tasks:[
      {key:'first',objective:'produce fixture',acceptance:['value 42'],capabilities:['goal.compute'],dependsOn:[],outputs:['value'],effectRisk:'read_only',maxAttempts:1},
      {key:'second',objective:'summarize fixture',acceptance:['final 42'],capabilities:['goal.compute'],dependsOn:['first'],inputs:[{taskKey:'first',artifactKey:'value'}],effectRisk:'read_only',maxAttempts:1}
    ]});
    else if(prompt.includes('Independently verify')){
      const data=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
      answer=JSON.stringify({criteria:data.criteria.map((_,index)=>({index,passed:true,refs:[data.facts[0].ref],reason:'actual fixture evidence'}))});
    }else if(prompt.includes('Return strict JSON'))answer=JSON.stringify({answer:'42',artifacts:{value:'synthetic upstream 42'}});
    else answer='final 42';
    // Some compatible models wrap every structured response. Exercise intake, plan, artifact and both verification layers.
    if(mode==='api'&&answer.startsWith('{'))answer='```json\r\n'+answer+'\r\n```';
    const base={id:'fixture-'+seen.length,object:'chat.completion.chunk',created:1,model:'fixture'};
    if(body.stream!==true){res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({...base,object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:answer},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14}}));return;}
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta:{role:'assistant',content:answer},finish_reason:null}]})+'\n\n');
    res.end('data: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14}})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const cfg={models:{revision:1,connections:[{id:'fixture',name:'fixture',version:1,maxTasks:2,models:['fixture'],verifiedAt:new Date().toISOString(),httpMcp:true,kind:'api',provider:'openai-compatible',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}],defaults:{task:{connectionId:'fixture',model:'fixture'},...(mode==='acp'?{chat:{connectionId:'fixture',model:'fixture'}}:{})},workstreams:{}},memoryService:{enabled:false}};
  writeFileSync(join(workspace,'config','settings.json'),JSON.stringify(cfg));
  let child,logs='';
  async function stop(){if(!child||child.exitCode!==null||child.signalCode!==null)return;const exit=new Promise(r=>child.once('exit',r));child.kill('SIGTERM');await Promise.race([exit,wait(4000)]);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}
  t.after(async()=>{await stop();server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});});
  async function start(explicit,imageEnabled=mode==='acp'){
    logs='';const env={...process.env,HOME:home,KITH_WORKSPACE_DIR:workspace,KITH_PORT:'0'};
    if(explicit)env.KITH_RUNTIME_MODE='goal';else delete env.KITH_RUNTIME_MODE;
    if(imageEnabled)env.KITH_GOAL_ACP_IMAGE_ID=process.env.KITH_GOAL_OPENCODE_IMAGE;else delete env.KITH_GOAL_ACP_IMAGE_ID;
    child=spawn(process.execPath,['dist/main.js'],{env,stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',c=>logs+=c);child.stderr.on('data',c=>logs+=c);
    return until(()=>{if(child.exitCode!==null)throw Error(logs);return /Goal runtime ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(logs)?.[1];},10000);
  }
  let base=await start(true);
  const sessions=new WebSessions(workspace,join(home,'.local','state','kith'));
  const unauthorized=await fetch(base+'/api/goal-runtime');
  assert.notEqual(unauthorized.status,200);
  const pair=await fetch(base+'/api/session/pair',{method:'POST',headers:{Origin:base,'content-type':'application/json'},body:JSON.stringify({code:sessions.issue()})});
  assert.equal(pair.status,200,await pair.clone().text());
  const cookie=pair.headers.get('set-cookie').split(';')[0];
  const request=(p,body)=>fetch(base+'/api/goal-runtime'+p,{method:body?'POST':'GET',headers:{Cookie:cookie,Origin:base,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const modelApi=(p,body,method=body?'POST':'GET')=>fetch(base+'/api/models'+p,{method,headers:{Cookie:cookie,Origin:base,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  let bridgeId;
  if(mode==='acp'){
    const catalog=await modelApi('').then(r=>r.json());
    assert.equal(catalog.acpApiBridge.state,'configured');
    const probe=await modelApi('/probe',{revision:catalog.revision,name:'Synthetic reviewed ACP relay',kind:'api',provider:'openai-compatible',model:'fixture',maxTasks:2,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',key:'synthetic-fixture-only',requiredTransport:'acp-api'}).then(r=>r.json());
    assert.equal(probe.ok,true,JSON.stringify(probe));assert.ok(probe.token);
    const saved=await modelApi('/connections',{token:probe.token}).then(r=>r.json());bridgeId=saved.id;assert.ok(bridgeId);
    const updated=await modelApi('').then(r=>r.json()),bridge=updated.connections.find(c=>c.id===bridgeId),choice={connectionId:bridgeId,model:'fixture'};
    assert.equal(bridge.requiredTransport,'acp-api');assert.equal(bridge.acpApiBridge.required,true);
    assert.equal((await modelApi('/routes',{revision:updated.revision,defaults:{chat:choice,task:choice},workstreams:{}},'PUT')).status,400);
    const assigned=await modelApi('/routes',{revision:updated.revision,defaults:{chat:{connectionId:'fixture',model:'fixture'},task:choice},workstreams:{}},'PUT');
    assert.equal(assigned.status,200,await assigned.clone().text());
  }
  const create=async title=>{
    const response=await request('/goals',{goal:{kind:'once',title,objective:'Compute and verify 42',acceptance:['final 42'],constraints:[],authorizationRef:null,triggerSpec:null,requiredCapabilities:['goal.compute']}});
    assert.equal(response.status,201,await response.clone().text());
    return (await response.json()).goalId;
  };
  let view;
  // With every coordinator and Worker physically isolated, one Run has six distinct Docker
  // launches, enforced placement checks and verified stops. Keep the old 20s stall bound for
  // every unchanged business stage, but allow a bounded total for an actively progressing DAG.
  async function waitForGoal(goalId,retired=false){
    let progress='',lastProgress=Date.now();
    const end=Date.now()+(mode==='acp'?60000:20000);
    while(Date.now()<end){
      view=await request('').then(r=>r.json());
      const run=view.runs.find(r=>r.goalId===goalId),occ=view.occurrences.find(o=>o.goalId===goalId);
      const temp=retired?view.workers.filter(w=>w.lifecycle==='temporary').length:0;
      if(run?.state==='succeeded'&&temp===0)return;
      const current=JSON.stringify([occ?.state,run?.state,run?.tasks.map(task=>[task.id,task.state,task.attempts.map(a=>[a.state,a.stopped])]),run?.verifications.map(v=>[v.subject,v.id,v.state]),temp]);
      if(current!==progress){progress=current;lastProgress=Date.now();}
      if(Date.now()-lastProgress>=20000)break;
      await wait(50);
    }
    throw Error(JSON.stringify({logs,view,calls:seen.map(s=>s.prompt.slice(0,120))}));
  }
  const first=await create('first');
  await waitForGoal(first);
  assert.ok(seen.some(x=>x.prompt.includes('Declared upstream evidence')&&x.prompt.includes('synthetic upstream 42')));
  if(mode==='api'){
    assert.ok(seen.filter(x=>!x.prompt.includes('You are Kith Main')).every(x=>!x.body.tools?.some(t=>!['read_goal_input','request_collaboration'].includes(t.function?.name))));
    assert.ok(seen.filter(x=>!x.prompt.includes('You are Kith Main')&&!x.prompt.includes('Owner Goal and current constraints:')).every(x=>!x.body.tools?.length));
  }else {
    assert.ok(seen.some(x=>x.body.stream===false));
    assert.equal(seen.filter(x=>x.prompt.includes('You are the Goal planner')).length,1,'the isolated planner must execute one business model request');
    assert.equal(seen.filter(x=>x.prompt.includes('Independently verify')).length,3,'each task and run verifier must execute exactly one business model request');
    assert.ok(seen.every(x=>!x.prompt.startsWith('Here is the first message of the conversation:')),'Kith, not the ACP guest, owns session title generation');
  }
  if(process.env.KITH_MAIN_BROWSER==='1'){
    const {chromium}=await import(process.env.KITH_PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({executablePath:process.env.KITH_TEST_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu']});
    try{
      const page=await browser.newPage({viewport:{width:1280,height:800}}),errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort());
      await page.goto(base+'/');
      await page.locator('#code').fill(sessions.issue());
      await Promise.all([page.waitForNavigation({waitUntil:'load'}),page.getByRole('button',{name:'配对并打开 Kith'}).click()]);
      await page.locator('#chat-panel').waitFor();
      await page.locator('#btn-open-settings').click();
      await page.getByRole('heading',{name:'模型与系统设置',exact:true}).waitFor();
      await page.locator('#settings-root [data-sec=engines]').waitFor();
      await page.locator('#btn-close-settings').click();
      await page.locator('[data-view=tasks]').click();
      await page.getByRole('button',{name:'执行记录',exact:true}).click();
      await page.getByText('业务目标已验收', {exact:false}).first().waitFor();
      await page.locator('[data-view=workers]').click();
      await page.getByText('综合执行',{exact:true}).first().waitFor();
      await page.locator('[data-view=memory]').click();
      await page.getByRole('heading',{name:'共同记忆',exact:true}).waitFor();
      await page.locator('#memory-search input').fill('fixture');
      await page.locator('#memory-search button').click();
      await page.getByText('原始对话',{exact:true}).waitFor();
      await page.locator('[data-view=growth]').click();
      await page.getByRole('heading',{name:'动态与成长',exact:true}).waitFor();
      await page.getByRole('heading',{name:'故障与恢复',exact:true}).waitFor();
      const cursor=await page.evaluate(async()=>{const snap=await fetch('/api/goal-runtime').then(r=>r.json());const events=await fetch('/api/goal-runtime/events?after=0').then(r=>r.json());return {seq:snap.eventSeq,latest:events.latest,count:events.events.length};});
      assert.ok(cursor.seq>0&&cursor.latest>=cursor.seq&&cursor.count>0);
      await page.setViewportSize({width:390,height:844});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2),false);
      assert.deepEqual(errors,[]);
    }finally{await browser.close();}
  }
  const db=new DatabaseSync(join(workspace,'kith.db'),{readOnly:true});
  assert.equal(db.prepare("SELECT COUNT(*) n FROM goal_artifacts WHERE state='accepted'").get().n,1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM goal_execution_resources WHERE execution_state<>'stopped'").get().n,0);
  if(mode==='acp'){
    assert.equal(db.prepare("SELECT COUNT(*) n FROM goal_acp_resources WHERE cleaned=1").get().n,2);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM goal_acp_resources WHERE cleaned=0").get().n,0);
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='tasks'").get().n,0);db.close();
  await stop();
  const prior=seen.length;base=await start(false);
  view=await request('').then(r=>r.json());assert.equal(view.runs[0].state,'succeeded');assert.equal(seen.length,prior);
  const permanent=view.workers.find(w=>w.id==='goal-compute');assert.ok(permanent);
  assert.equal((await request('/workers/goal-compute/retire',{revision:'stale'})).status,409);
  assert.equal((await request('/workers/goal-compute/retire',{revision:permanent.revision})).status,200);
  const marker='Exact owner attachment fixture 847391';
  const ownerMessage={requestId:'second-owner-message',text:'请再次计算合成资料并完成 final 42',attachments:[{name:'fixture.txt',mimeType:'text/plain',dataBase64:Buffer.from(marker).toString('base64')}]};
  assert.equal((await request('/chat',ownerMessage)).status,202);
  assert.equal((await request('/chat',ownerMessage)).status,202);
  const second=await until(async()=>{const snapshot=await request('').then(r=>r.json());return snapshot.goals.find(g=>g.title==='second')?.id;}).catch(async e=>{throw Error(JSON.stringify({error:e.message,logs,models:(await request('').then(r=>r.json())).models,chat:await request('/chat').then(r=>r.json()),calls:seen.map(s=>s.prompt.slice(0,120))}));});
  await waitForGoal(second,true);
  const run=view.runs.find(r=>r.goalId===second),ids=run.tasks.flatMap(t=>t.attempts.map(a=>a.workerId));
  assert.ok(ids.length===2&&ids.every(id=>id.startsWith('goal-temp:')));assert.equal(new Set(ids).size,1);
  assert.equal(view.workers.some(w=>w.id==='goal-compute'),false);
  assert.equal(view.goals.filter(g=>g.title==='second').length,1);
  const chat=await request('/chat').then(r=>r.json());
  assert.equal(chat.messages.filter(m=>m.role==='user'&&m.text.includes('再次')).length,1);
  assert.ok(chat.messages.some(m=>m.role==='assistant'&&m.text.includes('已登记目标')));
  assert.ok(seen.some(s=>s.prompt.includes('You are Kith Main')&&s.prompt.includes('请再次计算')));
  const secondCalls=seen.slice(prior);
  for(const role of ['You are Kith Main','You are the Goal planner','Owner Goal and current constraints:']){
    const calls=secondCalls.filter(x=>x.prompt.includes(role));
    assert.ok(calls.length&&calls.every(x=>x.prompt.includes(marker)),mode+' exact owner attachment at '+role);
  }
  assert.ok(secondCalls.filter(x=>x.prompt.includes('Independently verify')).every(x=>!x.prompt.includes(marker)),'verifiers only use persisted evidence');
  if(mode==='acp'){
    assert.equal(seen.filter(x=>x.prompt.includes('You are the Goal planner')).length,2);
    assert.equal(seen.filter(x=>x.prompt.includes('Independently verify')).length,6);
    assert.ok(seen.every(x=>!x.prompt.startsWith('Here is the first message of the conversation:')));
    await stop();
    const beforeMissingImage=seen.length;base=await start(true,false);
    const unavailable=await modelApi('').then(r=>r.json()),saved=unavailable.connections.find(c=>c.id===bridgeId);
    assert.equal(unavailable.acpApiBridge.state,'image_required');
    assert.equal(saved.requiredTransport,'acp-api');assert.equal(saved.goalSupported,false);
    assert.equal(unavailable.defaults.task.connectionId,bridgeId,'do not silently replace required bridge');
    const blocked=await modelApi('/probe',{revision:unavailable.revision,id:bridgeId,model:'fixture'}).then(r=>r.json());
    assert.equal(blocked.ok,false);assert.equal(blocked.token,undefined);
    const health=(await request('').then(r=>r.json())).models;
    assert.equal(health.task.configured,false);assert.equal(health.task.blocked,true);
    assert.equal(seen.length,beforeMissingImage,'missing image must not issue a direct model request');
  }

});

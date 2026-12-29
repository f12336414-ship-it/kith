import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {GoalMcpPool,goalMcpEndpointDigest} from '../dist/adapters/capabilities/goal-mcp-pool.js';
import {writeReviewDigest} from '../dist/adapters/capabilities/goal-mcp-write.js';
import {bindGoalTool} from '../dist/runtime/goal-tool-boundary.js';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
test('real MCP write requires exact reviewed target, host action ID and independent receipt; reconcile never repeats write',async t=>{
  const root=mkdtempSync(join(tmpdir(),'kith-mcp-write-'));mkdirSync(join(root,'config'));
  const target='account:fixture-csdn',receipts=new Map(),trace=[];
  let writes=0,reads=0,unavailable=false,wrong=false,credential='fixture',delayList;
  const write={name:'publish',inputSchema:{type:'object',properties:{account:{type:'string',maxLength:128},text:{type:'string',maxLength:10000},actionId:{type:'string',maxLength:128}},required:['account','text','actionId'],additionalProperties:false}};
  const verify={name:'verify_publish',inputSchema:{type:'object',properties:{actionId:{type:'string',maxLength:128},target:{type:'string',maxLength:128},argumentDigest:{type:'string',maxLength:64}},required:['actionId','target','argumentDigest'],additionalProperties:false}};
  const srv=http.createServer(async(req,res)=>{
    if(req.headers.authorization!==credential){res.writeHead(401).end();return;}
    const mcp=new Server({name:'fixture-write',version:'1'},{capabilities:{tools:{}}});
    mcp.setRequestHandler(ListToolsRequestSchema,async()=>{if(delayList)await delayList();return {tools:[write,verify]};});
    mcp.setRequestHandler(CallToolRequestSchema,async req=>{
      const x=req.params.arguments;trace.push(req.params.name);
      if(req.params.name==='publish'){
        writes++;const id=x.actionId;
        if(!receipts.has(id))receipts.set(id,{status:'confirmed',actionId:id,target:x.account,argumentDigest:digest({account:x.account,text:x.text}),externalId:'fixture-post-'+id});
        // Acknowledgement by itself (even success) is not accepted as evidence.
        return {content:[{type:'text',text:'posted successfully'}]};
      }
      reads++;
      if(unavailable)return {isError:true,content:[{type:'text',text:'read unavailable'}]};
      const exact=receipts.get(x.actionId);
      return {content:[{type:'text',text:'receipt lookup'}],structuredContent:exact?(wrong?{...exact,target:'account:other'}:exact):{status:'not_found'}};
    });
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
    res.on('close',()=>{void transport.close();void mcp.close();});
    await mcp.connect(transport);await transport.handleRequest(req,res);
  });
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  t.after(()=>{srv.closeAllConnections();rmSync(root,{recursive:true,force:true});return new Promise(r=>srv.close(r));});
  const c={name:'social-fixture',transport:'http',url:'http://127.0.0.1:'+srv.address().port+'/mcp',allowedLanes:['task'],tags:[],riskLevel:'low',enabled:true,headerSecrets:{Authorization:'FIXTURE'}};
  const rule={service:c.name,reviewedEndpointDigest:goalMcpEndpointDigest(c),tool:write.name,verifierTool:verify.name,capability:'csdn.publish',targetArgument:'account',targets:[target],reviewedDigest:''};
  rule.reviewedDigest=writeReviewDigest(c,rule,write,verify);
  writeFileSync(join(root,'config','mcp.json'),JSON.stringify({servers:[c]}));
  writeFileSync(join(root,'config','goal-mcp.json'),JSON.stringify({writeTools:[rule]}));
  let secret=credential;
  const pool=new GoalMcpPool(root,()=>secret);await pool.refresh();
  const entry=pool.snapshot()[0],tool=entry.tools[0],args={text:'synthetic post',account:target},signal=AbortSignal.timeout(15000);
  assert.equal(entry.tools.length,1,'verification tool is never exposed to model');assert.equal(Object.hasOwn(tool.inputSchema.properties,'actionId'),false);
  assert.equal(tool.classify({...args,actionId:'attacker'}),null);assert.equal(tool.classify({...args,account:'account:other'}),null);
  assert.equal(tool.classify(args).operation.argumentDigest,tool.classify({account:target,text:args.text}).operation.argumentDigest);
  assert.equal(tool.classify(args).operation.risk,'high');
  const context={attemptId:'a',taskId:'t',leaseToken:'l',actionId:'action-001'};
  await assert.rejects(tool.call(args,signal,()=>false,context));await assert.rejects(tool.call(args,signal,()=>true));assert.equal(writes,0);
  const result=await tool.call(args,signal,()=>true,context);
  assert.equal((await tool.verifyEffect(args,result,signal)).state,'confirmed');assert.deepEqual(trace,['publish','verify_publish']);assert.equal(writes,1);
  assert.equal((await tool.verifyEffect(args,{success:true},signal)).state,'unknown');
  // The platform accepted the second post; its independent read is down.
  unavailable=true;
  let settled;
  const model=bindGoalTool(tool,{id:'attempt',leaseToken:'token',taskId:'task'},'grant',{authorize:()=>({admitted:true,reason:'automatic',actionId:'action-002'}),active:()=>true,now:()=>1,settle:(_id,_attempt,proof)=>{settled=proof;return true;},read:()=>null,pending:()=>assert.fail(),sanitize:x=>x});
  assert.equal((await model.invoke({...args,text:'second synthetic post'},signal)).status,'unknown');assert.equal(settled.state,'unknown');assert.equal(writes,2);
  const operation=tool.classify({...args,text:'second synthetic post'}).operation;
  unavailable=false;wrong=true;
  assert.equal((await tool.reconcileEffect(operation,'action-002',signal,()=>true)).state,'unknown');assert.equal(writes,2);
  wrong=false;
  assert.equal((await tool.reconcileEffect(operation,'action-002',signal,()=>true)).state,'confirmed');assert.equal(writes,2);
  assert.equal((await tool.reconcileEffect({...operation,argumentDigest:'0'.repeat(64)},'action-002',signal,()=>true)).state,'unknown');assert.equal(writes,2);assert.ok(reads>=5);
  let release,entered,allowed=true;
  const waiting=new Promise(r=>{entered=r;}),before=reads;
  delayList=()=>{entered();return new Promise(r=>{release=r;});};
  const pending=tool.reconcileEffect(operation,'action-002',signal,()=>allowed);
  await waiting;allowed=false;release();
  assert.equal((await pending).state,'unknown');assert.equal(reads,before,'revocation while reloading metadata must prevent the verifier tool call');assert.equal(writes,2);
  delayList=undefined;
  writeFileSync(join(root,'config','goal-mcp.json'),JSON.stringify({writeTools:[]}));
  await assert.rejects(tool.call(args,signal,()=>true,{...context,actionId:'action-003'}));assert.equal(writes,2);
  await pool.refresh();assert.equal(pool.snapshot().length,0);
});

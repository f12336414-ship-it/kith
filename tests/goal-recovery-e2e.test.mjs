import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate} from 'node:timers/promises';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalScheduling} from '../dist/adapters/storage/sqlite-goal-scheduling.js';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalRuntimeScheduler} from '../dist/runtime/goal-runtime-scheduler.js';
import {GoalModelOutputError} from '../dist/contracts/goal-model-output.js';
import {GoalModelCoordinator,GoalUpstreamProviderError} from '../dist/runtime/goal-model-coordinator.js';
import {GoalExecutionSupervisor} from '../dist/runtime/goal-execution-supervisor.js';
import {GoalMainChat} from '../dist/runtime/goal-main-chat.js';
import {bindGoalTool,createToolProgressTracker,filterToolsForRecovery} from '../dist/runtime/goal-tool-boundary.js';
import {buildRepairContextText,visibleTaskReceipts} from '../dist/runtime/goal-task-resume-context.js';
import {COMMON_WORKER_PROCEDURES,createGoalWorkerCatalog} from '../dist/wiring/goal-worker-catalog.js';
import {GoalNativeAcpProvider} from '../dist/adapters/engines/acp/goal-native-acp-provider.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {computeEvidenceProgressFingerprint,evaluateRunDisplayStatus,evaluateTaskDisplayStatus} from '../dist/domain/goals/goal-recovery-policy.js';
import {workerLimitsForRecovery} from '../dist/contracts/goal-budget.js';

const testPin={connectionId:'fixture',version:1,name:'fixture',model:'test',source:'worker'};
const sha256=s=>createHash('sha256').update(s).digest('hex');

function makeInMemoryRecoveryHarness(taskSpec,options={}){
  let seq=0,now=1000;
  const tasks=new Map(),attempts=new Map(),history=[],recoveryRecords=[],verificationRows=new Map();
  const run={
    id:'run-1',goalId:'goal-1',goalRevision:1,triggerKey:'k1',
    definition:{id:'goal-1',kind:'once',title:'Recovery Test',objective:'Collect and summarize',acceptance:['proof'],constraints:[],authorizationRef:null,requiredCapabilities:taskSpec.capabilities,triggerSpec:null},
    state:'active',mode:'running',controlRevision:1,acceptedEvidence:null,
  };
  const task={
    ...taskSpec,id:'task-1',runId:run.id,state:'verifying',blocker:null,acceptedEvidence:null,
    attemptCount:1,failedAttempts:0,recoveryCount:0,recoveryMode:null,repairFeedback:null,
    repairCapabilities:null,repairIssues:null,progressFingerprint:null,lastRecoveryKey:null,
  };
  const attempt={
    id:'att-1',taskId:task.id,workerId:'w1',workerRevision:'r1',number:1,
    leaseToken:'tok-1',leaseUntil:999999,state:'ended',stopEvidence:'stopped-1',
    observation:'draft-1',effectResolution:null,plannedStop:false,checkpointId:null,
  };
  tasks.set(task.id,task);
  attempts.set(task.id,[attempt]);
  let hasCommitted=options.hasCommitted??true;
  let effectState={hasConfirmed:options.hasConfirmed??false,hasUnknown:options.hasUnknown??false};
  let evidenceSnap=options.evidenceSnap??{receiptDigests:['d1'],browserStatuses:['CONTENT_READY'],artifactDigests:[]};

  const port={
    listGoals:()=>[],listRuns:()=>[run],getRun:id=>id===run.id?run:null,
    listTasks:()=>[tasks.get(task.id)],attempts:id=>attempts.get(id)??[],
    expireLeases:()=>0,reconcileApprovals:()=>0,reconcileWorkers:()=>0,pendingStops:()=>[],
    hasCommittedRunOutputs:()=>hasCommitted,hasCommittedOutputs:()=>hasCommitted,
    acceptTask:(taskId,_attId,ev)=>{
      const cur=tasks.get(taskId);
      if(!cur||cur.state!=='verifying')return false;
      tasks.set(taskId,reduceGoalTask(cur,{type:'accepted',evidence:ev}));
      verificationRows.set(`task:${taskId}`,{subject:'task',id:taskId,state:'verified',reason:'verified'});
      return true;
    },
    acceptRun:()=>{run.state='succeeded';return true;},
    interrupt:()=>true,confirmStopped:()=>true,
    claim:(taskId)=>{
      const cur=tasks.get(taskId);
      if(!cur||cur.state!=='ready')return null;
      const updated=reduceGoalTask(cur,{type:'claimed'});
      tasks.set(taskId,updated);
      const a={id:`att-${updated.attemptCount}`,taskId,workerId:'w1',workerRevision:'r1',number:updated.attemptCount,leaseToken:`tok-${updated.attemptCount}`,leaseUntil:999999,state:'running',stopEvidence:null,observation:null,effectResolution:null,plannedStop:false,checkpointId:null};
      attempts.get(taskId).push(a);
      return {task:updated,attempt:a,worker:{id:'w1',revision:'r1',readOnly:true,capabilities:{available:cur.capabilities,bindings:{skills:[],mcp:[]}},lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1}};
    },
    observe:(attId,_tok,text)=>{
      const list=attempts.get(task.id),a=list.find(x=>x.id===attId);
      if(!a)return false;
      a.observation=text;a.state='ended';hasCommitted=true;
      tasks.set(task.id,reduceGoalTask(tasks.get(task.id),{type:'observed'}));
      return true;
    },
    finishStop:(attId)=>{
      const a=attempts.get(task.id).find(x=>x.id===attId);
      if(a)a.stopEvidence=`stopped-${a.number}`;
    },
  };
  const store={
    cursor:()=>null,advanceCursor:()=>true,claimPlan:()=>null,settlePlan:()=>false,blockedPlans:()=>[],
    wakePlan:()=>false,wakeProviderWaits:()=>0,
    runnableTasks:()=>{const cur=tasks.get(task.id);return cur.state==='ready'?[{taskId:cur.id,runId:run.id}]:[];},
    claimVerification:(subject)=>{
      if(subject!=='task')return null;
      const cur=tasks.get(task.id),existing=verificationRows.get(`task:${cur.id}`);
      if(cur.state!=='verifying'||existing&&existing.state!=='retry_wait')return null;
      const token=`vtok-${++seq}`,att=attempts.get(cur.id).at(-1);
      verificationRows.set(`task:${cur.id}`,{subject:'task',id:cur.id,state:'checking',reason:null,token,attemptId:att.id});
      return {subject:'task',id:cur.id,runId:run.id,attemptId:att.id,token};
    },
    settleVerification:(c,accepted,reason)=>{
      verificationRows.set(`${c.subject}:${c.id}`,{subject:c.subject,id:c.id,state:accepted?'verified':'blocked',reason});
      return true;
    },
    recordVerificationDecision:(c,decision)=>{
      verificationRows.set(`${c.subject}:${c.id}`,{subject:c.subject,id:c.id,state:decision.verdict==='accepted'?'verified':'blocked',reason:decision.summary,verdict:decision.verdict,decision});
      history.push({claim:c,decision});
      return true;
    },
    verificationStatus:()=>[...verificationRows.values()],
    wakeVerification:(s,id)=>{
      const row=verificationRows.get(`${s}:${id}`);
      if(!row||row.state!=='blocked')return false;
      row.state='retry_wait';
      return true;
    },
  };
  const requestRecovery=(req,atMs)=>{
    if(recoveryRecords.some(r=>r.taskId===req.taskId&&r.requestKey===req.requestKey)){
      return {admitted:false,reason:'duplicate_request'};
    }
    const cur=tasks.get(req.taskId);
    const snap=evidenceSnap;
    const missingIds=[...new Set(req.issues.flatMap(i=>i.missingEvidence.map(m=>m.id)))].sort();
    const progressFingerprint=computeEvidenceProgressFingerprint({
      receiptDigests:snap.receiptDigests,
      browserStatuses:snap.browserStatuses,
      artifactDigests:snap.artifactDigests,
      issueCodes:req.issues.map(i=>i.code),
      missingIds,
    });
    if(req.mode==='reconcile_effect'){
      tasks.set(cur.id,reduceGoalTask(cur,{type:'reconcile_requested'}));
      verificationRows.delete(`task:${cur.id}`);
    }else if(req.mode==='human_review'){
      tasks.set(cur.id,reduceGoalTask(cur,{type:'human_review_required'}));
    }else if(req.mode==='collect_evidence'||req.mode==='revise_output'){
      if(effectState.hasUnknown)return {admitted:false,reason:'effect_unknown_requires_reconciliation'};
      const next=reduceGoalTask(cur,{
        type:'recovery_requested',mode:req.mode,count:(cur.recoveryCount??0)+1,
        feedback:req.feedback??req.reason,capabilities:req.allowedCapabilities??[],
        issues:req.issues,progressFingerprint,requestKey:req.requestKey,
      });
      tasks.set(cur.id,next);
      verificationRows.delete(`task:${cur.id}`);
    }
    const record={id:`rec-${++seq}`,taskId:req.taskId,fromAttemptId:req.expectedAttemptId,toAttemptId:null,mode:req.mode,source:req.source??'auto',requestKey:req.requestKey,issues:req.issues,reason:req.reason,progressFingerprint,state:'dispatched',createdAt:atMs};
    recoveryRecords.push(record);
    return {admitted:true,reason:'recovery_dispatched',record};
  };
  return {
    port,store,requestRecovery,history,recoveryRecords,verificationRows,
    getTask:()=>tasks.get(task.id),
    setEffect:e=>{effectState=e;},
    getEffect:()=>effectState,
    setEvidenceSnap:s=>{evidenceSnap=s;},
    getEvidenceSnap:()=>evidenceSnap,
    setHasCommitted:v=>{hasCommitted=v;},
    now:()=>now++,
  };
}

test('missing screenshot triggers auto collect_evidence (read-only caps, 8-call limit), succeeds, and unlocks downstream',async()=>{
  const h=makeInMemoryRecoveryHarness({
    key:'read',objective:'Read page and screenshot',acceptance:['text','screenshot'],
    capabilities:['browser.read','browser.screenshot'],dependsOn:[],effectRisk:'read_only',maxAttempts:1,maxRecoveryRounds:2,
  });
  let verifyRound=0;
  let capturedRepairLimits=null,capturedRepairCaps=null;
  const scheduler=new GoalRuntimeScheduler({
    port:h.port,store:h.store,now:h.now,
    plan:async()=>null,
    taskEffectSummary:()=>h.getEffect(),
    taskEvidenceSnapshot:()=>h.getEvidenceSnap(),
    authorizedReadCapabilities:()=>['browser.read','browser.screenshot'],
    requestRecovery:h.requestRecovery,
    execute:async(claim)=>{
      capturedRepairLimits=workerLimitsForRecovery(claim.task.recoveryMode);
      capturedRepairCaps=claim.task.repairCapabilities;
      assert.equal(claim.task.recoveryMode,'collect_evidence');
      h.setEvidenceSnap({receiptDigests:['d1','shot-1'],browserStatuses:['CONTENT_READY'],artifactDigests:[]});
      h.port.observe(claim.attempt.id,claim.attempt.leaseToken,'collected text and screenshot',h.now());
      h.port.finishStop(claim.attempt.id);
    },
    verify:async()=>{
      verifyRound++;
      if(verifyRound===1){
        return {
          evidence:null,reason:'missing screenshot',
          decision:{
            verdict:'rejected',summary:'missing screenshot',
            issues:[{criterionId:'1',code:'missing_evidence',description:'screenshot missing',evidenceRefs:[],missingEvidence:[{id:'req:shot',kind:'screenshot',label:'Page screenshot',required:true,capability:'browser.screenshot'}]}],
          },
        };
      }
      return {evidence:'[{"index":0,"passed":true,"refs":["read:shot-1"],"reason":"ok"}]',decision:{verdict:'accepted',summary:'ok',issues:[]}};
    },
  });
  await scheduler.tick();await setImmediate();
  assert.equal(h.recoveryRecords.length,1);
  assert.equal(h.recoveryRecords[0].mode,'collect_evidence');
  assert.deepEqual(h.recoveryRecords[0].allowedCapabilities??h.getTask().repairCapabilities,['browser.read','browser.screenshot']);
  await scheduler.tick();await setImmediate();
  assert.equal(capturedRepairLimits.toolCalls,8);
  assert.equal(capturedRepairLimits.reservedToolCalls,2);
  assert.deepEqual(capturedRepairCaps,['browser.read','browser.screenshot']);
  await scheduler.tick();await setImmediate();
  assert.equal(h.getTask().state,'succeeded');
  assert.equal(h.history.length,1);
  await scheduler.dispose();
});

test('quality_insufficient and declared_output_uncommitted trigger revise_output with zero external tools',async()=>{
  const h=makeInMemoryRecoveryHarness({
    key:'write',objective:'Draft report',acceptance:['complete report'],
    capabilities:['goal.compute','csdn.save_draft'],dependsOn:[],effectRisk:'possible_write',maxAttempts:1,outputs:['report'],maxRecoveryRounds:2,
  },{hasCommitted:false,hasConfirmed:true,hasUnknown:false});
  const writeTool={name:'csdn_save_draft',verifyEffect:async()=>({state:'confirmed',evidenceRef:'ev'})};
  const readTool={name:'browser_read_x'};
  let executedTools=null,verifyRound=0;
  const scheduler=new GoalRuntimeScheduler({
    port:h.port,store:h.store,now:h.now,
    plan:async()=>null,
    taskEffectSummary:()=>h.getEffect(),
    taskEvidenceSnapshot:()=>h.getEvidenceSnap(),
    authorizedReadCapabilities:()=>['goal.compute'],
    requestRecovery:h.requestRecovery,
    execute:async(claim)=>{
      executedTools=filterToolsForRecovery([writeTool,readTool],{
        recoveryMode:claim.task.recoveryMode,hasExternalEffects:true,
        repairCapabilities:claim.task.repairCapabilities,capabilitiesOf:()=>['browser.read'],
      });
      assert.equal(workerLimitsForRecovery(claim.task.recoveryMode).toolCalls,0);
      h.port.observe(claim.attempt.id,claim.attempt.leaseToken,JSON.stringify({answer:'fixed',artifacts:{report:'full body'}}),h.now());
      h.port.finishStop(claim.attempt.id);
    },
    verify:async()=>{
      verifyRound++;
      if(verifyRound===1){
        return {
          evidence:null,reason:'too shallow',
          decision:{verdict:'rejected',summary:'too shallow',issues:[{criterionId:'0',code:'quality_insufficient',description:'needs deeper analysis',evidenceRefs:[],missingEvidence:[]}]},
        };
      }
      return {evidence:'accepted-report',decision:{verdict:'accepted',summary:'ok',issues:[]}};
    },
  });
  // Tick 1: declared_output_uncommitted -> structured incomplete_output -> auto revise_output!
  await scheduler.tick();await setImmediate();
  assert.equal(h.history[0].decision.issues[0].code,'incomplete_output');
  assert.equal(h.recoveryRecords[0].mode,'revise_output');
  // Tick 2: execute revise_output with zero external tools
  await scheduler.tick();await setImmediate();
  assert.deepEqual(executedTools,[]);
  // Tick 3: quality_insufficient -> 2nd revise_output (confirmed write still stripped!)
  await scheduler.tick();await setImmediate();
  assert.equal(h.recoveryRecords[1].mode,'revise_output');
  await scheduler.tick();await setImmediate();
  assert.deepEqual(executedTools,[]);
  await scheduler.tick();await setImmediate();
  assert.equal(h.getTask().state,'succeeded');
  await scheduler.dispose();
});

test('filterToolsForRecovery strips write tools after external effects and on collect_evidence',()=>{
  const writeTool={name:'csdn_publish',verifyEffect:async()=>({state:'confirmed',evidenceRef:'x'})};
  const readTool={name:'browser_read_x'};
  const shotTool={name:'browser_screenshot_x'};
  const caps={csdn_publish:['csdn.publish'],browser_read_x:['browser.read'],browser_screenshot_x:['browser.screenshot']};
  const of=t=>caps[t.name];
  assert.deepEqual(filterToolsForRecovery([writeTool,readTool,shotTool],{recoveryMode:null,hasExternalEffects:true,capabilitiesOf:of}).map(t=>t.name),['browser_read_x','browser_screenshot_x']);
  assert.deepEqual(filterToolsForRecovery([writeTool,readTool,shotTool],{recoveryMode:'collect_evidence',hasExternalEffects:false,repairCapabilities:['browser.screenshot'],capabilitiesOf:of}).map(t=>t.name),['browser_screenshot_x']);
  assert.deepEqual(filterToolsForRecovery([writeTool,readTool,shotTool],{recoveryMode:'revise_output',hasExternalEffects:true,repairCapabilities:[],capabilitiesOf:of}),[]);
});

test('unknown external effect forces reconcile_effect + kickReconcile and never replays write',async()=>{
  const h=makeInMemoryRecoveryHarness({
    key:'pub',objective:'Publish',acceptance:['receipt'],
    capabilities:['csdn.publish'],dependsOn:[],effectRisk:'possible_write',maxAttempts:1,maxRecoveryRounds:2,
  },{hasConfirmed:false,hasUnknown:true});
  let reconcileKicks=0,executeCalls=0;
  const scheduler=new GoalRuntimeScheduler({
    port:h.port,store:h.store,now:h.now,
    plan:async()=>null,
    taskEffectSummary:()=>h.getEffect(),
    taskEvidenceSnapshot:()=>h.getEvidenceSnap(),
    requestRecovery:h.requestRecovery,
    kickReconcile:()=>{reconcileKicks++;},
    execute:async()=>{executeCalls++;},
    verify:async()=>({
      evidence:null,reason:'unknown write',
      decision:{verdict:'rejected',summary:'unknown write',issues:[{criterionId:'0',code:'effect_unknown',description:'publish outcome unknown',evidenceRefs:[],missingEvidence:[]}]},
    }),
  });
  await scheduler.tick();await setImmediate();
  assert.equal(executeCalls,0);
  assert.ok(reconcileKicks>=1);
  assert.equal(h.getTask().state,'waiting');
  assert.equal(h.getTask().blocker,'effect_unverified');
  assert.equal(h.recoveryRecords[0].mode,'reconcile_effect');
  await scheduler.dispose();
});

test('repeated no-progress recovery escalates to human_review',async()=>{
  const h=makeInMemoryRecoveryHarness({
    key:'read',objective:'Read',acceptance:['shot'],
    capabilities:['browser.read','browser.screenshot'],dependsOn:[],effectRisk:'read_only',maxAttempts:1,maxRecoveryRounds:2,
  });
  const decision={
    verdict:'rejected',summary:'still missing screenshot',
    issues:[{criterionId:'0',code:'missing_evidence',description:'no shot',evidenceRefs:[],missingEvidence:[{id:'req:shot',kind:'screenshot',label:'Shot',required:true,capability:'browser.screenshot'}]}],
  };
  const scheduler=new GoalRuntimeScheduler({
    port:h.port,store:h.store,now:h.now,
    plan:async()=>null,
    taskEffectSummary:()=>h.getEffect(),
    taskEvidenceSnapshot:()=>h.getEvidenceSnap(),
    authorizedReadCapabilities:()=>['browser.read','browser.screenshot'],
    requestRecovery:h.requestRecovery,
    execute:async(claim)=>{
      // Intentionally make NO progress (identical evidence snapshot!)
      h.port.observe(claim.attempt.id,claim.attempt.leaseToken,'still no shot',h.now());
      h.port.finishStop(claim.attempt.id);
    },
    verify:async()=>({evidence:null,reason:'still missing screenshot',decision}),
  });
  await scheduler.tick();await setImmediate();
  assert.equal(h.recoveryRecords[0].mode,'collect_evidence');
  await scheduler.tick();await setImmediate();
  await scheduler.tick();await setImmediate();
  assert.equal(h.recoveryRecords[1].mode,'human_review');
  assert.equal(h.getTask().state,'waiting');
  assert.equal(h.getTask().blocker,'human_review');
  await scheduler.dispose();
});

test('budget reserve gate blocks redundant read when screenshot is missing and repeat identical read warns',async()=>{
  let readCalls=0,shotCalls=0;
  const tracker=createToolProgressTracker({
    requirements:[
      {id:'req:read',kind:'read_receipt',label:'Page text',required:true,capability:'browser.read'},
      {id:'req:shot',kind:'screenshot',label:'Page screenshot',required:true,capability:'browser.screenshot'},
    ],
    maxCalls:6,reservedCalls:4,
  });
  const readTool=tracker.wrap({
    name:'browser_read_x',description:'read',inputSchema:{},
    invoke:async()=>{readCalls++;return {status:'completed',result:JSON.stringify({status:'CONTENT_READY',text:'same body',contentDigest:'abc123'})};},
  },{capabilities:['browser.read'],isWrite:false});
  const shotTool=tracker.wrap({
    name:'browser_screenshot_x',description:'shot',inputSchema:{},
    invoke:async()=>{shotCalls++;return {status:'completed',result:JSON.stringify({artifactId:'a1',mimeType:'image/jpeg'})};},
  },{capabilities:['browser.screenshot'],isWrite:false});

  const first=await readTool.invoke({url:'https://example.com/a'},new AbortController().signal);
  assert.equal(first.status,'completed');
  assert.equal(first.progressWarning,undefined);
  assert.ok(first.evidenceProgress.includes('证据完成度 1/2'));
  assert.ok(first.evidenceProgress.includes('剩余工具调用 5 次'));

  const second=await readTool.invoke({url:'https://example.com/a'},new AbortController().signal);
  assert.equal(second.status,'completed');
  assert.match(second.progressWarning,/连续 2 次读取返回相同内容/);

  // Remaining calls = 4 <= reservedCalls (4); browser.read is NOT missing while browser.screenshot IS missing -> blocked!
  const blocked=await readTool.invoke({url:'https://example.com/b'},new AbortController().signal);
  assert.equal(blocked.status,'reserved_budget');
  assert.equal(readCalls,2);
  assert.ok(blocked.message.includes('Page screenshot'));

  // browser.screenshot IS missing -> allowed inside reserved budget!
  const shot=await shotTool.invoke({url:'https://example.com/a'},new AbortController().signal);
  assert.equal(shot.status,'completed');
  assert.equal(shotCalls,1);
  assert.ok(shot.evidenceProgress.includes('证据完成度 2/2'));
});

test('bindGoalTool enforces independent screenshot auth and records separate browser.screenshot receipt with metadata',async()=>{
  const attempt={id:'att-1',taskId:'t1',workerId:'w1',workerRevision:'r1',number:1,leaseToken:'tok',leaseUntil:99999,state:'running',stopEvidence:null,observation:null,effectResolution:null,plannedStop:false,checkpointId:null};
  const makeTool=(captureContextOut)=>({
    name:'browser_read_demo',description:'read',inputSchema:{},binding:{id:'browser-profile:default',version:'v1'},
    classify:args=>({logicalActionKey:'read:'+args.url,operation:{adapterId:'browser-profile:default',capability:'browser.read',target:args.url,argumentDigest:'a'.repeat(64),risk:'low',effect:'read',verified:true,systemBoundary:'permitted'}}),
    call:async(_args,_sig,_confirm,ctx)=>{
      captureContextOut.ctx=ctx;
      const allowed=ctx.canCaptureScreenshot('https://example.com/page');
      if(!allowed)return {status:'CONTENT_READY',url:'https://example.com/page',text:'ok',observedAt:5555,screenshot:null,screenshotDenied:true};
      const shotReceipt=ctx.onScreenshotCaptured({target:'https://example.com/page',artifactId:'art-1',mimeType:'image/jpeg',at:6666});
      return {status:'CONTENT_READY',url:'https://example.com/page',text:'ok',observedAt:5555,screenshot:shotReceipt?{artifactId:'art-1',mimeType:'image/jpeg',target:'https://example.com/page'}:null,screenshotDenied:!shotReceipt};
    },
  });

  // Unauthorized screenshot -> screenshotDenied: true, only browser.read receipt recorded
  const deniedReads=[],deniedOut={};
  const deniedTool=bindGoalTool(makeTool(deniedOut),attempt,'grant-1',{
    authorize:()=>({admitted:true,reason:'ok'}),active:()=>true,authorizeScreenshot:()=>false,
    settle:()=>true,read:r=>{deniedReads.push(r);return `r-${deniedReads.length}`;},pending:()=>{},sanitize:s=>s,now:()=>7000,
  });
  const deniedRes=await deniedTool.invoke({url:'https://example.com/page',captureScreenshot:true},new AbortController().signal);
  assert.equal(deniedRes.status,'completed');
  assert.equal(JSON.parse(deniedRes.result).screenshotDenied,true);
  assert.deepEqual(deniedReads.map(r=>r.capability),['browser.read']);
  assert.equal(deniedReads[0].browserStatus,'CONTENT_READY');
  assert.equal(deniedReads[0].observedAt,5555);
  assert.equal(deniedReads[0].contentDigest,sha256(deniedRes.result));

  // Authorized screenshot -> separate browser.screenshot receipt + browser.read receipt
  const okReads=[],okOut={};
  const okTool=bindGoalTool(makeTool(okOut),attempt,'grant-1',{
    authorize:()=>({admitted:true,reason:'ok'}),active:()=>true,authorizeScreenshot:()=>true,
    settle:()=>true,read:r=>{okReads.push(r);return `r-${okReads.length}`;},pending:()=>{},sanitize:s=>s,now:()=>7000,
  });
  const okRes=await okTool.invoke({url:'https://example.com/page',captureScreenshot:true},new AbortController().signal);
  assert.equal(okRes.status,'completed');
  assert.deepEqual(okReads.map(r=>r.capability),['browser.screenshot','browser.read']);
  assert.equal(okReads[0].observedAt,6666);
  assert.equal(okReads[0].risk,'low');
  assert.equal(JSON.parse(okReads[0].result).artifactId,'art-1');
  assert.equal(okReads[1].browserStatus,'CONTENT_READY');
});

test('GoalModelCoordinator keeps 13KB read_receipt untruncated, marks >16KB truncation, and runs LOGIN_REQUIRED / stale_evidence / hard-gate checks',async()=>{
  const run={id:'r1',goalId:'g1',goalRevision:1,triggerKey:'k1',definition:{id:'g1',kind:'once',title:'t',objective:'o',acceptance:['ok'],constraints:[],authorizationRef:null,triggerSpec:null}};
  const claim={subject:'task',id:'t1',runId:'r1',attemptId:'a1',token:'tok'};

  // 13KB read_receipt not truncated
  const marker13k='MARKER_AT_13000';
  const body13k='a'.repeat(13000)+marker13k;
  let capturedPrompt='';
  const c13=new GoalModelCoordinator({
    candidates:()=>[],
    evidence:()=>({criteria:['has marker'],requiredCapabilities:['browser.read'],requiresWrite:false,facts:[{ref:'read:13k',kind:'read_receipt',capability:'browser.read',text:body13k}]}),
    model:()=>({pin:testPin,stop:async()=>({confirmed:true,evidence:'ok'}),prompt:async p=>{
      capturedPrompt=p;
      return {stopReason:'stop',toolCalls:0,text:JSON.stringify({verdict:'accepted',summary:'ok',issues:[],criteria:[{index:0,passed:true,refs:['read:13k'],reason:'found marker'}]})};
    }}),
  });
  const r13=await c13.verifyDetailed({claim,run,signal:AbortSignal.timeout(5000)});
  assert.ok(r13.evidence);
  assert.ok(capturedPrompt.includes(marker13k));

  // >16KB read_receipt carries explicit truncation marker & truncated:true
  const body18k='b'.repeat(18500);
  let captured18k=null;
  const c18=new GoalModelCoordinator({
    candidates:()=>[],
    evidence:()=>({criteria:['ok'],requiredCapabilities:['browser.read'],requiresWrite:false,facts:[{ref:'read:18k',kind:'read_receipt',capability:'browser.read',text:body18k}]}),
    model:()=>({pin:testPin,stop:async()=>({confirmed:true,evidence:'ok'}),prompt:async p=>{
      captured18k=JSON.parse(p.slice(p.lastIndexOf('\n')+1));
      return {stopReason:'stop',toolCalls:0,text:JSON.stringify({verdict:'accepted',summary:'ok',issues:[],criteria:[{index:0,passed:true,refs:['read:18k'],reason:'ok'}]})};
    }}),
  });
  await c18.verifyDetailed({claim,run,signal:AbortSignal.timeout(5000)});
  assert.equal(captured18k.facts[0].truncated,true);
  assert.match(captured18k.facts[0].text,/\.\.\.\[truncated from 18500 chars\]$/);

  // LOGIN_REQUIRED -> access_required without LLM call
  const cLogin=new GoalModelCoordinator({
    candidates:()=>[],
    model:()=>assert.fail('must not call verifier LLM on LOGIN_REQUIRED'),
    evidence:()=>({criteria:['read ok'],requiredCapabilities:['browser.read'],requiresWrite:false,facts:[{ref:'read:l',kind:'read_receipt',capability:'browser.read',browserStatus:'LOGIN_REQUIRED',text:'login page'}]}),
  });
  const rLogin=await cLogin.verifyDetailed({claim,run,signal:AbortSignal.timeout(5000)});
  assert.equal(rLogin.evidence,null);
  assert.equal(rLogin.decision.issues[0].code,'access_required');

  // stale_evidence on same_business_day without LLM call
  const yesterdayMs=Date.UTC(2026,11,28,2,0,0);
  const cStale=new GoalModelCoordinator({
    candidates:()=>[],
    model:()=>assert.fail('must not call verifier LLM on stale_evidence'),
    evidence:()=>({
      criteria:['fresh read'],requiredCapabilities:['browser.read'],requiresWrite:false,
      businessDate:'2026-12-30',timeZone:'UTC',
      evidenceRequirements:[{id:'req:fresh',kind:'read_receipt',label:'Today read',required:true,capability:'browser.read',freshness:'same_business_day'}],
      facts:[{ref:'read:old',kind:'read_receipt',capability:'browser.read',observedAt:yesterdayMs,text:'old'}],
    }),
  });
  const rStale=await cStale.verifyDetailed({claim,run,signal:AbortSignal.timeout(5000)});
  assert.equal(rStale.evidence,null);
  assert.equal(rStale.decision.issues[0].code,'stale_evidence');

  // Model claims accepted without citing required receipt -> downgraded to rejected + missing_evidence
  const cDowngrade=new GoalModelCoordinator({
    candidates:()=>[],
    evidence:()=>({
      criteria:['ok'],requiredCapabilities:['browser.read'],requiresWrite:false,
      facts:[{ref:'obs:1',kind:'observation',text:'claimed'},{ref:'read:1',kind:'read_receipt',capability:'browser.read',text:'real'}],
    }),
    model:()=>({pin:testPin,stop:async()=>({confirmed:true,evidence:'ok'}),prompt:async()=>({
      stopReason:'stop',toolCalls:0,
      text:JSON.stringify({verdict:'accepted',summary:'looks good',issues:[],criteria:[{index:0,passed:true,refs:['obs:1'],reason:'ok'}]}),
    })}),
  });
  const rDown=await cDowngrade.verifyDetailed({claim,run,signal:AbortSignal.timeout(5000)});
  assert.equal(rDown.evidence,null);
  assert.equal(rDown.decision.verdict,'rejected');
  assert.equal(rDown.decision.issues[0].code,'missing_evidence');
});

test('GoalExecutionSupervisor uses recovery limits, adds preflight section, and avoids bloating recordTurn',async()=>{
  const observedTurns=[];
  let seenPrompt='',seenLimits=null;
  const port={
    renew:()=>true,executionScopeValid:()=>true,interrupt:()=>true,
    observe:()=>true,confirmStopped:()=>true,
  };
  const supervisor=new GoalExecutionSupervisor({
    port,now:()=>Date.UTC(2026,11,30,4,0,0),
    prepare:async()=>({
      provider:{
        pin:testPin,
        stop:async()=>({confirmed:true,evidence:'stopped'}),
        prompt:async(prompt,_tools,limits)=>{seenPrompt=prompt;seenLimits=limits;return {text:'done',stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:1,outputTokens:1,durationMs:1};},
      },
      tools:[],inputContext:'HUGE_INPUT_CONTEXT_'.repeat(50),preflight:'✗ Page screenshot (browser.screenshot)',
      stop:async()=>({confirmed:true,evidence:'stopped'}),
      recordTurn:(p,a)=>observedTurns.push({p,a}),
    }),
  });
  await supervisor.execute({
    task:{
      id:'t1',runId:'r1',key:'k1',objective:'Collect missing shot',acceptance:['shot'],capabilities:['browser.screenshot'],
      dependsOn:[],effectRisk:'read_only',maxAttempts:1,state:'running',blocker:null,acceptedEvidence:null,attemptCount:2,failedAttempts:0,
      recoveryMode:'collect_evidence',repairFeedback:'Need screenshot',repairIssues:[{criterionId:'0',code:'missing_evidence',description:'missing shot',evidenceRefs:[],missingEvidence:[]}],
    },
    attempt:{id:'a2',taskId:'t1',workerId:'w1',workerRevision:'r1',number:2,leaseToken:'tok',leaseUntil:99999,state:'running',stopEvidence:null,observation:null,effectResolution:null,plannedStop:false,checkpointId:null},
    worker:{id:'w1',revision:'r1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,capabilities:{available:['browser.screenshot'],bindings:{skills:[],mcp:[]}}},
  },new AbortController().signal);
  assert.equal(seenLimits.toolCalls,8);
  assert.equal(seenLimits.reservedToolCalls,2);
  assert.ok(seenPrompt.includes('[Pre-flight] Business date:'));
  assert.ok(seenPrompt.includes('Bounded repair attempt (collect_evidence:'));
  assert.ok(seenPrompt.includes('Need screenshot'));
  assert.ok(observedTurns.length===1);
  assert.ok(!observedTurns[0].p.includes('HUGE_INPUT_CONTEXT_'));
});

test('GoalMainChat reuses evaluateRunDisplayStatus and evaluateTaskDisplayStatus in goalSummary and get_goal_result',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chatStore=new SqliteGoalChat(db);
  const store=new SqliteGoalScheduling(db);
  kernel.createGoal({id:'g1',kind:'once',title:'Demo Goal',objective:'do work',acceptance:['ok'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null});
  const skill={id:'s',version:'1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
  kernel.registerWorker({id:'w1',revision:'1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:'s',version:'1'}],mcp:[]}},{skills:[skill],mcp:[]},0);
  const run=kernel.trigger('g1','initial',[{key:'t1',objective:'work',acceptance:['ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}],1);
  const task=port.listTasks(run.id)[0];
  const claim=port.claim(task.id,2,30000);
  port.observe(claim.attempt.id,claim.attempt.leaseToken,'obs',3);
  port.confirmStopped(claim.attempt.id,'stopped',4);

  const mockedVer={subject:'task',id:task.id,state:'blocked',reason:'missing shot',decision:{verdict:'rejected',summary:'missing shot',issues:[{criterionId:'0',code:'missing_evidence',description:'shot absent',evidenceRefs:[],missingEvidence:[{id:'req:s',kind:'screenshot',label:'Page screenshot',required:true}]}]}};
  let toolResult=null,summaryGoals=null;
  const chat=new GoalMainChat({
    chat:chatStore,port,now:()=>5,sanitize:s=>s,knownCapabilities:()=>['goal.compute'],
    createGoal:g=>kernel.createGoal(g),
    verifications:()=>[mockedVer],
    model:()=>({
      pin:testPin,stop:async()=>({confirmed:true,evidence:'ok'}),
      prompt:async(prompt,tools)=>{
        summaryGoals=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)).goals;
        const tool=tools.find(x=>x.name==='get_goal_result');
        toolResult=await tool.invoke({runId:run.id},new AbortController().signal);
        return {text:JSON.stringify({kind:'reply',text:'checked'}),stopReason:'stop',modelSteps:1,toolCalls:1,inputTokens:1,outputTokens:1,durationMs:1};
      },
    }),
  });
  await chat.ask('req-status','status?',5000);
  const displayVer={state:mockedVer.state,reason:mockedVer.reason,verdict:mockedVer.decision.verdict,issues:mockedVer.decision.issues};
  const expectedRun=evaluateRunDisplayStatus(run,port.listTasks(run.id),new Map([[task.id,displayVer]]));
  const expectedTask=evaluateTaskDisplayStatus(port.listTasks(run.id)[0],displayVer);
  assert.equal(expectedTask.code,'pending_action');
  assert.equal(expectedRun.code,'pending_action');
  assert.equal(summaryGoals[0].latestRun.displayStatus,expectedRun.code);
  assert.equal(summaryGoals[0].latestRun.displayLabel,expectedRun.label);
  assert.equal(toolResult.displayStatus,expectedRun.code);
  assert.equal(toolResult.tasks[0].displayStatus,expectedTask.code);
  assert.deepEqual(toolResult.tasks[0].missingEvidence,['Page screenshot']);
  await chat.dispose();
});

test('GoalWorkerCatalog attaches COMMON_WORKER_PROCEDURES to all blueprints including composite workers',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
  const goal={id:'g',kind:'once',title:'t',objective:'o',acceptance:['ok'],constraints:[],authorizationRef:'a',requiredCapabilities:['goal.compute','svc.read'],triggerSpec:null};
  kernel.createGoal(goal);
  port.installOwnerAuthorization({id:'a',revision:1,goalId:'g',goalRevision:1,validFrom:0,validUntil:1000,revokedAt:null,rules:[{id:'r1',capability:'svc.read',target:'svc://item',maxRisk:'low',mode:'automatic'}]});
  const fakeTool=(name,id)=>({name,description:'',inputSchema:{},binding:{id,version:'1'},classify:()=>null,call:async()=>({})});
  const catalog=createGoalWorkerCatalog({
    model:()=>({pin:testPin,catalogRevision:1,capacity:1}),
    mcpPool:()=>[{manifest:{id:'svc1',version:'1',health:'available',tools:[{name:'t_read',provides:['svc.read']}]},tools:[fakeTool('t_read','svc1')]}],
    blueprints:()=>[],
  },{port,kernel,skills:{register:()=>{},usable:()=>false,profile:()=>null},pool:{scan:()=>[]},browserReader:{groupTools:(_k,_ps)=>[fakeTool('br','bp'),fakeTool('bs','bp')]},now:()=>1});
  catalog.refresh();
  assert.ok(catalog.current().every(b=>b.procedures?.includes(COMMON_WORKER_PROCEDURES)));
  const b=catalog.choose(goal,1,{effectRisk:'read_only',capabilities:['goal.compute','svc.read']});
  assert.ok(b?.id.startsWith('composite:'));
  assert.ok(b?.procedures?.includes(COMMON_WORKER_PROCEDURES));
});

test('buildRepairContextText and visibleTaskReceipts preserve repair fidelity and drafts',()=>{
  const base={id:'r1',attempt:1,capability:'browser.read',bindingId:'b',bindingVersion:'1',target:'https://example.com',argumentDigest:'a'.repeat(64),risk:'low',observedAt:1,content:'x'.repeat(13000)};
  const root={id:'root',goalId:'g',goalRevision:1,revision:1,validFrom:0,validUntil:100,revokedAt:null,rules:[{id:'r',capability:'browser.read',target:'https://example.com',maxRisk:'low',mode:'automatic'}]};
  assert.equal(visibleTaskReceipts([base],['browser.read'],root,10)[0].content.length,6000);
  assert.equal(visibleTaskReceipts([base],['browser.read'],root,10)[0].truncated,true);
  assert.equal(visibleTaskReceipts([base],['browser.read'],root,10,{maxReceipts:12,maxCharsPerReceipt:16000})[0].content.length,13000);
  const text=buildRepairContextText({
    recoveryMode:'revise_output',repairFeedback:'expand summary',
    repairIssues:[{criterionId:'0',code:'quality_insufficient',description:'too short',evidenceRefs:[],missingEvidence:[]}],
    evidenceRequirements:[{id:'req:1',kind:'screenshot',label:'Shot',required:true,capability:'browser.screenshot'}],
    collectedRequirementIds:[],
    priorStagedArtifacts:[{attemptId:'a1',attemptNumber:1,artifactKey:'draft',content:'full draft text',digest:'d1'}],
  });
  assert.ok(text.includes('zero external tools'));
  assert.ok(text.includes('read_prior_artifact'));
  assert.ok(text.includes('✗ Shot [browser.screenshot]'));
});

test('GoalNativeAcpProvider mentions reservedToolCalls in boundaryNotice when > 0',async()=>{
  const enc=new TextEncoder(),dec=new TextDecoder(),mode='permission-profile:kith_native';
  let out,buffer='',stopped=false,seenPrompt='';
  const readable=new ReadableStream({start(c){out=c;}});
  const send=o=>{if(!stopped)try{out.enqueue(enc.encode(JSON.stringify(o)+'\n'));}catch{}};
  const writable=new WritableStream({
    write(bytes){
      buffer+=dec.decode(bytes,{stream:true});
      for(let end;(end=buffer.indexOf('\n'))!==-1;){
        const m=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
        if(m.id===undefined)continue;
        if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});
        else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'s',configOptions:[{id:'mode',name:'Mode',category:'mode',type:'select',currentValue:mode,options:[{value:mode,name:mode}]},{id:'model',name:'Model',category:'model',type:'select',currentValue:'test',options:[{value:'test',name:'test'}]}]}});
        else if(m.method==='session/prompt'){
          seenPrompt=m.params.prompt.map(b=>b.text??'').join('\n');
          send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}});
          send({jsonrpc:'2.0',id:m.id,result:{stopReason:'end_turn'}});
        }
      }
    },
  });
  const provider=new GoalNativeAcpProvider(testPin,'t-res',()=>({open:async()=>({readable,writable,exited:new Promise(()=>{}),requiredMode:mode,cwd:'/work',mcpServers:[],authMethod:'',diagnostic:()=>'',stop:async()=>{if(!stopped){stopped=true;try{out.close();}catch{}}}})}),()=>true);
  try{
    await provider.prompt('go',[{name:'browser_read_x',description:'r',inputSchema:{type:'object',properties:{}},invoke:async()=>({})},{name:'browser_screenshot_x',description:'s',inputSchema:{type:'object',properties:{}},invoke:async()=>({})}],{steps:8,outputTokens:4096,toolCalls:24,reservedToolCalls:4},new AbortController().signal);
    assert.ok(seenPrompt.includes('budget of at most 24 gateway tool calls'));
    assert.ok(seenPrompt.includes('reserving the last 4 calls'));
  }finally{await provider.stop();}
});

test('Zero-usage upstream provider replies are classified and redacted instead of mislabeled as format errors',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),store=new SqliteGoalScheduling(db);
  const def={id:'g-up',kind:'once',title:'Upstream test',objective:'check',acceptance:['ok'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null};
  kernel.createGoal(def);port.enqueue('g-up','once','manual',1);
  const mkSession=(reply)=>({
    pin:testPin,
    prompt:async()=>({text:reply.text,stopReason:'end_turn',toolCalls:0,inputTokens:reply.inTok,outputTokens:reply.outTok}),
    stop:async()=>({confirmed:true,evidence:'ok'}),
  });
  let currentReply={text:'Rate limit exceeded 429 for key sk-secret-12345',inTok:null,outTok:null};
  const coordinator=new GoalModelCoordinator({
    model:()=>mkSession(currentReply),
    candidates:()=>[{capabilities:['goal.compute'],readOnly:true}],
    evidence:()=>({subject:'task',id:'t1',objective:'check',criteria:['ok'],requiredCapabilities:[],requiresWrite:false,facts:[{ref:'obs:1',kind:'observation',text:'done'}]}),
    sanitize:s=>s.replace(/sk-[a-z0-9-]+/gi,'[REDACTED]'),
  });
  const errors=[];
  const scheduler=new GoalRuntimeScheduler({
    port,store,now:()=>10,onError:e=>errors.push(e),
    plan:i=>coordinator.plan(i),
    execute:async()=>{},
    verify:i=>coordinator.verifyDetailed(i),
  });
  try{
    await scheduler.tick();await setImmediate();
    assert.equal(store.blockedPlans(5)[0]?.reason,'goal_provider_quota_or_transient');
    assert.ok(errors.some(e=>e.startsWith('goal_provider_quota_or_transient:GoalUpstreamProviderError:')&&e.includes('[REDACTED]')&&!e.includes('sk-secret-12345')));

    // Zero-usage non-matching prose keeps GoalModelOutputError with redacted no_usage_preview
    currentReply={text:'Something unusual happened with token sk-secret-99999',inTok:null,outTok:null};
    await assert.rejects(
      ()=>coordinator.plan({occurrence:{goalId:'g-up',goalRevision:1,key:'k2',triggerId:'manual',at:1,state:'planning',reason:null},definition:def,signal:new AbortController().signal}),
      e=>e instanceof GoalModelOutputError&&e.message.includes('no_usage_preview=Something unusual happened with token [REDACTED]')&&!e.message.includes('sk-secret-99999'),
    );

    // Real-usage non-JSON stays GoalModelOutputError WITHOUT leaking prose preview
    currentReply={text:'Sure, here is a long non-json plan explanation',inTok:120,outTok:30};
    await assert.rejects(
      ()=>coordinator.plan({occurrence:{goalId:'g-up',goalRevision:1,key:'k3',triggerId:'manual',at:1,state:'planning',reason:null},definition:def,signal:new AbortController().signal}),
      e=>e instanceof GoalModelOutputError&&!e.message.includes('no_usage_preview'),
    );

    // Verifier zero-usage quota error settles as inconclusive goal_provider_quota_or_transient
    const run=port.startRun('g-up','once',[{key:'t1',objective:'check',acceptance:['ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}],11);
    const task=port.listTasks(run.id)[0];
    const skill={id:'s',version:'v',enabled:true,provides:['goal.compute'],requiresMcp:[]};
    kernel.registerWorker({id:'w',revision:'v',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:'s',version:'v'}],mcp:[]}},{skills:[skill],mcp:[]},11);
    const claim=port.claim(task.id,12,30000);
    assert.ok(claim);
    assert.ok(port.observe(claim.attempt.id,claim.attempt.leaseToken,'done',13));
    assert.ok(port.confirmStopped(claim.attempt.id,'stopped',14));
    currentReply={text:'429 Too Many Requests: model quota exhausted',inTok:null,outTok:null};
    const vScheduler=new GoalRuntimeScheduler({
      port,store,now:()=>20,onError:e=>errors.push(e),
      plan:async()=>null,execute:async()=>{},
      verify:i=>coordinator.verifyDetailed(i),
    });
    try{
      await vScheduler.tick();await setImmediate();
      const vs=store.verificationStatus(run.id).find(v=>v.subject==='task');
      assert.equal(vs?.reason,'goal_provider_quota_or_transient');
      assert.equal(store.verificationHistory(run.id).at(-1)?.verdict,'inconclusive');
    }finally{await vScheduler.dispose();}
  }finally{await scheduler.dispose();}
  assert.ok(new GoalUpstreamProviderError('x') instanceof Error);
});

test('Planner and verifier prompts advertise every evidenceRequirement kind and freshness enum value',async()=>{
  const seenPrompts=[];
  const coordinator=new GoalModelCoordinator({
    model:()=>({
      pin:testPin,
      prompt:async(prompt)=>{
        seenPrompts.push(prompt);
        if(prompt.includes('You are the Goal planner')){
          return {text:JSON.stringify({tasks:[{key:'t1',objective:'check',acceptance:['ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2,evidenceRequirements:[{id:'ev1',kind:'text_report',label:'report',required:true,freshness:'same_business_day'}]}]}),stopReason:'end_turn',toolCalls:0,inputTokens:10,outputTokens:10};
        }
        return {text:JSON.stringify({verdict:'accepted',summary:'ok',issues:[],criteria:[{index:0,passed:true,refs:['obs:1'],reason:'ok'}]}),stopReason:'end_turn',toolCalls:0,inputTokens:10,outputTokens:10};
      },
      stop:async()=>({confirmed:true,evidence:'ok'}),
    }),
    candidates:()=>[{capabilities:['goal.compute'],readOnly:true}],
    evidence:()=>({subject:'task',id:'t1',objective:'check',criteria:['ok'],requiredCapabilities:[],requiresWrite:false,facts:[{ref:'obs:1',kind:'observation',text:'done'}]}),
  });
  const def={id:'g-en',kind:'once',title:'Enum check',objective:'check',acceptance:['ok'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null};
  const plan=await coordinator.plan({occurrence:{goalId:'g-en',goalRevision:1,key:'k1',triggerId:'manual',at:1,state:'planning',reason:null},definition:def,signal:new AbortController().signal});
  assert.equal(plan?.length,1);
  await coordinator.verifyDetailed({claim:{subject:'task',id:'t1',runId:'r1',attemptId:'a1',token:'tok',leaseUntil:999},run:{id:'r1',goalId:'g-en',goalRevision:1,triggerKey:'k1',definition:def,state:'active',mode:'running',controlRevision:1,acceptedEvidence:null},signal:new AbortController().signal});
  assert.equal(seenPrompts.length,2);
  for(const p of seenPrompts){
    for(const kind of ['structured_data','screenshot','link_list','text_report','action_receipt','read_receipt','custom'])assert.ok(p.includes(kind),`missing kind ${kind}`);
    for(const freshness of ['any','same_business_day','current_attempt'])assert.ok(p.includes(freshness),`missing freshness ${freshness}`);
    assert.ok(p.includes('observedAt'),`prompt missing host observedAt contract`);
  }
  assert.match(seenPrompts[0],/Do NOT demand unobservable remote-server fields/);
  assert.match(seenPrompts[1],/do NOT reject solely for lacking a separate remote platform server-side write timestamp/);
});

test('GoalModelCoordinator.plan auto-wires all declared outputs of dependsOn upstream tasks into downstream inputs',async()=>{
  const coordinator=new GoalModelCoordinator({
    model:()=>({
      pin:testPin,
      prompt:async()=>({
        text:JSON.stringify({tasks:[
          {key:'compose',objective:'write',acceptance:['ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2,outputs:['article_package','article_markdown']},
          {key:'publish',objective:'pub',acceptance:['ok'],capabilities:['goal.compute'],dependsOn:['compose'],effectRisk:'read_only',maxAttempts:2,inputs:[{taskKey:'compose',artifactKey:'article_package'}],outputs:['publish_receipt']},
        ]}),
        stopReason:'end_turn',toolCalls:0,inputTokens:10,outputTokens:10,
      }),
      stop:async()=>({confirmed:true,evidence:'ok'}),
    }),
    candidates:()=>[{capabilities:['goal.compute'],readOnly:true}],
    evidence:()=>null,
  });
  const def={id:'g-wire',kind:'once',title:'Auto-wire',objective:'compose and publish',acceptance:['ok'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null};
  const plan=await coordinator.plan({occurrence:{goalId:'g-wire',goalRevision:1,key:'k1',triggerId:'manual',at:1,state:'planning',reason:null},definition:def,signal:new AbortController().signal});
  assert.equal(plan?.length,2);
  assert.deepEqual(plan[1].inputs,[
    {taskKey:'compose',artifactKey:'article_package'},
    {taskKey:'compose',artifactKey:'article_markdown'},
  ]);
});

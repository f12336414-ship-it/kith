import {test} from 'node:test';
import assert from 'node:assert/strict';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {
  availableRecoveryActions,
  computeEvidenceProgressFingerprint,
  deriveEvidenceRequirements,
  evaluateRunDisplayStatus,
  evaluateTaskDisplayStatus,
  formatBusinessDate,
  hasMeaningfulRecoveryProgress,
  resolveRecoveryPolicy,
} from '../dist/domain/goals/goal-recovery-policy.js';
import {
  COLLECT_EVIDENCE_TOOL_LIMIT,
  MAX_AUTO_RECOVERY_ROUNDS,
  NO_PROGRESS_REPEAT_READ_LIMIT,
  REQUIRED_EVIDENCE_TOOL_RESERVE,
  REVISE_OUTPUT_TOOL_LIMIT,
  WORKER_MODEL_LIMITS,
  workerLimitsForRecovery,
} from '../dist/contracts/goal-budget.js';
import {plannerOutput,readGoalModelOutput,verifierDecisionOutput,verifierOutput} from '../dist/domain/goals/goal-model-output.js';
import {validateGoalPlan} from '../dist/domain/goals/goal-plan.js';

const task=(over={})=>({
  id:'t1',
  runId:'r1',
  key:'task-1',
  objective:'collect and report',
  acceptance:['criterion 1'],
  capabilities:['browser.read','fixture.write'],
  dependsOn:[],
  effectRisk:'read_only',
  maxAttempts:2,
  state:'verifying',
  blocker:null,
  acceptedEvidence:null,
  attemptCount:1,
  failedAttempts:0,
  ...over,
});

const issue=(code,over={})=>({
  criterionId:'0',
  code,
  description:`Issue: ${code}`,
  evidenceRefs:[],
  missingEvidence:[],
  ...over,
});

const decision=(verdict,issues=[],summary='summary')=>({verdict,issues,summary});

test('worker budget constants and recovery limits match contract',()=>{
  assert.deepEqual(WORKER_MODEL_LIMITS,{steps:8,outputTokens:4096,toolCalls:24});
  assert.equal(REQUIRED_EVIDENCE_TOOL_RESERVE,4);
  assert.equal(COLLECT_EVIDENCE_TOOL_LIMIT,8);
  assert.equal(REVISE_OUTPUT_TOOL_LIMIT,0);
  assert.equal(MAX_AUTO_RECOVERY_ROUNDS,2);
  assert.equal(NO_PROGRESS_REPEAT_READ_LIMIT,2);
  assert.deepEqual(workerLimitsForRecovery(null),{steps:8,outputTokens:4096,toolCalls:24,reservedToolCalls:4});
  assert.deepEqual(workerLimitsForRecovery('collect_evidence'),{steps:6,outputTokens:4096,toolCalls:8,reservedToolCalls:2});
  assert.deepEqual(workerLimitsForRecovery('revise_output'),{steps:4,outputTokens:4096,toolCalls:0,reservedToolCalls:0});
});

test('possible_write confirmed task with maxAttempts=1 can revise_output via recovery_requested and clear on accept',()=>{
  const base=task({effectRisk:'possible_write',maxAttempts:1,failedAttempts:1,attemptCount:1,state:'verifying'});
  const repairIssue=issue('incomplete_output',{description:'missing summary table'});
  const requested=reduceGoalTask(base,{
    type:'recovery_requested',
    mode:'revise_output',
    count:1,
    feedback:'Add summary table using confirmed write receipt',
    capabilities:[],
    issues:[repairIssue],
    progressFingerprint:'fp-1',
    requestKey:'req-1',
  });
  assert.equal(requested.state,'ready');
  assert.equal(requested.blocker,null);
  assert.equal(requested.recoveryCount,1);
  assert.equal(requested.recoveryMode,'revise_output');
  assert.equal(requested.repairFeedback,'Add summary table using confirmed write receipt');
  assert.deepEqual(requested.repairCapabilities,[]);
  assert.deepEqual(requested.repairIssues,[repairIssue]);
  assert.equal(requested.progressFingerprint,'fp-1');
  assert.equal(requested.lastRecoveryKey,'req-1');
  assert.equal(requested.failedAttempts,1);

  const claimed=reduceGoalTask(requested,{type:'claimed'});
  assert.equal(claimed.state,'running');
  assert.equal(claimed.attemptCount,2);
  assert.equal(claimed.failedAttempts,1);

  const verifying=reduceGoalTask(claimed,{type:'observed'});
  assert.equal(verifying.state,'verifying');

  const accepted=reduceGoalTask(verifying,{type:'accepted',evidence:'independent proof'});
  assert.equal(accepted.state,'succeeded');
  assert.equal(accepted.recoveryMode,null);
  assert.equal(accepted.repairFeedback,null);
  assert.equal(accepted.repairCapabilities,null);
  assert.equal(accepted.repairIssues,null);
  assert.equal(accepted.recoveryCount,1);
  assert.equal(accepted.progressFingerprint,'fp-1');
  assert.equal(accepted.lastRecoveryKey,'req-1');
});

test('state machine enforces recovery bounds, separate crash counts, and human_review boundaries',()=>{
  const reqEvent={
    type:'recovery_requested',
    mode:'collect_evidence',
    count:1,
    feedback:'read again',
    capabilities:['browser.read'],
    issues:[issue('missing_evidence')],
    progressFingerprint:'fp-1',
    requestKey:'req-1',
  };
  assert.throws(()=>reduceGoalTask(task({state:'ready'}),reqEvent));
  assert.throws(()=>reduceGoalTask(task({recoveryCount:2}),{...reqEvent,count:3}));
  assert.throws(()=>reduceGoalTask(task({maxRecoveryRounds:0}),reqEvent));
  assert.throws(()=>reduceGoalTask(task({recoveryCount:0}),{...reqEvent,count:2}));
  assert.throws(()=>reduceGoalTask(task({attemptCount:12}),reqEvent));
  assert.throws(()=>reduceGoalTask(task(),{...reqEvent,requestKey:'   '}));

  const readyRepair=reduceGoalTask(task({effectRisk:'possible_write',maxAttempts:1,failedAttempts:0}),{
    ...reqEvent,
    mode:'revise_output',
    capabilities:[],
  });
  const crashed=reduceGoalTask(
    reduceGoalTask(reduceGoalTask(readyRepair,{type:'claimed'}),{type:'interrupted'}),
    {type:'stopped',effect:'none',planned:false,cancel:false},
  );
  assert.equal(crashed.state,'failed');
  assert.equal(crashed.failedAttempts,1);
  assert.equal(crashed.recoveryMode,null);
  assert.equal(crashed.repairCapabilities,null);

  const reconciled=reduceGoalTask(task(),{type:'reconcile_requested'});
  assert.equal(reconciled.state,'waiting');
  assert.equal(reconciled.blocker,'effect_unverified');
  assert.throws(()=>reduceGoalTask(reconciled,{type:'cancelled'}));

  const review=reduceGoalTask(task(),{type:'human_review_required'});
  assert.equal(review.state,'waiting');
  assert.equal(review.blocker,'human_review');
  assert.throws(()=>reduceGoalTask(review,{type:'authorization_restored'}));
  const cancelled=reduceGoalTask(review,{type:'cancelled'});
  assert.equal(cancelled.state,'cancelled');

  const blocked=reduceGoalTask(task({recoveryMode:'collect_evidence'}),{type:'recovery_blocked',reason:'no progress'});
  assert.equal(blocked.state,'waiting');
  assert.equal(blocked.blocker,'human_review');
  assert.equal(blocked.repairFeedback,'no progress');
  assert.equal(blocked.recoveryMode,null);

  const manualBeyondMax=reduceGoalTask(task({recoveryCount:2,maxRecoveryRounds:2,attemptCount:11}),{
    ...reqEvent,
    count:3,
    requestKey:'manual-3',
    manual:true,
  });
  assert.equal(manualBeyondMax.state,'ready');
  assert.equal(manualBeyondMax.recoveryCount,3);
  assert.throws(()=>reduceGoalTask(task({recoveryCount:2,maxRecoveryRounds:2,attemptCount:12}),{
    ...reqEvent,
    count:3,
    requestKey:'manual-cap',
    manual:true,
  }));
  assert.throws(()=>reduceGoalTask(task({recoveryCount:2,maxRecoveryRounds:2,attemptCount:5}),{
    ...reqEvent,
    count:4,
    requestKey:'manual-skip',
    manual:true,
  }));

  const resolvedCancel=reduceGoalTask(review,{type:'human_review_resolved',action:'cancel',requestKey:'hr-cancel'});
  assert.equal(resolvedCancel.state,'cancelled');
  assert.equal(resolvedCancel.recoveryMode,null);
  assert.equal(resolvedCancel.repairCapabilities,null);

  const resolvedReverify=reduceGoalTask(review,{type:'human_review_resolved',action:'reverify',requestKey:'hr-reverify'});
  assert.equal(resolvedReverify.state,'verifying');
  assert.equal(resolvedReverify.blocker,null);
  assert.equal(resolvedReverify.recoveryMode,null);

  const resolvedCollect=reduceGoalTask(
    task({state:'waiting',blocker:'human_review',recoveryCount:2,attemptCount:4,repairFeedback:'old'}),
    {type:'human_review_resolved',action:'collect_evidence',feedback:'re-check tab',capabilities:['browser.read'],requestKey:'hr-collect'},
  );
  assert.equal(resolvedCollect.state,'ready');
  assert.equal(resolvedCollect.blocker,null);
  assert.equal(resolvedCollect.recoveryCount,3);
  assert.equal(resolvedCollect.recoveryMode,'collect_evidence');
  assert.equal(resolvedCollect.repairFeedback,'re-check tab');
  assert.deepEqual(resolvedCollect.repairCapabilities,['browser.read']);
  assert.equal(resolvedCollect.lastRecoveryKey,'hr-collect');

  const resolvedRevise=reduceGoalTask(
    task({state:'waiting',blocker:'human_review',recoveryCount:1,attemptCount:2,maxAttempts:1,failedAttempts:1}),
    {type:'human_review_resolved',action:'revise_output',requestKey:'hr-revise'},
  );
  assert.equal(resolvedRevise.state,'ready');
  assert.equal(resolvedRevise.recoveryMode,'revise_output');
  assert.deepEqual(resolvedRevise.repairCapabilities,[]);
  assert.equal(reduceGoalTask(resolvedRevise,{type:'claimed'}).state,'running');

  assert.throws(()=>reduceGoalTask(task({state:'waiting',blocker:'authorization'}),{type:'human_review_resolved',action:'reverify',requestKey:'bad-blocker'}));
  assert.throws(()=>reduceGoalTask(review,{type:'human_review_resolved',action:'collect_evidence',requestKey:'   '}));
  assert.throws(()=>reduceGoalTask(task({state:'waiting',blocker:'human_review',attemptCount:12}),{type:'human_review_resolved',action:'revise_output',requestKey:'cap'}));
});

test('deriveEvidenceRequirements and formatBusinessDate are generic and deterministic',()=>{
  const explicit=[{id:'shot',kind:'screenshot',label:'Page screenshot',required:true,capability:'browser.screenshot',freshness:'current_attempt'}];
  assert.deepEqual(deriveEvidenceRequirements({capabilities:['browser.read'],outputs:['report'],evidenceRequirements:explicit,effectRisk:'read_only'}),explicit);

  const derived=deriveEvidenceRequirements({capabilities:['goal.compute','browser.read','browser.screenshot','service.write'],outputs:['summary'],effectRisk:'possible_write'});
  assert.deepEqual(derived.map(r=>r.kind),['action_receipt','read_receipt','screenshot','structured_data']);
  assert.equal(derived.some(r=>r.capability==='goal.compute'),false);
  assert.equal(derived.some(r=>r.capability==='service.write'),false);
  assert.deepEqual(deriveEvidenceRequirements({outputs:['one','two']}),[
    {id:'req:out:one',kind:'structured_data',label:'交付成果（one）',required:true},
    {id:'req:out:two',kind:'structured_data',label:'交付成果（two）',required:true},
  ]);

  const utcInstant=Date.parse('2026-12-30T16:30:00Z');
  assert.equal(formatBusinessDate(utcInstant,'UTC'),'2026-12-30');
  assert.equal(formatBusinessDate(utcInstant,'Asia/Shanghai'),'2026-12-31');
});

test('progress fingerprint is order-independent and detects no-progress vs real progress',()=>{
  const fpA=computeEvidenceProgressFingerprint({
    receiptDigests:['d2','d1','d1'],
    browserStatuses:['PARTIAL_CONTENT'],
    artifactDigests:['a1'],
    issueCodes:['missing_evidence'],
    missingIds:['m2','m1'],
  });
  const fpB=computeEvidenceProgressFingerprint({
    receiptDigests:['d1','d2'],
    browserStatuses:['PARTIAL_CONTENT'],
    artifactDigests:['a1'],
    issueCodes:['missing_evidence'],
    missingIds:['m1','m2'],
  });
  assert.equal(fpA,fpB);
  assert.equal(hasMeaningfulRecoveryProgress(null,fpA,['m1'],['m1']),true);
  assert.equal(hasMeaningfulRecoveryProgress(fpA,fpB,['m1','m2'],['m1','m2']),false);
  assert.equal(hasMeaningfulRecoveryProgress(fpA,fpB,['m1','m2'],['m1']),true);
  assert.equal(hasMeaningfulRecoveryProgress(fpA,fpB,['m1'],['m1'],['LOAD_TIMEOUT'],['CONTENT_READY']),true);
  assert.equal(hasMeaningfulRecoveryProgress(fpA,'different',['m1'],['m1']),true);
});

test('resolveRecoveryPolicy covers every issue code, precedence, read-only enforcement, and exhaustion',()=>{
  const baseInput=(over={})=>({
    task:task(),
    decision:decision('rejected',[]),
    hasConfirmedEffect:false,
    hasUnknownEffect:false,
    hasAuthorizedReadCapabilities:true,
    prevProgressFingerprint:null,
    nextProgressFingerprint:'fp-next',
    ...over,
  });

  assert.deepEqual(resolveRecoveryPolicy(baseInput({decision:decision('accepted',[])})).action,'none');
  assert.deepEqual(resolveRecoveryPolicy(baseInput({decision:decision('accepted',[]),hasUnknownEffect:true})).mode,'reconcile_effect');
  assert.equal(resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('effect_unknown')])})).mode,'reconcile_effect');
  assert.equal(resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('goal_conflict')])})).mode,'human_review');
  assert.equal(resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('budget_exhausted')])})).mode,'human_review');

  const access=resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('access_required')])}));
  assert.equal(access.mode,'human_review');
  assert.equal(access.auto,false);
  assert.equal(access.needsAuthorization,true);

  const unavailable=resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('provider_unavailable')])}));
  assert.equal(unavailable.mode,'wait_environment');
  assert.equal(unavailable.auto,true);

  for(const code of ['missing_evidence','stale_evidence']){
    const collect=resolveRecoveryPolicy(baseInput({
      task:task({capabilities:['browser.read','browser.screenshot','fixture.write'],effectRisk:'possible_write'}),
      hasConfirmedEffect:true,
      decision:decision('rejected',[issue(code)]),
    }));
    assert.equal(collect.mode,'collect_evidence');
    assert.equal(collect.auto,true);
    assert.deepEqual(collect.allowedCapabilities,['browser.read','browser.screenshot']);
  }

  assert.equal(resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('missing_evidence')]),autoCollectEnabled:false})).mode,'human_review');
  assert.equal(resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('missing_evidence')]),hasAuthorizedReadCapabilities:false})).mode,'human_review');
  assert.equal(resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('missing_evidence')]),authorizedReadCapabilities:[]})).mode,'human_review');
  assert.equal(resolveRecoveryPolicy(baseInput({task:task({recoveryCount:2}),decision:decision('rejected',[issue('missing_evidence')])})).mode,'human_review');
  assert.equal(resolveRecoveryPolicy(baseInput({task:task({attemptCount:12}),decision:decision('rejected',[issue('missing_evidence')])})).mode,'human_review');
  assert.equal(resolveRecoveryPolicy(baseInput({prevProgressFingerprint:'same',nextProgressFingerprint:'same',decision:decision('rejected',[issue('missing_evidence')])})).mode,'human_review');

  for(const code of ['incomplete_output','quality_insufficient']){
    const revise=resolveRecoveryPolicy(baseInput({
      task:task({effectRisk:'possible_write',capabilities:['fixture.write']}),
      hasConfirmedEffect:true,
      decision:decision('rejected',[issue(code)]),
    }));
    assert.equal(revise.mode,'revise_output');
    assert.equal(revise.auto,true);
    assert.deepEqual(revise.allowedCapabilities,[]);
  }
  assert.equal(resolveRecoveryPolicy(baseInput({prevProgressFingerprint:'same',nextProgressFingerprint:'same',decision:decision('rejected',[issue('incomplete_output')])})).mode,'human_review');

  const inconclusive=resolveRecoveryPolicy(baseInput({decision:decision('inconclusive',[])}));
  assert.equal(inconclusive.mode,'reverify');
  assert.equal(inconclusive.auto,false);

  const precedent=resolveRecoveryPolicy(baseInput({decision:decision('rejected',[issue('incomplete_output'),issue('effect_unknown'),issue('goal_conflict')])}));
  assert.equal(precedent.mode,'reconcile_effect');
});

test('display status explainer and available actions stay consistent across task center and chat',()=>{
  const running=evaluateTaskDisplayStatus(task({state:'running'}));
  assert.equal(running.code,'active_running');
  assert.deepEqual(running.actions,['stop']);

  const recovering=evaluateTaskDisplayStatus(task({state:'ready',recoveryMode:'collect_evidence',recoveryCount:1,repairFeedback:'re-read tab'}));
  assert.equal(recovering.code,'auto_recovering');
  assert.equal(recovering.needsUserAction,false);

  const unverified=evaluateTaskDisplayStatus(task({state:'waiting',blocker:'effect_unverified'}));
  assert.equal(unverified.code,'pending_action');
  assert.deepEqual(unverified.actions,['reconcile_effect']);

  const blockedVerifying=evaluateTaskDisplayStatus(task({state:'verifying'}),{state:'blocked',reason:'missing proof'});
  assert.equal(blockedVerifying.code,'pending_action');
  assert.equal(blockedVerifying.needsUserAction,true);
  assert.equal(blockedVerifying.reason,'missing proof');
  const activeVerifying=evaluateTaskDisplayStatus(task({state:'verifying'}),{state:'checking',reason:null});
  assert.equal(activeVerifying.code,'verifying');
  assert.equal(activeVerifying.needsUserAction,false);

  const reviewTask=task({state:'waiting',blocker:'human_review',repairIssues:[issue('access_required')]});
  const review=evaluateTaskDisplayStatus(reviewTask);
  assert.equal(review.code,'pending_action');
  assert.equal(review.needsUserAction,true);
  assert.deepEqual(availableRecoveryActions(reviewTask),['authorize','reverify','collect_evidence','revise_output','stop']);

  const mixedRun=evaluateRunDisplayStatus(
    {state:'active',mode:'running',acceptedEvidence:null},
    [task({id:'a',state:'running'}),reviewTask],
  );
  assert.equal(mixedRun.code,'pending_action');
  assert.equal(mixedRun.needsUserAction,true);
  assert.equal(mixedRun.counts.activeRunning,1);
  assert.equal(mixedRun.counts.pendingAction,1);

  const recoveringRun=evaluateRunDisplayStatus(
    {state:'active',mode:'running',acceptedEvidence:null},
    [task({id:'a',state:'running'}),task({id:'b',state:'ready',recoveryMode:'revise_output'})],
  );
  assert.equal(recoveringRun.code,'auto_recovering');

  const pausedRun=evaluateRunDisplayStatus(
    {state:'active',mode:'paused',acceptedEvidence:null},
    [task({id:'a',state:'running'})],
  );
  assert.equal(pausedRun.code,'paused');
  assert.equal(evaluateRunDisplayStatus({state:'succeeded',mode:'running',acceptedEvidence:'ok'},[]).code,'accepted');
  assert.equal(evaluateRunDisplayStatus({state:'failed',mode:'running',acceptedEvidence:null},[]).code,'failed');
  assert.equal(evaluateRunDisplayStatus({state:'cancelled',mode:'running',acceptedEvidence:null},[]).code,'cancelled');
});

test('verifierDecisionOutput and plannerOutput/validateGoalPlan validate recovery fields strictly',()=>{
  const structured={
    verdict:'rejected',
    summary:'missing screenshot',
    issues:[issue('missing_evidence',{missingEvidence:[{id:'shot1',kind:'screenshot',label:'Proof shot',required:true,capability:'browser.screenshot',freshness:'current_attempt'}]})],
  };
  assert.deepEqual(readGoalModelOutput(JSON.stringify(structured),verifierDecisionOutput),structured);

  const normalized=readGoalModelOutput(JSON.stringify({
    verdict:'rejected',
    summary:'missing proof',
    issues:[{criterionId:0,code:'missing_evidence',description:'no link'}],
  }),verifierDecisionOutput);
  assert.equal(normalized.issues[0].criterionId,'0');
  assert.deepEqual(normalized.issues[0].evidenceRefs,[]);
  assert.deepEqual(normalized.issues[0].missingEvidence,[]);

  assert.throws(
    ()=>readGoalModelOutput(JSON.stringify({
      verdict:'rejected',
      summary:'bad missingEvidence',
      issues:[{criterionId:'0',code:'missing_evidence',description:'no link',evidenceRefs:[],missingEvidence:['plain string']}],
    }),verifierDecisionOutput),
    /issues\.0\.missingEvidence\.0/,
  );

  const legacy=JSON.stringify({criteria:[
    {index:0,passed:true,refs:['r1'],reason:'ok'},
    {index:1,passed:false,refs:[],reason:'no proof'},
    {index:2,passed:false,refs:['r2'],reason:'weak proof'},
  ]});
  assert.deepEqual(readGoalModelOutput(legacy,verifierOutput).criteria.length,3);
  const adapted=readGoalModelOutput(legacy,verifierDecisionOutput);
  assert.equal(adapted.verdict,'rejected');
  assert.equal(adapted.issues.length,2);
  assert.equal(adapted.issues[0].code,'missing_evidence');
  assert.equal(adapted.issues[1].code,'quality_insufficient');
  assert.throws(()=>readGoalModelOutput(JSON.stringify({...structured,extra:true}),verifierDecisionOutput));

  const validTask={
    key:'step-1',
    objective:'collect',
    acceptance:['done'],
    capabilities:['browser.read'],
    dependsOn:[],
    effectRisk:'read_only',
    maxAttempts:2,
    evidenceRequirements:[{id:'ev1',kind:'read_receipt',label:'Read proof',required:true,capability:'browser.read',freshness:'same_business_day',minItems:1,hint:'wait for items'}],
    maxRecoveryRounds:2,
  };
  assert.equal(readGoalModelOutput(JSON.stringify({tasks:[validTask]}),plannerOutput).tasks[0].maxRecoveryRounds,2);
  assert.doesNotThrow(()=>validateGoalPlan([validTask]));
  assert.throws(()=>validateGoalPlan([{...validTask,maxRecoveryRounds:3}]));
  assert.throws(()=>validateGoalPlan([{...validTask,evidenceRequirements:[{...validTask.evidenceRequirements[0],minItems:0}]}]));
  assert.throws(()=>validateGoalPlan([{...validTask,evidenceRequirements:[validTask.evidenceRequirements[0],validTask.evidenceRequirements[0]]}]));
});

test('missing action_receipt escalates cleanly to human_review and only offers retry_step when zero external effects occurred',()=>{
  const missingReceiptIssue=issue('missing_evidence',{
    criterionId:'action_receipt',
    description:'Missing confirmed external action receipt',
    missingEvidence:[{id:'ev_publish',kind:'action_receipt',label:'CSDN 发布回执',required:true,capability:'csdn.publish',freshness:'current_attempt'}],
  });
  const writeTask=task({
    effectRisk:'possible_write',
    capabilities:['csdn.publish'],
    state:'waiting',
    blocker:'human_review',
    attemptCount:1,
    maxAttempts:1,
    failedAttempts:1,
    repairIssues:[missingReceiptIssue],
  });

  // Policy escalates missing action_receipt to human_review without misclassifying as missing authorization
  const policy=resolveRecoveryPolicy({
    task:{...writeTask,state:'verifying',blocker:null},
    decision:decision('rejected',[missingReceiptIssue],'缺少已核实的外部写入回执'),
    hasConfirmedEffect:false,
    hasUnknownEffect:false,
    hasAuthorizedReadCapabilities:false,
    prevProgressFingerprint:null,
    nextProgressFingerprint:'fp-write-1',
  });
  assert.equal(policy.action,'recover');
  assert.equal(policy.mode,'human_review');
  assert.equal(policy.auto,false);
  assert.equal(policy.needsAuthorization,undefined);

  // Zero-write possible_write task missing action_receipt offers retry_step + stop (omits dead-end reverify/revise_output)
  assert.deepEqual(
    availableRecoveryActions(writeTask,{state:'blocked',reason:'acceptance_not_verified: 缺少已核实的外部写入回执',issues:[missingReceiptIssue]},false),
    ['retry_step','stop'],
  );
  // Once any external effect is recorded (or unknown), retry_step is strictly forbidden
  assert.equal(
    availableRecoveryActions(writeTask,{state:'blocked',reason:'acceptance_not_verified: 缺少已核实的外部写入回执',issues:[missingReceiptIssue]},true).includes('retry_step'),
    false,
  );
  // Fail-closed when hasExternalEffects is omitted
  assert.equal(availableRecoveryActions(writeTask,{state:'blocked',reason:'x',issues:[missingReceiptIssue]}).includes('retry_step'),false);

  // State machine transitions retry_step cleanly back to ready and allows claiming
  const retried=reduceGoalTask(writeTask,{type:'human_review_resolved',action:'retry_step',requestKey:'hr-retry-1'});
  assert.equal(retried.state,'ready');
  assert.equal(retried.blocker,null);
  assert.equal(retried.recoveryMode,null);
  assert.equal(retried.repairCapabilities,null);
  assert.equal(retried.repairIssues,null);
  assert.equal(retried.failedAttempts,0);
  assert.equal(retried.lastRecoveryKey,'hr-retry-1');
  const claimed=reduceGoalTask(retried,{type:'claimed'});
  assert.equal(claimed.state,'running');
  assert.equal(claimed.attemptCount,2);
  assert.throws(()=>reduceGoalTask({...writeTask,attemptCount:12},{type:'human_review_resolved',action:'retry_step',requestKey:'hr-retry-cap'}));
  assert.throws(()=>reduceGoalTask(writeTask,{type:'human_review_resolved',action:'retry_step',requestKey:'   '}));
});

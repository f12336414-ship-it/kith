import type {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {committedGoalArtifacts,hasAcceptedGoalBundles} from './sqlite-goal-artifacts.js';
import type {EvidenceRequirement,GoalBrowserReadStatus,GoalEvidence,GoalEvidenceFact,GoalReadReceipt} from '../../contracts/goal-execution-provider.js';
import {goalRuleMatches,type GoalAuthorization,type OperationRisk,type VerifiedGoalOperation} from '../../contracts/goal-authority-types.js';
import {operationInGoalScope,ruleInGoalScope,type GoalRunSnapshot,type GoalTaskSnapshot,type GoalTaskSpec} from '../../contracts/goal-runtime-types.js';
import {getAttempt,getRun,getTask,listTasks} from './sqlite-goal-rows.js';
import {ensureColumn,ensureGoalReadReceiptColumns,tableExists} from './sqlite-goal-schema.js';
const DEFAULT_TIME_ZONE='Asia/Shanghai';
const HISTORICAL_READ_CHAR_LIMIT=16000;
const READ_ONLY_CAPABILITY=/(^|\.)(read|get|list|search|fetch|screenshot|inspect|view|query|check|compute)$/;
function deriveRequirements(task:Pick<GoalTaskSpec,'capabilities'|'outputs'|'evidenceRequirements'|'effectRisk'>):readonly EvidenceRequirement[]{
  if(task.evidenceRequirements?.length)return task.evidenceRequirements;
  const reqs:EvidenceRequirement[]=[];
  if(task.effectRisk==='possible_write'){
    reqs.push({id:'req:action_receipt',kind:'action_receipt',label:'外部操作回执',required:true});
  }
  for(const capability of task.capabilities){
    if(capability==='goal.compute')continue;
    if(capability.includes('screenshot')){
      reqs.push({id:`req:cap:${capability}`,kind:'screenshot',label:`截图回执（${capability}）`,required:true,capability,freshness:'current_attempt'});
      continue;
    }
    if(READ_ONLY_CAPABILITY.test(capability)){
      reqs.push({id:`req:cap:${capability}`,kind:'read_receipt',label:`读取回执（${capability}）`,required:true,capability,freshness:'any'});
    }
  }
  for(const outputKey of task.outputs??[]){
    reqs.push({id:`req:out:${outputKey}`,kind:'structured_data',label:`交付成果（${outputKey}）`,required:true});
  }
  return reqs;
}
function formatBusinessDate(nowMs:number,timeZone:string):string{
  const parts=new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(nowMs));
  const get=(type:Intl.DateTimeFormatPartTypes)=>parts.find(p=>p.type===type)?.value??'';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function resolveTimeZone(run:GoalRunSnapshot|null):string{
  const triggerTz=run?.definition.triggerSpec?.find(spec=>spec.kind==='daily')?.scheduleTimeZone;
  const candidate=triggerTz||Intl.DateTimeFormat().resolvedOptions().timeZone||DEFAULT_TIME_ZONE;
  try{new Intl.DateTimeFormat('en-US',{timeZone:candidate});return candidate;}catch{return DEFAULT_TIME_ZONE;}
}
function parseRequirementIds(v:unknown):readonly string[]|undefined{
  if(v==null)return undefined;
  try{
    const parsed=JSON.parse(String(v));
    return Array.isArray(parsed)?parsed.map(String):undefined;
  }catch{return undefined;}
}
function formatIsoSafe(ms:number|null):string|undefined{
  if(ms===null||!Number.isFinite(ms))return undefined;
  try{return new Date(ms).toISOString();}catch{return undefined;}
}
function readReceiptMeta(row:Record<string,unknown>,fallbackAt:number|null,forceTruncated=false):Pick<GoalEvidenceFact,'observedAt'|'observedAtIso'|'browserStatus'|'contentDigest'|'truncated'|'requirementIds'>{
  const meta:Pick<GoalEvidenceFact,'observedAt'|'observedAtIso'|'browserStatus'|'contentDigest'|'truncated'|'requirementIds'>={};
  const observedAt=row.observed_at==null?fallbackAt:Number(row.observed_at);
  if(observedAt!=null){
    meta.observedAt=observedAt;
    const iso=formatIsoSafe(observedAt);
    if(iso)meta.observedAtIso=iso;
  }
  if(row.browser_status!=null)meta.browserStatus=String(row.browser_status) as GoalBrowserReadStatus;
  if(row.content_digest!=null)meta.contentDigest=String(row.content_digest);
  if(forceTruncated||row.truncated===1)meta.truncated=true;
  else if(row.truncated===0)meta.truncated=false;
  const reqIds=parseRequirementIds(row.requirement_ids_json);
  if(reqIds)meta.requirementIds=reqIds;
  return meta;
}
export class SqliteGoalEvidence{
  constructor(private readonly db:DatabaseSync,private readonly sanitize:(text:string)=>string,private readonly now=Date.now){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_read_receipts(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),capability TEXT NOT NULL,binding_id TEXT NOT NULL,binding_version TEXT NOT NULL,target TEXT NOT NULL,result_text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS goal_session_turns(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES goal_tasks(id),attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),user_text TEXT NOT NULL,answer_text TEXT NOT NULL,model_json TEXT NOT NULL,created_at INTEGER NOT NULL);`);
    ensureGoalReadReceiptColumns(db);
    if(tableExists(db,'goal_action_intents'))ensureColumn(db,'goal_action_intents','settled_at','INTEGER');
    if(tableExists(db,'goal_action_attempts'))ensureColumn(db,'goal_action_attempts','settled_at','INTEGER');
  }
  recordRead(r:GoalReadReceipt){
    const a=getAttempt(this.db,r.attemptId),t=a?getTask(this.db,a.taskId):null;
    if(!a||!t||a.state!=='running'||!t.capabilities.includes(r.capability)||!r.result.trim()||r.result.length>60000)return null;
    const id=randomUUID(),sanitized=this.sanitize(r.result);
    const observedAt=r.observedAt??r.at??null;
    const contentDigest=r.contentDigest??createHash('sha256').update(sanitized).digest('hex');
    const truncated=r.truncated?1:0;
    const requirementIdsJson=r.requirementIds?JSON.stringify(r.requirementIds):null;
    this.db.prepare(`INSERT INTO goal_read_receipts(id,attempt_id,capability,binding_id,binding_version,target,result_text,argument_digest,risk,observed_at,browser_status,content_digest,truncated,requirement_ids_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id,r.attemptId,r.capability,r.bindingId,r.bindingVersion,r.target,sanitized,r.argumentDigest??null,r.risk??null,observedAt,r.browserStatus??null,contentDigest,truncated,requirementIdsJson);
    return id;
  }
  priorReads(taskId:string,beforeAttempt:number,limit=12){
    return this.db.prepare(`SELECT r.*,a.number,a.started_at FROM goal_read_receipts r JOIN goal_attempts a ON a.id=r.attempt_id
      WHERE a.task_id=? AND a.number<? AND a.stop_evidence IS NOT NULL AND r.argument_digest IS NOT NULL AND r.risk IS NOT NULL ORDER BY r.rowid DESC LIMIT ?`).all(taskId,beforeAttempt,Math.max(1,Math.min(24,limit))).map(r=>{
      const reqIds=parseRequirementIds(r.requirement_ids_json);
      return {
        id:String(r.id),
        attempt:Number(r.number),
        capability:String(r.capability),
        bindingId:String(r.binding_id),
        bindingVersion:String(r.binding_version),
        target:String(r.target),
        argumentDigest:String(r.argument_digest),
        risk:String(r.risk),
        observedAt:Number(r.observed_at??r.started_at),
        content:String(r.result_text),
        ...(r.browser_status==null?{}:{browserStatus:String(r.browser_status) as GoalBrowserReadStatus}),
        ...(r.content_digest==null?{}:{contentDigest:String(r.content_digest)}),
        ...(r.truncated==null?{}:{truncated:r.truncated===1}),
        ...(reqIds?{requirementIds:reqIds}:{}),
      };
    });
  }
  completedRefs(attemptId:string){
    const reads=this.db.prepare('SELECT id FROM goal_read_receipts WHERE attempt_id=? ORDER BY rowid LIMIT 16').all(attemptId).map(r=>'read:'+String(r.id));
    const actions=this.db.prepare("SELECT action_id FROM goal_action_attempts WHERE attempt_id=? AND state='confirmed' ORDER BY rowid LIMIT 16").all(attemptId).map(r=>'action:'+String(r.action_id));
    return [...reads,...actions];
  }
  recordTurn(taskId:string,attemptId:string,user:string,answer:string,pin:unknown,now:number){
    const a=getAttempt(this.db,attemptId);
    if(!a||a.taskId!==taskId||a.state!=='ended'||!user.trim()||!answer.trim())return false;
    this.db.prepare('INSERT INTO goal_session_turns VALUES(?,?,?,?,?,?,?)').run(randomUUID(),taskId,attemptId,this.sanitize(user).slice(0,60000),this.sanitize(answer).slice(0,60000),JSON.stringify(pin),now);
    return true;
  }
  checkpoint(taskId:string){
    const r=this.db.prepare('SELECT c.remaining,c.completed_json FROM goal_attempts a JOIN goal_checkpoints c ON c.id=a.checkpoint_id WHERE a.task_id=? ORDER BY a.number DESC LIMIT 1').get(taskId);
    return r?{remaining:String(r.remaining),completed:JSON.parse(String(r.completed_json)) as string[]}:null;
  }
  recent(taskId:string,maxChars=12000){
    const rows=this.db.prepare('SELECT user_text,answer_text FROM goal_session_turns WHERE task_id=? ORDER BY rowid DESC LIMIT 128').all(taskId),out=[];
    let used=0;
    for(const r of rows){
      const n=String(r.user_text).length+String(r.answer_text).length;
      if(used+n>maxChars)break;
      used+=n;
      out.push({user:String(r.user_text),assistant:String(r.answer_text)});
    }
    return out.reverse();
  }
  private historicalReads(t:GoalTaskSnapshot,run:GoalRunSnapshot,number:number,now:number):GoalEvidenceFact[]{
    if(!run.definition.authorizationRef)return [];
    const row=this.db.prepare('SELECT root_json FROM goal_authorizations WHERE id=?').get(run.definition.authorizationRef);
    const root=row?JSON.parse(String(row.root_json)) as GoalAuthorization:null;
    if(!root||root.id!==run.definition.authorizationRef||root.goalId!==run.goalId||root.goalRevision!==run.goalRevision||root.revokedAt!==null||root.validFrom>now||root.validUntil<=now)return [];
    const risks=['low','medium','high','critical'],eligible:GoalEvidenceFact[]=[];
    const rows=this.db.prepare(`SELECT r.*,a.number,a.started_at FROM goal_read_receipts r JOIN goal_attempts a ON a.id=r.attempt_id
      WHERE a.task_id=? AND a.number<? AND a.stop_evidence IS NOT NULL AND r.argument_digest IS NOT NULL AND r.risk IS NOT NULL
      ORDER BY r.rowid DESC LIMIT 384`).all(t.id,number);
    for(const row of rows){
      const capability=String(row.capability),risk=risks.indexOf(String(row.risk));
      if(!t.capabilities.includes(capability)||risk<0)continue;
      const op:VerifiedGoalOperation={adapterId:String(row.binding_id),capability,target:String(row.target),argumentDigest:String(row.argument_digest),risk:String(row.risk) as OperationRisk,effect:'read',verified:true,systemBoundary:'permitted'};
      if(!operationInGoalScope(run.definition,op))continue;
      const matching=root.rules.filter(rule=>goalRuleMatches(rule,op));
      if(matching.some(r=>r.mode==='deny')||!matching.some(r=>ruleInGoalScope(run.definition,r)&&risks.indexOf(r.maxRisk)>=risk))continue;
      const ref='read:'+String(row.id),at=row.observed_at===null?'not recorded; Attempt started at '+row.started_at:'observed at '+row.observed_at;
      const prefix='Historical verified read (not current state; Attempt '+row.number+', '+at+', binding '+row.binding_id+'@'+row.binding_version+', target '+row.target+'): ';
      const sanitizedResult=this.sanitize(String(row.result_text));
      const sliced=sanitizedResult.length>HISTORICAL_READ_CHAR_LIMIT;
      eligible.push({
        ref,
        kind:'read_receipt',
        text:this.sanitize(prefix).slice(0,1000)+sanitizedResult.slice(0,HISTORICAL_READ_CHAR_LIMIT),
        capability,
        ...readReceiptMeta(row,Number(row.started_at),sliced),
      });
    }
    // Reserve one distinct receipt per capability before other recent historical detail can consume
    // the acceptance window. An omitted fact is not silently asserted to have been observed.
    const first=new Map<string,GoalEvidenceFact>();
    for(const f of eligible)if(!first.has(f.capability!))first.set(f.capability!,f);
    const selected=new Set([...first.values()].map(f=>f.ref));
    return [...first.values(),...eligible.filter(f=>!selected.has(f.ref))].slice(0,64);
  }
  private actionFacts(task:GoalTaskSnapshot,run:GoalRunSnapshot|null,currentNumber:number):GoalEvidenceFact[]{
    const rows=this.db.prepare(`SELECT i.id,i.evidence,i.operation_json,i.settled_at,x.settled_at AS attempt_settled_at,a.number,a.started_at FROM goal_action_intents i
      JOIN goal_action_attempts x ON x.action_id=i.id AND x.state='confirmed' JOIN goal_attempts a ON a.id=x.attempt_id
      WHERE i.task_id=? AND a.task_id=i.task_id AND i.state='confirmed' AND i.evidence IS NOT NULL
      AND a.number<=? AND a.stop_evidence IS NOT NULL ORDER BY a.number DESC,x.rowid DESC LIMIT 384`).all(task.id,currentNumber);
    const facts:GoalEvidenceFact[]=[];
    for(const row of rows){
      const op=row.operation_json?JSON.parse(String(row.operation_json)) as VerifiedGoalOperation:null;
      const capability=op?.capability;
      const past=Number(row.number)<currentNumber;
      if(past&&(!op||op.effect!=='write'||!task.capabilities.includes(op.capability)||!run||!operationInGoalScope(run.definition,op)))continue;
      const settledAt=row.settled_at!=null?Number(row.settled_at):(row.attempt_settled_at!=null?Number(row.attempt_settled_at):null);
      const observedAt=settledAt??(!past?Number(row.started_at):null);
      const observedAtIso=formatIsoSafe(observedAt);
      const prefix=past
        ?'Historical independently confirmed action (Attempt '+row.number+(settledAt!==null?' confirmed at '+settledAt:' started '+row.started_at+'; actual effect timestamp not recorded')+'): '
        :'';
      facts.push({
        ref:'action:'+String(row.id),
        kind:'action_receipt',
        text:this.sanitize(prefix+String(row.evidence)),
        capability,
        ...(op?.target?{target:this.sanitize(op.target)}:{}) ,
        ...(op?.reviewPreview?{actionPreview:this.sanitize(op.reviewPreview).slice(0,500)}:{}),
        effectState:'confirmed',
        ...(observedAt!==null?{observedAt}:{}),
        ...(observedAtIso?{observedAtIso}:{}),
      });
    }
    // Stable refs are one per logical effect, never re-counted as multiple writes.
    return [...new Map(facts.map(f=>[f.ref,f])).values()];
  }
  private declaredInputFacts(t:GoalTaskSnapshot):GoalEvidenceFact[]{
    if(!t.inputs?.length)return [];
    const facts:GoalEvidenceFact[]=[];
    for(const inp of t.inputs){
      if(!t.dependsOn.includes(inp.taskKey))continue;
      const src=this.db.prepare("SELECT v.id AS attempt_id,t.id AS task_id FROM goal_tasks t JOIN goal_attempts v ON v.task_id=t.id AND v.number=t.attempt_count WHERE t.run_id=? AND t.task_key=? AND t.state='succeeded' AND v.stop_evidence IS NOT NULL").get(t.runId,inp.taskKey);
      const parent=src?getTask(this.db,String(src.task_id)):null,attempt=src?getAttempt(this.db,String(src.attempt_id)):null;
      const row=parent&&attempt?committedGoalArtifacts(this.db,attempt,parent,'accepted')?.find(r=>r.artifact_key===inp.artifactKey):null;
      if(!row)continue;
      facts.push({
        ref:`input:${inp.taskKey}:${inp.artifactKey}`,
        kind:'artifact',
        text:this.sanitize(`Declared accepted upstream input (${inp.taskKey}/${inp.artifactKey}): `+String(row.content)).slice(0,16000),
      });
    }
    return facts;
  }
  task(taskId:string,attemptId:string):GoalEvidence|null{
    const t=getTask(this.db,taskId),a=getAttempt(this.db,attemptId);
    if(!t||!a||a.taskId!==t.id||a.number!==t.attemptCount||!a.stopEvidence)return null;
    const facts:GoalEvidenceFact[]=[];
    const run=getRun(this.db,t.runId),nowMs=this.now(),timeZone=resolveTimeZone(run),businessDate=formatBusinessDate(nowMs,timeZone);
    // Confirmed effects remain durable across suspensions; keeping them does NOT make unknown or
    // reserved effects successful, nor grant a new action or disclose its original arguments.
    facts.push(...this.actionFacts(t,run,a.number));
    if(run&&t.capabilities.includes('email.read')&&tableExists(this.db,'goal_event_deliveries')){
      const event=this.db.prepare("SELECT e.source_id,e.event_id,e.data_json FROM goal_event_deliveries d JOIN goal_source_events e ON e.source_id=d.source_id AND e.event_id=d.event_id WHERE d.goal_id=? AND d.trigger_key=? AND e.event_type='email.received'").get(run.goalId,run.triggerKey);
      if(event)facts.push({ref:'event:'+event.source_id+':'+event.event_id,kind:'read_receipt',capability:'email.read',text:'Verified inbox event metadata: '+this.sanitize(String(event.data_json))});
    }
    if(a.observation)facts.push({ref:'observation:'+a.id,kind:'observation',text:this.sanitize(a.observation).slice(0,60000)});
    for(const row of committedGoalArtifacts(this.db,a,t)??[])facts.push({ref:'artifact:'+row.id,kind:'artifact',text:this.sanitize(String(row.content))});
    facts.push(...this.declaredInputFacts(t));
    const readRows=this.db.prepare('SELECT id,capability,target,result_text,observed_at,browser_status,content_digest,truncated,requirement_ids_json FROM goal_read_receipts WHERE attempt_id=?').all(a.id);
    for(const row of readRows){
      facts.push({ref:'read:'+row.id,kind:'read_receipt',text:String(row.result_text),capability:String(row.capability),...(row.target?{target:this.sanitize(String(row.target))}:{}),...readReceiptMeta(row,null)});
    }
    const readReceiptsCount=Number(this.db.prepare('SELECT count(*) n FROM goal_read_receipts WHERE attempt_id=?').get(a.id)?.n??0);
    const actionAttemptsCount=tableExists(this.db,'goal_action_attempts')
      ? Number(this.db.prepare('SELECT count(*) n FROM goal_action_attempts WHERE attempt_id=?').get(a.id)?.n??0)
      : 0;
    const isolatedContainer=tableExists(this.db,'goal_acp_resources')
      ? !!this.db.prepare('SELECT 1 FROM goal_acp_resources WHERE attempt_id=? AND start_admitted=1 LIMIT 1').get(a.id)
      : false;
    const startedAtRow=this.db.prepare('SELECT started_at FROM goal_attempts WHERE id=?').get(a.id);
    const attemptStartedAt=startedAtRow?.started_at!=null?Number(startedAtRow.started_at):null;
    facts.push({
      ref:'host-execution:'+a.id,
      kind:'execution_attestation',
      text:JSON.stringify({
        isolatedContainer,
        capabilities:t.capabilities,
        effectRisk:t.effectRisk,
        hostReadReceipts:readReceiptsCount,
        hostActionAttempts:actionAttemptsCount,
        ...(attemptStartedAt!==null?{startedAt:attemptStartedAt,startedAtIso:formatIsoSafe(attemptStartedAt)}:{}),
        verifiedAt:nowMs,
        verifiedAtIso:formatIsoSafe(nowMs),
        stopEvidence:a.stopEvidence,
      }),
    });
    if(run)facts.push(...this.historicalReads(t,run,a.number,nowMs));
    const requiredCapabilities=t.capabilities.filter(c=>c!=='goal.compute'&&!c.startsWith('goal.compute.'));
    const mustSee=requiredCapabilities.flatMap(capability=>facts.find(f=>f.capability===capability&&['read_receipt','action_receipt'].includes(f.kind))??[]);
    const refs=new Set(mustSee.map(f=>f.ref));
    return {
      criteria:t.acceptance,
      facts:[...mustSee,...facts.filter(f=>!refs.has(f.ref))].slice(0,128),
      requiredCapabilities,
      requiresWrite:t.effectRisk==='possible_write',
      evidenceRequirements:deriveRequirements(t),
      timeZone,
      businessDate,
    };
  }
  run(id:string):GoalEvidence|null{
    const r=getRun(this.db,id);
    if(!r)return null;
    const tasks=listTasks(this.db,id);
    if(tasks.some(t=>t.state!=='succeeded'||!t.acceptedEvidence)||!hasAcceptedGoalBundles(this.db,tasks))return null;
    const nowMs=this.now(),timeZone=resolveTimeZone(r),businessDate=formatBusinessDate(nowMs,timeZone);
    const facts:GoalEvidenceFact[]=tasks.map(t=>({ref:'accepted:'+t.id,kind:'task_acceptance',text:this.sanitize(t.acceptedEvidence!)})),groups:GoalEvidenceFact[][]=[];
    for(const t of tasks){
      const a=this.db.prepare('SELECT id FROM goal_attempts WHERE task_id=? AND number=?').get(t.id,t.attemptCount);
      if(a)groups.push([...(this.task(t.id,String(a.id))?.facts??[])]);
    }
    // Preserve inter-worker coverage after the coordinator reserves essential receipts and each
    // accepted Task summary. An early verbose task cannot monopolize the remaining detail slots.
    for(let index=0;index<128;index++)for(const group of groups)if(group[index])facts.push(group[index]);
    const evidenceRequirements=tasks.flatMap(t=>deriveRequirements(t).map(req=>tasks.length>1?{...req,id:`${t.key}:${req.id}`}:req));
    return {
      criteria:r.definition.acceptance,
      facts,
      requiredCapabilities:(r.definition.requiredCapabilities??[]).filter(c=>c!=='goal.compute'&&!c.startsWith('goal.compute.')),
      requiresWrite:tasks.some(t=>t.effectRisk==='possible_write'),
      evidenceRequirements,
      timeZone,
      businessDate,
    };
  }
}

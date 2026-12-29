import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {GoalEvidence,GoalEvidenceFact,GoalReadReceipt} from '../../contracts/goal-execution-provider.js';
import {getAttempt,getRun,getTask,listTasks} from './sqlite-goal-rows.js';
export class SqliteGoalEvidence{
  constructor(private readonly db:DatabaseSync,private readonly sanitize:(text:string)=>string){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_read_receipts(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),capability TEXT NOT NULL,binding_id TEXT NOT NULL,binding_version TEXT NOT NULL,target TEXT NOT NULL,result_text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS goal_session_turns(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES goal_tasks(id),attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),user_text TEXT NOT NULL,answer_text TEXT NOT NULL,model_json TEXT NOT NULL,created_at INTEGER NOT NULL);`);
    for(const [name,type] of [['argument_digest','TEXT'],['risk','TEXT'],['observed_at','INTEGER']])if(!db.prepare('PRAGMA table_info(goal_read_receipts)').all().some(r=>r.name===name))db.exec('ALTER TABLE goal_read_receipts ADD COLUMN '+name+' '+type);
  }
  recordRead(r:GoalReadReceipt){
    const a=getAttempt(this.db,r.attemptId),t=a?getTask(this.db,a.taskId):null;
    if(!a||!t||a.state!=='running'||!t.capabilities.includes(r.capability)||!r.result.trim()||r.result.length>60000)return null;
    const id=randomUUID();
    this.db.prepare('INSERT INTO goal_read_receipts(id,attempt_id,capability,binding_id,binding_version,target,result_text,argument_digest,risk,observed_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,r.attemptId,r.capability,r.bindingId,r.bindingVersion,r.target,this.sanitize(r.result),r.argumentDigest??null,r.risk??null,r.at??null);
    return id;
  }
  priorReads(taskId:string,beforeAttempt:number,limit=12){
    return this.db.prepare(`SELECT r.*,a.number,a.started_at FROM goal_read_receipts r JOIN goal_attempts a ON a.id=r.attempt_id
      WHERE a.task_id=? AND a.number<? AND a.stop_evidence IS NOT NULL AND r.argument_digest IS NOT NULL AND r.risk IS NOT NULL ORDER BY r.rowid DESC LIMIT ?`).all(taskId,beforeAttempt,Math.max(1,Math.min(24,limit))).map(r=>({id:String(r.id),attempt:Number(r.number),capability:String(r.capability),bindingId:String(r.binding_id),bindingVersion:String(r.binding_version),target:String(r.target),argumentDigest:String(r.argument_digest),risk:String(r.risk),observedAt:Number(r.observed_at??r.started_at),content:String(r.result_text)}));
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
  task(taskId:string,attemptId:string):GoalEvidence|null{
    const t=getTask(this.db,taskId),a=getAttempt(this.db,attemptId);
    if(!t||!a||a.taskId!==t.id||a.number!==t.attemptCount||!a.stopEvidence)return null;
    const facts:GoalEvidenceFact[]=[];
    const run=getRun(this.db,t.runId);
    if(run&&t.capabilities.includes('email.read')&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='goal_event_deliveries'").get()){
      const event=this.db.prepare("SELECT e.source_id,e.event_id,e.data_json FROM goal_event_deliveries d JOIN goal_source_events e ON e.source_id=d.source_id AND e.event_id=d.event_id WHERE d.goal_id=? AND d.trigger_key=? AND e.event_type='email.received'").get(run.goalId,run.triggerKey);
      if(event)facts.push({ref:'event:'+event.source_id+':'+event.event_id,kind:'read_receipt',capability:'email.read',text:'Verified inbox event metadata: '+this.sanitize(String(event.data_json))});
    }
    if(a.observation)facts.push({ref:'observation:'+a.id,kind:'observation',text:this.sanitize(a.observation).slice(0,60000)});
    for(const row of this.db.prepare("SELECT id,content FROM goal_artifacts WHERE attempt_id=? AND state IN ('staged','accepted')").all(a.id))facts.push({ref:'artifact:'+row.id,kind:'artifact',text:this.sanitize(String(row.content))});
    for(const row of this.db.prepare('SELECT id,capability,result_text FROM goal_read_receipts WHERE attempt_id=?').all(a.id))facts.push({ref:'read:'+row.id,kind:'read_receipt',text:String(row.result_text),capability:String(row.capability)});
    for(const row of this.db.prepare("SELECT i.id,i.evidence,i.operation_json FROM goal_action_intents i JOIN goal_action_attempts a ON a.action_id=i.id WHERE i.task_id=? AND i.state='confirmed' AND a.attempt_id=?").all(t.id,a.id)){
      const capability=row.operation_json?JSON.parse(String(row.operation_json)).capability:undefined;
      facts.push({ref:'action:'+row.id,kind:'action_receipt',text:String(row.evidence),capability});
    }
    return {criteria:t.acceptance,facts,requiredCapabilities:t.capabilities.filter(c=>c!=='goal.compute'&&!c.startsWith('goal.compute.')),requiresWrite:t.effectRisk==='possible_write'};
  }
  run(id:string):GoalEvidence|null{
    const r=getRun(this.db,id);
    if(!r)return null;
    const tasks=listTasks(this.db,id);
    if(tasks.some(t=>t.state!=='succeeded'||!t.acceptedEvidence))return null;
    const facts:GoalEvidenceFact[]=tasks.map(t=>({ref:'accepted:'+t.id,kind:'task_acceptance',text:this.sanitize(t.acceptedEvidence!)}));
    for(const t of tasks){
      const a=this.db.prepare('SELECT id FROM goal_attempts WHERE task_id=? AND number=?').get(t.id,t.attemptCount);
      if(a)facts.push(...(this.task(t.id,String(a.id))?.facts??[]));
    }
    return {criteria:r.definition.acceptance,facts,requiredCapabilities:(r.definition.requiredCapabilities??[]).filter(c=>c!=='goal.compute'&&!c.startsWith('goal.compute.')),requiresWrite:tasks.some(t=>t.effectRisk==='possible_write')};
  }
}

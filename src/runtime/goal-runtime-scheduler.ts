import {GoalModelOutputError} from '../contracts/goal-model-output.js';
import type {GoalRuntimePort} from '../contracts/goal-runtime-port.js';
import {scopeGoalForTrigger} from '../contracts/goal-runtime-types.js';
import type {GoalAttempt,GoalClaim,GoalRunSnapshot,GoalTaskSpec} from '../contracts/goal-runtime-types.js';
import type {GoalOccurrencePlanInput,GoalPlanClaim,GoalSchedulingPort,GoalVerificationClaim,GoalVerificationInput} from '../contracts/goal-scheduling-types.js';
import {GoalBudgetExceededError} from '../contracts/goal-budget.js';
import {goalProviderBlocker} from '../contracts/goal-provider-health.js';
import {validateGoalPlan} from '../domain/goals/goal-plan.js';
import {nextGoalDue} from '../domain/goals/goal-trigger.js';
interface Options{
  port:GoalRuntimePort;store:GoalSchedulingPort;
  plan(input:GoalOccurrencePlanInput):Promise<readonly GoalTaskSpec[]|null>;
  canModel?():boolean;canExecute?():boolean;shouldYield?():boolean;
  canPlan?(input:GoalOccurrencePlanInput):boolean;
  execute(claim:GoalClaim,signal:AbortSignal):Promise<void>;
  verify(input:GoalVerificationInput):Promise<string|null|{evidence:string|null;reason?:string}>;
  verified?(input:GoalVerificationInput,accepted:boolean):void;
  runAccepted?(run:GoalRunSnapshot,evidence:string):void;
  recoverStopped?(a:GoalAttempt):Promise<string|null>;
  ensureWorker?(runId:string,taskId:string):boolean|void;
  eligibleWorkers?(runId:string,taskId:string):readonly {id:string;revision:string}[];
  stopped?():boolean;fenceDeadOwners?():void;onError?(code:string):void;now?:()=>number;intervalMs?:number;maxConcurrent?:number;
}
export class GoalRuntimeScheduler{
  private timer?:NodeJS.Timeout;
  private readonly controller=new AbortController();
  private readonly running=new Map<string,{promise:Promise<void>;controller:AbortController;claim:GoalClaim}>();
  private readonly planning=new Map<string,Promise<void>>();
  private readonly recovering=new Map<string,Promise<void>>();
  private readonly backoff=new Map<string,number>();
  private readonly planRetries=new Map<string,{count:number;nextAt:number}>();
  private readonly verifyRetries=new Map<string,{count:number}>();
  private verifyingTask?:Promise<void>;
  private verifyingRun?:Promise<void>;
  private ticking?:Promise<void>;
  constructor(private readonly d:Options){}
  private now(){return (this.d.now??Date.now)();}
  private reportError(code:string,e:unknown){
    const detail=(e instanceof Error?`${e.name}: ${e.message}`:String(e)).replace(/\s+/g,' ').slice(0,240);
    this.d.onError?.(`${code}:${detail}`);
  }
  start(){
    if(this.timer||this.controller.signal.aborted)return;
    this.timer=setInterval(()=>{void this.tick();},this.d.intervalMs??1000).unref();
    void this.tick();
  }
  tick(){
    if(this.controller.signal.aborted)return Promise.resolve();
    this.ticking??=Promise.resolve().then(()=>this.cycle()).catch(e=>this.reportError('goal_scheduler_tick',e)).finally(()=>{this.ticking=undefined;});
    return this.ticking;
  }
  private collect(now:number){
    for(const g of this.d.port.listGoals()){
      if(g.state!=='active')continue;
      for(const trigger of g.definition.triggerSpec??[]){
        if(trigger.kind==='manual'||trigger.kind==='event')continue;
        const previous=this.d.store.cursor(g.definition.id,g.revision,trigger.id);
        const due=previous??nextGoalDue(trigger,g.definition.id.startsWith('legacy:')?Math.max(now,trigger.startAt-1):trigger.startAt-1);
        if(due===null)continue;
        if(due>now){
          if(previous===null)this.d.store.advanceCursor(g.definition.id,g.revision,trigger.id,null,due);
          continue;
        }
        this.d.port.enqueue(g.definition.id,trigger.id+':'+due,trigger.id,due);
        const next=nextGoalDue(trigger,now);
        if(next!==null)this.d.store.advanceCursor(g.definition.id,g.revision,trigger.id,previous,next);
      }
    }
  }
  private cycle(){
    const {port,store}=this.d,now=this.now();
    this.d.fenceDeadOwners?.();
    port.expireLeases(now);
    port.reconcileApprovals(now);
    port.reconcileWorkers(now);
    for(const active of this.running.values()){
      const run=port.getRun(active.claim.task.runId),attempt=port.attempts(active.claim.task.id).find(a=>a.id===active.claim.attempt.id);
      if(!run||run.mode!=='running'||attempt?.state==='interrupted'||this.d.stopped?.())active.controller.abort();
    }
    this.recover(now);
    if(this.d.stopped?.()||this.controller.signal.aborted)return;
    this.collect(now);
    if(!this.d.canModel||this.d.canModel())store.wakeProviderWaits(now);
    for(const blocked of store.blockedPlans(16)){
      const g=port.getGoal(blocked.goalId);
      if(blocked.reason==='goal_capability_unavailable'&&g?.state==='active'&&g.revision===blocked.goalRevision&&this.d.canPlan?.({occurrence:blocked,definition:scopeGoalForTrigger(g.definition,blocked.triggerId),signal:this.controller.signal}))store.wakePlan(blocked.goalId,blocked.key);
      else if(blocked.reason==='goal_plan_timeout'&&g?.state==='active'&&g.revision===blocked.goalRevision&&(!this.d.canModel||this.d.canModel())){
        const entry=this.planRetries.get(blocked.goalId+':'+blocked.key);
        if(entry&&entry.count<=2&&now>=entry.nextAt)store.wakePlan(blocked.goalId,blocked.key);
      }
    }
    const yielding=!!this.d.shouldYield?.();
    while(!yielding&&this.planning.size<2&&(!this.d.canModel||this.d.canModel())){
      const c=store.claimPlan(now,120000);
      if(!c)break;
      const key=c.occurrence.goalId+':'+c.occurrence.key;
      if(this.planning.has(key))break;
      const p=this.plan(c).finally(()=>this.planning.delete(key));
      this.planning.set(key,p);
    }
    if(!yielding)for(const row of store.runnableTasks(128)){
      if(this.running.size>=(this.d.maxConcurrent??7)||this.controller.signal.aborted)break;
      if(this.running.has(row.taskId))continue;
      if(this.d.canExecute&&!this.d.canExecute()){port.waitProvider?.(row.taskId,now);continue;}
      port.restoreProvider?.(row.taskId,now);
      if(this.d.ensureWorker?.(row.runId,row.taskId)===false){port.waitCapability?.(row.taskId,now);continue;}
      const claim=port.claim(row.taskId,now,30000,this.d.eligibleWorkers?.(row.runId,row.taskId));
      if(!claim)continue;
      const controller=new AbortController();
      const promise=Promise.resolve().then(()=>this.d.execute(claim,AbortSignal.any([controller.signal,this.controller.signal])))
        .catch(e=>{
          port.interrupt(claim.attempt.id,claim.attempt.leaseToken,this.now());
          this.reportError('goal_worker_failure',e);
        })
        .finally(()=>this.running.delete(row.taskId));
      this.running.set(row.taskId,{promise,controller,claim});
    }
    if(!yielding&&!this.verifyingTask&&(!this.d.canModel||this.d.canModel())){
      const c=store.claimVerification('task',now,120000);
      if(c)this.verifyingTask=this.verify(c).finally(()=>{this.verifyingTask=undefined;});
    }
    if(!yielding&&!this.verifyingRun&&(!this.d.canModel||this.d.canModel())){
      const c=store.claimVerification('run',now,120000);
      if(c)this.verifyingRun=this.verify(c).finally(()=>{this.verifyingRun=undefined;});
    }
  }
  private async plan(c:GoalPlanClaim){
    const {port,store}=this.d,g=port.getGoal(c.occurrence.goalId);
    const retryKey=c.occurrence.goalId+':'+c.occurrence.key;
    const planTimeout=AbortSignal.timeout(110000);
    try{
      if(!g||g.revision!==c.occurrence.goalRevision||g.state!=='active')return;
      if(c.tasks){
        this.planRetries.delete(retryKey);
        port.startRun(g.definition.id,c.occurrence.key,c.tasks,this.now());
        return;
      }
      const definition=scopeGoalForTrigger(g.definition,c.occurrence.triggerId);
      const input={occurrence:c.occurrence,definition,signal:AbortSignal.any([this.controller.signal,planTimeout])};
      if(this.d.canPlan&&!this.d.canPlan(input)){store.settlePlan(c,null,'goal_capability_unavailable',this.now());return;}
      const tasks=await this.d.plan(input);
      if(tasks){
        validateGoalPlan(tasks,definition.maxTasksPerRun);
        if(definition.requiredCapabilities?.some(cap=>!tasks.some(t=>t.capabilities.includes(cap))))throw Error('Missing required capability');
      }
      if(this.controller.signal.aborted)return;
      if(store.settlePlan(c,tasks,tasks?'validated':'goal_plan_requires_input',this.now())){
        if(tasks){this.planRetries.delete(retryKey);port.startRun(g.definition.id,c.occurrence.key,tasks,this.now());}
        else this.d.onError?.('goal_plan_requires_input:'+c.occurrence.goalId);
      }
    }catch(e){
      const timedOut=!this.controller.signal.aborted&&(planTimeout.aborted||(e instanceof Error&&(e.name==='TimeoutError'||e.name==='AbortError')));
      const reason=goalProviderBlocker(e)?'goal_provider_unavailable':e instanceof GoalBudgetExceededError?'goal_budget_exhausted':e instanceof GoalModelOutputError?'goal_plan_output_invalid':timedOut?'goal_plan_timeout':'goal_plan_failed';
      store.settlePlan(c,null,reason,this.now());
      if(reason==='goal_plan_timeout'){
        const count=(this.planRetries.get(retryKey)?.count??0)+1;
        if(count<=2){
          this.planRetries.set(retryKey,{count,nextAt:this.now()+count*10000});
          if(this.planRetries.size>256)this.planRetries.delete(this.planRetries.keys().next().value!);
        }
      }
      if(reason==='goal_plan_failed'||reason==='goal_plan_timeout'||reason==='goal_plan_output_invalid'){
        this.reportError(reason,e);
      }
    }
  }
  private async verify(c:GoalVerificationClaim){
    const run=this.d.port.getRun(c.runId);
    if(!run)return;
    const task=c.subject==='task'?this.d.port.listTasks(c.runId).find(t=>t.id===c.id):undefined,attempt=task?this.d.port.attempts(task.id).find(a=>a.id===c.attemptId):undefined;
    const verifyKey=c.subject+':'+c.id;
    const verifyTimeout=AbortSignal.timeout(110000);
    try{
      const input={claim:c,run,task,attempt,signal:AbortSignal.any([this.controller.signal,verifyTimeout])};
      // A confirmed external write is not proof of its missing output. Block without replaying the write or charging a verifier.
      if(c.subject==='run'&&!this.d.port.hasCommittedRunOutputs(run.id)||task?.outputs?.length&&(!attempt||!this.d.port.hasCommittedOutputs(task.id,attempt.id))){
        this.d.store.settleVerification(c,false,'declared_output_uncommitted',this.now());return;
      }
      const res=await this.d.verify(input);
      if(this.controller.signal.aborted)return;
      const evidence=typeof res==='string'||res===null?res:res.evidence;
      const rejectReason=typeof res==='object'&&res&&res.reason?res.reason:'acceptance_not_verified';
      const accepted=!!evidence&&(c.subject==='run'?this.d.port.acceptRun(c.id,evidence,this.now(),c.token):!!attempt&&this.d.port.acceptTask(c.id,attempt.id,evidence,this.now(),c.token));
      if(c.subject==='task')this.d.verified?.(input,accepted);
      if(accepted){
        this.verifyRetries.delete(verifyKey);
        if(c.subject==='run'){
          try{this.d.runAccepted?.(run,evidence!);}
          catch(e){this.reportError('goal_run_event_dispatch',e);}
        }
      }
      else this.d.store.settleVerification(c,false,rejectReason,this.now());
    }catch(e){
      const timedOut=!this.controller.signal.aborted&&(verifyTimeout.aborted||(e instanceof Error&&(e.name==='TimeoutError'||e.name==='AbortError')));
      const reason=goalProviderBlocker(e)?'goal_provider_unavailable':e instanceof GoalBudgetExceededError?'goal_budget_exhausted':e instanceof GoalModelOutputError?'goal_verifier_output_invalid':timedOut?'verifier_timeout':'verifier_unavailable';
      const settled=this.d.store.settleVerification(c,false,reason,this.now());
      if(settled&&reason==='verifier_timeout'){
        const count=(this.verifyRetries.get(verifyKey)?.count??0)+1;
        if(count<=2){
          this.verifyRetries.set(verifyKey,{count});
          if(this.verifyRetries.size>256)this.verifyRetries.delete(this.verifyRetries.keys().next().value!);
          this.d.store.wakeVerification(c.subject,c.id,this.now()+count*10000);
        }
      }
      if(reason==='verifier_unavailable'||reason==='verifier_timeout'||reason==='goal_verifier_output_invalid'){
        this.reportError(reason,e);
      }
    }
  }
  private recover(now:number){
    if(!this.d.recoverStopped)return;
    for(const a of this.d.port.pendingStops(64)){
      if(this.recovering.size>=2)break;
      if(this.running.has(a.taskId)||this.recovering.has(a.id)||(this.backoff.get(a.id)??0)>now)continue;
      const promise=Promise.resolve().then(async()=>{
        try{const evidence=await this.d.recoverStopped!(a);if(evidence&&this.d.port.confirmStopped(a.id,evidence,this.now())){this.backoff.delete(a.id);return;}}
        catch(e){this.reportError('goal_cleanup_failed',e);}
        this.backoff.set(a.id,this.now()+10000);
        if(this.backoff.size>256)this.backoff.delete(this.backoff.keys().next().value!);
      }).finally(()=>this.recovering.delete(a.id));
      this.recovering.set(a.id,promise);
    }
  }
  async dispose(){
    this.controller.abort();
    clearInterval(this.timer);
    for(const a of this.running.values())a.controller.abort();
    await this.ticking;
    await Promise.allSettled([...this.running.values()].map(a=>a.promise).concat([...this.planning.values(),...this.recovering.values(),...(this.verifyingTask?[this.verifyingTask]:[]),...(this.verifyingRun?[this.verifyingRun]:[])]));
  }
}

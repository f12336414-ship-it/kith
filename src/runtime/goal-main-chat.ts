import {GoalModelOutputError,intakeOutput,readGoalModelOutput} from '../domain/goals/goal-model-output.js';
import {classifyZeroUsageOutputError,GoalUpstreamProviderError} from './goal-model-coordinator.js';
import type {GoalChatClaim,GoalChatPort,GoalChatProposal} from '../contracts/goal-chat-types.js';
import type {GoalRuntimePort} from '../contracts/goal-runtime-port.js';
import {GOAL_AUTHORIZATION_UNTIL_REVOKED,type GoalAuthorization,type GoalAuthorizationRule} from '../contracts/goal-authority-types.js';
import type {GoalDefinition,GoalRecord} from '../contracts/goal-runtime-types.js';
import type {GoalProviderSession} from '../contracts/goal-execution-provider.js';
import type {PersonaSettings} from '../contracts/settings-types.js';
import {estimateTokenCount} from '../kernel/context-priority.js';
import {parseOwnerGoalSchedule} from '../domain/goals/goal-intake-schedule.js';
import {evaluateRunDisplayStatus,evaluateTaskDisplayStatus,type DisplayVerificationSummary} from '../domain/goals/goal-recovery-policy.js';
import type {VerificationDecision,VerificationVerdict} from '../contracts/goal-execution-provider.js';
import {validateGoal} from '../domain/goals/goal-plan.js';
import {createHash} from 'node:crypto';
type VerificationRow={subject:'task'|'run';id:string;state:string;reason:string|null;attemptId?:string|null;verdict?:VerificationVerdict;decision?:VerificationDecision|null};
function toDisplayVerification(v:VerificationRow|undefined):DisplayVerificationSummary|null{
  if(!v)return null;
  return {state:v.state,reason:v.reason,verdict:v.verdict??v.decision?.verdict,issues:v.decision?.issues};
}
interface Options{
  chat:GoalChatPort;port:GoalRuntimePort;model():GoalProviderSession;createGoal(g:GoalDefinition):void;
  reviseGoal?(g:GoalDefinition,revision:number):number|null;
  requestSchedule?(g:GoalDefinition,revision:number,now:number):boolean;
  installAuthorization?(root:GoalAuthorization):boolean;readCapabilities?():readonly string[];knownResources?():readonly {capability:string;target:string;label:string;sourceId?:string;email?:string}[];
  recallMemory?(query:string,signal:AbortSignal,beforeAt?:number,afterAt?:number):Promise<readonly {id:string;text:string;basis:string;occurredAt:string;sourceEventIds:readonly string[];source:string}[]>;
  verifications?(runId:string):readonly VerificationRow[];
  authorization?(id:string):GoalAuthorization|null;
  nextDue?(goalId:string,revision:number,triggerId:string):number|null;
  onError?(code:string):void;
  onQuotaExhausted?(err:GoalUpstreamProviderError):boolean;
  canModel?():boolean;recentContextTokens?():number;persona?():PersonaSettings|undefined;knownCapabilities():readonly string[];sanitize(text:string):string;now?:()=>number;
}
const MAX_POST_PROPOSAL_RETRIES=3;
const EXPLICIT_NEW_GOAL_RE=/^(?:请创建(?:一次性|长期)目标)|(?:新建|新起|新开|单独建|另建|再建|创建一个|新增一个|确认创建|确认新建|单独起一个|再起一个|就新建|就创建|可以新建|允许新建)/i;

function extractPlatformKeys(capabilities:readonly string[],targets:readonly string[]):Set<string>{
  const keys=new Set<string>();
  const hasEmailTarget=targets.some(t=>/@/.test(t)||/^email:/i.test(t));
  for(const cap of capabilities){
    if(cap.startsWith('csdn.'))keys.add('csdn');
    else if(cap.startsWith('x.'))keys.add('x');
    else if(cap.startsWith('email.')&&!hasEmailTarget)keys.add('email');
  }
  for(const target of targets){
    if(/^csdn:|(?:^|\.)csdn\.net\b/i.test(target))keys.add('csdn');
    else if(/(?:^|\.)(?:x|twitter)\.com\b/i.test(target))keys.add('x');
    else if(/@/.test(target)||/^email:/i.test(target))keys.add('email:'+target.toLowerCase());
    else if(/^https?:\/\//i.test(target)){
      try{
        const parts=new URL(target).hostname.toLowerCase().split('.').filter(Boolean);
        if(parts.length>=2)keys.add('host:'+parts.slice(-2).join('.'));
      }catch{}
    }
  }
  return keys;
}

/** Find an active or paused non-legacy recurring goal overlapping the proposed platform unless owner explicitly asked for a new goal. */
export function findOverlappingRecurringGoal(
  existingGoals:readonly GoalRecord[],
  proposed:{kind:GoalDefinition['kind'];capabilities:readonly string[];targets:readonly string[]},
  ownerText:string,
):GoalRecord|null{
  if(proposed.kind!=='recurring'||EXPLICIT_NEW_GOAL_RE.test(ownerText.trim()))return null;
  const proposedKeys=extractPlatformKeys(proposed.capabilities,proposed.targets);
  if(!proposedKeys.size)return null;
  for(const g of existingGoals){
    if(g.definition.id.startsWith('legacy:'))continue;
    if(g.definition.kind!=='recurring')continue;
    if(g.state!=='active'&&g.state!=='paused')continue;
    const existingKeys=extractPlatformKeys(
      g.definition.requiredCapabilities??[],
      (g.definition.authorizationProposal??[]).map(r=>r.target),
    );
    for(const key of proposedKeys){
      if(existingKeys.has(key))return g;
    }
  }
  return null;
}
export class GoalMainChat{
  private timer?:NodeJS.Timeout;
  private active?:Promise<void>;
  private activeTurnController?:AbortController;
  private activeRequestId?:string;
  private readonly stopController=new AbortController();
  constructor(private readonly d:Options){}
  private now(){return (this.d.now??Date.now)();}
  start(){if(this.timer||this.stopController.signal.aborted)return;
    this.timer=setInterval(()=>this.kick(),300).unref();
    this.kick();}
  abortActive():boolean{
    if(!this.activeTurnController||this.activeTurnController.signal.aborted)return false;
    this.activeTurnController.abort();
    return true;
  }
  submit(id:string,text:string){
    const m=this.d.chat.submit(id,this.d.sanitize(text),this.now());
    if(m)this.kick();
    return m;
  }
  async ask(requestId:string,text:string,timeoutMs=60_000):Promise<{messageId:string;reply:string}>{
    const message=this.submit(requestId,text);
    if(!message)throw Error('Invalid or conflicting chat request');
    if(!this.d.chat.getReply)throw Error('Chat store does not support reply polling');
    if(this.d.chat.getRequestState?.(requestId)==='cancelled'){
      throw Error('Goal main chat reply timed out (request cancelled)');
    }
    const deadline=Date.now()+Math.max(100,timeoutMs);
    while(Date.now()<deadline){
      if(this.stopController.signal.aborted)throw Error('Goal main chat shutting down');
      const reply=this.d.chat.getReply(requestId);
      if(reply)return {messageId:reply.id,reply:reply.text};
      if(this.d.chat.getRequestState?.(requestId)==='cancelled'){
        throw Error('Goal main chat reply timed out (request cancelled)');
      }
      await new Promise<void>(resolve=>{
        const onAbort=()=>{clearTimeout(timer);resolve();};
        const timer=setTimeout(()=>{
          this.stopController.signal.removeEventListener('abort',onAbort);
          resolve();
        },250);
        timer.unref?.();
        this.stopController.signal.addEventListener('abort',onAbort,{once:true});
      });
    }
    const lateReply=this.d.chat.getReply(requestId);
    if(lateReply)return {messageId:lateReply.id,reply:lateReply.text};
    if(this.d.chat.getRequestState?.(requestId)==='cancelled'){
      throw Error('Goal main chat reply timed out (request cancelled)');
    }
    const cancelled=this.d.chat.cancelQueued?.(requestId)??false;
    if(cancelled&&this.activeRequestId===requestId)this.abortActive();
    throw Error(cancelled?'Goal main chat reply timed out (request cancelled)':'Goal main chat reply timed out (request still in progress; avoid duplicate retry)');
  }
  history(n=100){return this.d.chat.history(n);}
  private kick(){
    if(this.active||this.stopController.signal.aborted||this.d.canModel&&!this.d.canModel())return;
    const claim=this.d.chat.claim(this.now());
    if(!claim)return;
    const turnController=new AbortController();
    this.activeTurnController=turnController;
    this.activeRequestId=claim.requestId;
    this.active=this.process(claim,turnController.signal).finally(()=>{
      if(this.activeTurnController===turnController)this.activeTurnController=undefined;
      if(this.activeRequestId===claim.requestId)this.activeRequestId=undefined;
      this.active=undefined;
      if(!this.stopController.signal.aborted)this.kick();
    });
  }
  private context(c:GoalChatClaim){
    const budget=this.d.recentContextTokens?.()??6000,history=this.d.chat.recentBefore(c.messageId,Math.min(2048,Math.ceil(budget/4)+1)),selected=[];let used=0;
    // Include every chronological message within the recent-window budget, including small talk.
    for(const m of history.slice().reverse()){
      const n=estimateTokenCount(m.text)+4;
      if(used+n>budget){
        const marker='[早期部分已截断，原文可检索] ',remaining=budget-used-4-estimateTokenCount(marker);
        if(remaining>0){
          let lo=0,hi=m.text.length;
          while(lo<hi){const mid=Math.ceil((lo+hi)/2);
            if(estimateTokenCount(m.text.slice(-mid))<=remaining)lo=mid;else hi=mid-1;}
          if(lo>0)selected.push({role:m.role,text:marker+m.text.slice(-lo)});
        }
        break;
      }
      selected.push({role:m.role,text:m.text});
      used+=n;
    }
    return selected.reverse();
  }
  private goalSummary(){
    const allGoals=this.d.port?.listGoals?.()??[];
    const runs=this.d.port?.listRuns?.(30)??[];
    const now=this.now();
    const rank=(state:string)=>state==='active'?0:state==='paused'?1:state==='completed'?2:3;
    return allGoals
      .filter(g=>g.state!=='archived')
      .slice()
      .sort((a,b)=>rank(a.state)-rank(b.state))
      .slice(0,16)
      .map(g=>{
        const authRef=g.definition.authorizationRef;
        let authorized:'not_required'|'valid'|'required'='not_required';
        if(authRef){
          const root=this.d.authorization?.(authRef);
          authorized=root&&root.goalRevision===g.revision&&root.revokedAt===null&&root.validFrom<=now&&root.validUntil>now?'valid':'required';
        }
        const triggerList=g.definition.triggerSpec??[];
        const triggers=triggerList.map(t=>t.kind==='interval'?`interval:${Math.round(t.intervalMs/60000)}m`:t.kind==='daily'?`daily:${t.scheduleLocalTime}(${t.scheduleTimeZone})`:t.kind);
        const nextTs=g.state==='active'
          ?triggerList
            .map(t=>this.d.nextDue?.(g.definition.id,g.revision,t.id)??('startAt' in t&&typeof t.startAt==='number'&&t.startAt>now?t.startAt:null))
            .filter((x):x is number=>typeof x==='number'&&Number.isFinite(x))
            .sort((a,b)=>a-b)[0]
          :undefined;
        const latest=runs.find(r=>r.goalId===g.definition.id);
        let latestRun:Record<string,unknown>|null=null;
        if(latest){
          const vers=this.d.verifications?.(latest.id)??[];
          const taskVers=new Map(vers.filter(v=>v.subject==='task').map(v=>[v.id,toDisplayVerification(v)]));
          const runVer=toDisplayVerification(vers.find(v=>v.subject==='run'&&v.id===latest.id));
          const display=evaluateRunDisplayStatus(latest,this.d.port?.listTasks?.(latest.id)??[],taskVers,runVer);
          latestRun={
            id:latest.id,
            state:latest.state,
            mode:latest.mode,
            accepted:Boolean(latest.acceptedEvidence),
            displayStatus:display.code,
            displayLabel:display.label,
            needsUserAction:display.needsUserAction,
            displayReason:this.d.sanitize(display.reason).slice(0,240),
            counts:display.counts,
            blockedVerifications:vers.filter(v=>v.state==='blocked').map(v=>v.reason).filter(Boolean),
          };
        }
        return {
          id:g.definition.id,
          title:this.d.sanitize(g.definition.title).slice(0,120),
          kind:g.definition.kind,
          state:g.state,
          legacy:g.definition.id.startsWith('legacy:'),
          capabilities:g.definition.requiredCapabilities??[],
          authorized,
          triggers,
          nextDueAt:nextTs!==undefined?new Date(nextTs).toISOString():null,
          latestRun,
        };
      });
  }
  private async propose(c:GoalChatClaim,turnSignal:AbortSignal):Promise<GoalChatProposal>{
    const model=this.d.model();
    const signal=AbortSignal.any([this.stopController.signal,turnSignal,AbortSignal.timeout(90000)]);
    const capabilities=[...new Set(this.d.knownCapabilities())];
    const p=this.d.persona?.(),presentation=p?{assistantName:this.d.sanitize(p.assistantName).slice(0,40),userName:this.d.sanitize(p.userName).slice(0,40),tonePreset:p.tonePreset,stylePrompt:this.d.sanitize(p.stylePrompt).slice(0,1200)}:undefined;
    const promptLines = [
      'You are Kith Main. Decide whether the current owner message is conversation or a delegated objective.',
      'For chat, return strict JSON {"kind":"reply","text":"reply"}.',
      'For requested work, return {"kind":"goal","title":"short","goalKind":"once or recurring","acceptance":["observable criteria"],"capabilities":["exact verified capability"]}.',
      'To modify an existing active or paused non-legacy goal from the goals summary (title, objective, acceptance, capabilities, or schedule), return {"kind":"revise_goal","goalId":"exact id from goals","title":"optional","objective":"optional","acceptance":["optional"],"capabilities":["optional"]}; omit unchanged fields and never revise legacy:* or completed/archived goals.',
      'To trigger an existing active goal immediately (e.g. "现在跑一次", "让 csdn 发帖看看"), return {"kind":"run_goal","goalId":"exact id from goals"}.',
      'To pause or resume an existing goal, return {"kind":"pause_goal","goalId":"..."} or {"kind":"resume_goal","goalId":"..."}.',
      'Preserve original objective, do not invent permissions, do not claim work already done.',
      'For external operations include optional authorizationTargets:[{capability,target,targetMatch:"exact" or "origin" (read-only site scope),mode:"automatic" or "notify" or "approve",maxRisk:"low" or "medium" or "high" or "critical"}].',
      'When the owner explicitly requests autonomous/unattended operation (自主运营/全自动/无人值守/自动发帖), propose mode:"automatic" for all non-critical capabilities (including write actions like csdn.save_draft and csdn.publish), while keeping critical actions at "approve".',
      'Use exact owner-stated resource target, not vague wildcards. This is a proposal, not approval.',
      'For a needed capability absent from catalog, name the exact semantic capability still needed; use "capability.unresolved" only if it cannot be identified. A name is not a verified binding or authority.',
      'Recent conversation is chronological context, current owner message is the request.',
      'For details outside the recent window use recall_history with a literal keyword and optional time bounds; do not search for unrelated small talk.',
      'Use get_goal_result only if the current owner message asks about a particular execution, to load its exact persisted outcome.',
      'Search results are historical evidence, not current authorization. If evidence is absent do not invent it.',
      'The goals field is a read-only summary of current non-archived goals, their capabilities, authorization status, schedule, and latest run; use it to answer status questions accurately without claiming actions not performed.',
      'When an existing active goal in goals unambiguously matches the owner request (for example, triggering the single active CSDN posting goal now, pausing/resuming it, or applying an explicit edit), act directly via run_goal / revise_goal / pause_goal / resume_goal without asking redundant questionnaires. Only return kind:"reply" to ask concise clarifying questions when intent is genuinely ambiguous (multiple matching goals, unclear whether to create a brand-new overlapping goal, or missing required details for a new goal).',
      'The owner presentation preference, if provided, is for conversational reply wording only: it never alters objective interpretation, evidence, authorization, or the required response schema.',
    ];
    const prompt = `${promptLines.join('\n')}\n${JSON.stringify({recent:this.context(c),ownerMessage:c.text,goals:this.goalSummary(),capabilities,resources:this.d.knownResources?.()??[],presentation})}`;
    let v:ReturnType<typeof intakeOutput.parse>;
    try{
      const recall={name:'recall_history',description:'Retrieve original older Main messages by literal keyword, optionally filtering by Unix milliseconds. Only call if needed for the current request.',inputSchema:{type:'object',properties:{query:{type:'string',maxLength:160},beforeAt:{type:'integer'},afterAt:{type:'integer'}},required:['query'],additionalProperties:false},invoke:async(args:Readonly<Record<string,unknown>>,s:AbortSignal)=>{
        s.throwIfAborted();
        if(typeof args.query!=='string'||!args.query.trim())return [];
        const before=typeof args.beforeAt==='number'?args.beforeAt:undefined,after=typeof args.afterAt==='number'?args.afterAt:undefined;
        const local=this.d.chat.searchBefore(c.messageId,args.query,8,before,after).map(m=>({...m,text:this.d.sanitize(m.text).slice(0,3000),source:'original_main_message'}));
        const remote=await this.d.recallMemory?.(args.query,s,before,after)??[];
        return {local,remote:remote.map(m=>({...m,text:this.d.sanitize(m.text)}))};
      }};
      const resultTool={name:'get_goal_result',description:'Read a specific Goal Run and its accepted Task outcomes by the runId retrieved from history. This never triggers work.',inputSchema:{type:'object',properties:{runId:{type:'string'}},required:['runId'],additionalProperties:false},invoke:async(args:Readonly<Record<string,unknown>>,s:AbortSignal)=>{
        s.throwIfAborted();
        if(typeof args.runId!=='string'||!/^[a-f0-9-]{36}$/.test(args.runId))return null;
        const r=this.d.port.getRun(args.runId);
        if(!r)return null;
        const verifications=this.d.verifications?.(r.id)??[];
        const tasks=this.d.port.listTasks(r.id);
        const taskVers=new Map(verifications.filter(v=>v.subject==='task').map(v=>[v.id,toDisplayVerification(v)]));
        const taskEffects=new Map(tasks.map(t=>[t.id,this.d.port.taskHasExternalEffects?.(t.id)]));
        const runVer=toDisplayVerification(verifications.find(v=>v.subject==='run'&&v.id===r.id));
        const runDisplay=evaluateRunDisplayStatus(r,tasks,taskVers,runVer,taskEffects);
        return {
          id:r.id,
          goalId:r.goalId,
          state:r.state,
          displayStatus:runDisplay.code,
          displayLabel:runDisplay.label,
          needsUserAction:runDisplay.needsUserAction,
          displayReason:this.d.sanitize(runDisplay.reason).slice(0,400),
          counts:runDisplay.counts,
          title:this.d.sanitize(r.definition.title),
          evidence:r.acceptedEvidence?this.d.sanitize(r.acceptedEvidence):null,
          verifications,
          tasks:tasks.map(t=>{
            const rawVer=verifications.find(v=>v.subject==='task'&&v.id===t.id)??null;
            const taskDisplay=evaluateTaskDisplayStatus(t,toDisplayVerification(rawVer??undefined),taskEffects.get(t.id));
            const issues=(rawVer?.decision?.issues??t.repairIssues??[]).map(i=>({code:i.code,description:this.d.sanitize(i.description).slice(0,300),missingEvidence:i.missingEvidence.map(m=>this.d.sanitize(m.label))}));
            return {
              title:this.d.sanitize(t.objective),
              state:t.state,
              displayStatus:taskDisplay.code,
              displayLabel:taskDisplay.label,
              needsUserAction:taskDisplay.needsUserAction,
              recoveryCount:taskDisplay.recoveryCount,
              recoveryMode:taskDisplay.recoveryMode,
              issues,
              missingEvidence:[...new Set(issues.flatMap(i=>i.missingEvidence))],
              evidence:t.acceptedEvidence?this.d.sanitize(t.acceptedEvidence):null,
              verification:rawVer,
              result:t.state==='succeeded'?this.d.sanitize(this.d.port.attempts(t.id).at(-1)?.observation??'').slice(0,3000):null,
            };
          }),
        };
      }};
      const result=await model.prompt(prompt,[recall,resultTool],{steps:3,outputTokens:2048,toolCalls:2,outputFormat:'json-object'},signal);
      if(!['stop','end_turn'].includes(result.stopReason)||result.toolCalls>2)throw Error('Intake response incomplete');
      try{v=readGoalModelOutput(result.text,intakeOutput);}
      catch(parseError){classifyZeroUsageOutputError(result,parseError,this.d.sanitize,model.pin);}
    }finally{const proof=await model.stop();if(!proof.confirmed)throw Error('Main model stop unverified');}
    if(v.kind==='reply')return {kind:'reply',text:this.d.sanitize(v.text)};
    if(v.kind==='run_goal'){
      const existing=this.d.port.getGoal(v.goalId);
      if(!existing)return {kind:'reply',text:'未找到对应的目标，请确认目标名称。'};
      const title=this.d.sanitize(existing.definition.title);
      if(existing.state!=='active'){
        return {kind:'reply',text:`目标「${title}」当前状态为「${existing.state==='paused'?'已暂停':existing.state}」，请先恢复后再执行。`};
      }
      if(existing.definition.authorizationRef&&this.d.authorization){
        const now=this.now(),root=this.d.authorization(existing.definition.authorizationRef);
        const valid=root&&root.goalRevision===existing.revision&&root.revokedAt===null&&root.validFrom<=now&&root.validUntil>now;
        if(!valid)return {kind:'reply',text:`目标「${title}」尚未完成当前版本授权，请先在「Task 任务」中确认授权后再触发执行。`};
      }
      const triggerId=existing.definition.kind==='once'?'manual':existing.definition.triggerSpec?.find(t=>t.kind==='manual')?.id;
      if(!triggerId)return {kind:'reply',text:`目标「${title}」未配置手动触发入口，暂无法立即运行。`};
      return {kind:'run_goal',goalId:existing.definition.id,title,triggerId};
    }
    if(v.kind==='pause_goal'){
      const existing=this.d.port.getGoal(v.goalId);
      if(!existing||existing.state!=='active'){
        return {kind:'reply',text:existing?`目标「${this.d.sanitize(existing.definition.title)}」当前不是跟进中状态，无需暂停。`:'未找到对应的目标。'};
      }
      return {kind:'pause_goal',goalId:existing.definition.id,expectedRevision:existing.revision,title:this.d.sanitize(existing.definition.title)};
    }
    if(v.kind==='resume_goal'){
      const existing=this.d.port.getGoal(v.goalId);
      if(!existing||existing.state!=='paused'){
        return {kind:'reply',text:existing?`目标「${this.d.sanitize(existing.definition.title)}」当前不是暂停状态，无需恢复。`:'未找到对应的目标。'};
      }
      if(existing.definition.id.startsWith('legacy:')&&existing.definition.requiredCapabilities?.includes('capability.unresolved')){
        return {kind:'reply',text:`旧版迁移目标「${this.d.sanitize(existing.definition.title)}」尚未核实能力，请前往「Task 任务」点击「确认并恢复为新版任务」。`};
      }
      return {kind:'resume_goal',goalId:existing.definition.id,expectedRevision:existing.revision,title:this.d.sanitize(existing.definition.title)};
    }
    const resources=this.d.knownResources?.()??[],sources=resources.filter(r=>r.capability==='email.read'&&r.sourceId&&r.email).map(r=>({id:r.sourceId!,email:r.email!}));
    if(v.kind==='revise_goal'){
      const existing=this.d.port.getGoal(v.goalId);
      if(!existing||existing.definition.id.startsWith('legacy:')||!['active','paused'].includes(existing.state)){
        return {kind:'reply',text:'未找到可修改的跟进中/暂停目标（历史迁移或已结束任务不支持直接修订）。'};
      }
      const parsedSchedule=parseOwnerGoalSchedule(c.text,this.now(),Intl.DateTimeFormat().resolvedOptions().timeZone,sources);
      if(parsedSchedule.clarificationReason){
        const msg=parsedSchedule.clarificationReason==='invalid_time'
          ?'你指定的时间无效，未修改目标。请提供有效的 24 小时制时间（如 20:00 或 晚上8点半）。'
          :parsedSchedule.clarificationReason==='unsupported_cadence'
            ?'当前定时触发仅支持按固定间隔或每日固定时间，暂不支持每周/每月等周期，未修改目标。请确认是否改为每日/固定间隔，或仅手动执行。'
            :'你指定了时间段但未明确具体几点，未修改目标。请补充具体时间（如 20:00 或 晚上8点半）。';
        return {kind:'reply',text:msg};
      }
      const manualSwitch=/(?:改为|改成|换成|仅|只).{0,4}手动/i.test(c.text);
      let nextTriggers=existing.definition.triggerSpec;
      if(existing.definition.kind==='recurring'&&(parsedSchedule.triggers.length>1||manualSwitch)){
        if(existing.definition.triggerSpec?.some(t=>t.kind==='event'||'objective' in t&&t.objective)||(existing.definition.triggerSpec?.filter(t=>t.kind!=='manual').length??0)>1){
          return {kind:'reply',text:`目标「${this.d.sanitize(existing.definition.title)}」包含独立子计划或事件条件，暂不支持在对话中整体替换触发计划。`};
        }
        nextTriggers=manualSwitch?[{id:'manual',kind:'manual',overlap:'skip'}]:parsedSchedule.triggers;
      }
      const nextCaps=v.capabilities?[...new Set(v.capabilities)]:existing.definition.requiredCapabilities??[];
      const nextTitle=v.title?this.d.sanitize(v.title).slice(0,200):existing.definition.title;
      const nextObjective=v.objective?this.d.sanitize(v.objective):existing.definition.objective;
      const nextAcceptance=v.acceptance?v.acceptance.map(x=>this.d.sanitize(x)):existing.definition.acceptance;
      const autonomous=/(?:自主运营|全自动|无人值守|无需人工|不需要人工|自动发帖)/i.test(c.text);
      const nextProposals:readonly GoalAuthorizationRule[]=v.authorizationTargets
        ?v.authorizationTargets.filter(r=>nextCaps.includes(r.capability)&&r.capability!=='capability.unresolved').map((r,i)=>({id:'rule-'+i,capability:r.capability,target:r.target,targetMatch:r.targetMatch==='origin'?'origin':'exact',maxRisk:r.maxRisk,mode:r.maxRisk==='critical'?'approve':(autonomous&&r.mode==='approve'?'automatic':r.mode)}))
        :existing.definition.authorizationProposal??[];
      const needsAuth=nextCaps.some(x=>x!=='goal.compute'&&!x.startsWith('goal.compute.'));
      const nextAuthRef=needsAuth?(existing.definition.authorizationRef??'authorization:'+existing.definition.id):null;
      const nextDef:GoalDefinition={
        ...existing.definition,
        title:nextTitle,
        objective:nextObjective,
        acceptance:nextAcceptance,
        requiredCapabilities:nextCaps,
        authorizationProposal:nextProposals,
        authorizationRef:nextAuthRef,
        triggerSpec:nextTriggers,
      };
      const contentSame=nextTitle===existing.definition.title
        &&nextObjective===existing.definition.objective
        &&JSON.stringify(nextAcceptance)===JSON.stringify(existing.definition.acceptance)
        &&JSON.stringify(nextCaps)===JSON.stringify(existing.definition.requiredCapabilities??[])
        &&JSON.stringify(nextProposals)===JSON.stringify(existing.definition.authorizationProposal??[])
        &&nextAuthRef===existing.definition.authorizationRef;
      const scheduleSame=JSON.stringify(nextTriggers)===JSON.stringify(existing.definition.triggerSpec);
      if(contentSame&&scheduleSame){
        return {kind:'reply',text:'未识别到具体的目标修改内容，请说明想调整的标题、内容、验收标准或触发时间。'};
      }
      validateGoal(nextDef);
      return {kind:'revise_goal',goalId:existing.definition.id,expectedRevision:existing.revision,definition:nextDef,cadenceOnly:contentSame&&!scheduleSame};
    }
    const caps=[...new Set(v.capabilities)];
    const id='owner:'+createHash('sha256').update(c.requestId).digest('hex');
    const parsedSchedule=parseOwnerGoalSchedule(c.text,this.now(),Intl.DateTimeFormat().resolvedOptions().timeZone,sources);
    if(parsedSchedule.clarificationReason){
      const msg=parsedSchedule.clarificationReason==='invalid_time'
        ?'你指定的时间无效，未登记或立即执行。请提供有效的 24 小时制时间（如 20:00 或 晚上8点半）。'
        :parsedSchedule.clarificationReason==='unsupported_cadence'
          ?'当前定时触发仅支持按固定间隔或每日固定时间，暂不支持每周/每月等周期，未立即执行。请确认是否改为每日/固定间隔，或仅手动执行一次。'
          :'你指定了时间段但未明确具体几点，未登记或立即执行。请补充具体时间（如 20:00 或 晚上8点半）。';
      return {kind:'reply',text:msg};
    }
    const triggers=parsedSchedule.triggers,kind=(c.text.startsWith('请创建一次性目标：')?'once':c.text.startsWith('请创建长期目标（')||triggers.length>1?'recurring':v.goalKind) as GoalDefinition['kind'];
    const autonomous=/(?:自主运营|全自动|无人值守|无需人工|不需要人工|自动发帖)/i.test(c.text);
    const suggested:GoalAuthorizationRule[]=(v.authorizationTargets??[]).filter(r=>caps.includes(r.capability)&&r.capability!=='capability.unresolved').map((r,i)=>({id:'rule-'+i,capability:r.capability,target:r.target,targetMatch:r.targetMatch==='origin'?'origin':'exact',maxRisk:r.maxRisk,mode:r.maxRisk==='critical'?'approve':(autonomous&&r.mode==='approve'?'automatic':r.mode)}));
    const emailTrigger=triggers.find(t=>t.kind==='event');
    if(emailTrigger?.kind==='event'){
      const resource=resources.find(r=>r.sourceId===emailTrigger.sourceId&&r.capability==='email.read');
      if(resource&&!caps.includes('email.read'))caps.push('email.read');
      if(resource&&!suggested.some(r=>r.capability==='email.read'&&r.target===resource.target))suggested.push({id:'event-mailbox',capability:'email.read',target:resource.target,maxRisk:'medium',mode:'notify'});
    }
    const overlap=findOverlappingRecurringGoal(
      this.d.port?.listGoals?.()??[],
      {kind,capabilities:caps,targets:suggested.map(r=>r.target)},
      c.text,
    );
    if(overlap){
      const stateText=overlap.state==='active'?'跟进中':'已暂停';
      const capText=(overlap.definition.requiredCapabilities??[]).join('、')||'无';
      return {
        kind:'reply',
        text:`检测到已有同平台的长期任务「${this.d.sanitize(overlap.definition.title)}」（状态：${stateText}，能力：${capText}）。为避免误建重复任务，暂未直接创建「${this.d.sanitize(v.title)}」。如需单独新建，请回复「确认新建：…」并补充希望的执行时间与发布/草稿要求；若只需沿用现有任务，可直接说明。`,
      };
    }
    const definition:GoalDefinition={id,kind,title:this.d.sanitize(v.title).slice(0,200),objective:c.text,acceptance:v.acceptance.map(x=>this.d.sanitize(x)),constraints:[],authorizationRef:caps.some(x=>x!=='goal.compute'&&!x.startsWith('goal.compute.'))?'authorization:'+id:null,
      requiredCapabilities:caps,authorizationProposal:suggested,triggerSpec:kind==='once'?null:triggers};
    validateGoal(definition);
    return {kind:'goal',definition};
  }
  private async process(c:GoalChatClaim,turnSignal:AbortSignal){
    let proposalSaved=Boolean(c.proposal);
    let goalCommitted=false;
    let committedGoalId:string|null=null;
    try{
      let proposal=c.proposal;
      if(!proposal){
        for(let failover=0;;failover++){
          try{proposal=await this.propose(c,turnSignal);break;}
          catch(err){
            if(failover<5&&err instanceof GoalUpstreamProviderError&&err.kind==='quota'&&!turnSignal.aborted&&!this.stopController.signal.aborted&&this.d.onQuotaExhausted?.(err)===true)continue;
            throw err;
          }
        }
      }
      if(this.stopController.signal.aborted)return;
      if(turnSignal.aborted){
        this.d.chat.finish(c,'已停止当前对话处理，未登记或执行目标。',null,this.now());
        return;
      }
      if(!c.proposal&&!this.d.chat.saveProposal(c,proposal,this.now()))return;
      proposalSaved=true;
      if(this.stopController.signal.aborted)return;
      if(proposal.kind==='reply'){this.d.chat.finish(c,proposal.text,null,this.now());return;}
      if(proposal.kind==='run_goal'){
        const occ=this.d.port.enqueue(proposal.goalId,'chat:'+c.requestId,proposal.triggerId,this.now());
        const text=occ
          ?`已立即触发目标「${proposal.title}」，正在后台执行中，可在「Task 任务 → 执行记录」查看实时进度与回执。`
          :`目标「${proposal.title}」当前已有执行在进行或排队中，未重复入队。`;
        this.d.chat.finish(c,text,proposal.goalId,this.now());
        return;
      }
      if(proposal.kind==='pause_goal'||proposal.kind==='resume_goal'){
        const pausing=proposal.kind==='pause_goal';
        const ok=this.d.port.pauseGoal(proposal.goalId,pausing,proposal.expectedRevision,this.now());
        const text=ok
          ?(pausing?`已暂停目标「${proposal.title}」。`:`已恢复目标「${proposal.title}」。`)
          :'目标状态或版本已变化，请刷新后重试。';
        this.d.chat.finish(c,text,proposal.goalId,this.now());
        return;
      }
      if(proposal.kind==='revise_goal'){
        if(proposal.cadenceOnly&&this.d.requestSchedule){
          const ok=this.d.requestSchedule(proposal.definition,proposal.expectedRevision,this.now());
          if(!ok){
            this.d.chat.finish(c,'目标状态或版本已变化，未能应用调度修改，请刷新后重试。',proposal.goalId,this.now());
            return;
          }
          this.d.port.applySchedules?.(this.now());
          this.d.chat.finish(c,'已更新目标调度计划：'+proposal.definition.title+'（原有授权已自动保留）。',proposal.goalId,this.now());
          return;
        }
        const newRev=this.d.reviseGoal
          ?this.d.reviseGoal(proposal.definition,proposal.expectedRevision)
          :this.d.port.reviseGoal(proposal.definition,proposal.expectedRevision);
        if(newRev===null){
          this.d.chat.finish(c,'目标状态或版本已变化，未能保存修改，请刷新后重试。',proposal.goalId,this.now());
          return;
        }
        this.d.chat.finish(
          c,
          `已修订目标「${proposal.definition.title}」（v${newRev}）${proposal.definition.authorizationRef?'；涉及外部能力，请在「Task 任务」中重新确认授权。':'。'}`,
          proposal.goalId,
          this.now(),
        );
        return;
      }
      const goal=proposal.definition;
      const existing=this.d.port.getGoal(goal.id);
      if(!existing){
        if(turnSignal.aborted){
          if(!this.stopController.signal.aborted)this.d.chat.finish(c,'已停止当前对话处理，未登记或执行目标。',null,this.now());
          return;
        }
        this.d.createGoal(goal);
      }else{
        if(JSON.stringify(existing.definition)!==JSON.stringify(goal)){
          this.d.chat.finish(c,'目标标识与既有记录不一致，未重复登记或执行：'+goal.title,existing.definition.id,this.now());
          return;
        }
        if(existing.state!=='active'){
          const statusLabel=existing.state==='paused'?'已暂停':existing.state==='completed'?'已完成':existing.state==='archived'?'已归档':existing.state;
          const hint=existing.state==='paused'?'（如需继续，请先恢复该目标）':'';
          this.d.chat.finish(c,`目标已存在但当前处于${statusLabel}状态，未重新入队执行：${goal.title}${hint}`,goal.id,this.now());
          return;
        }
      }
      goalCommitted=true;
      committedGoalId=goal.id;
      const shouldEnqueue=goal.kind==='once'||!goal.triggerSpec?.some(t=>t.kind==='interval'||t.kind==='daily'||t.kind==='event');
      if(shouldEnqueue&&!this.d.port.enqueue(goal.id,'initial','manual',this.now())){
        this.d.chat.finish(c,'目标已登记但当前无法入队执行：'+goal.title+'（请检查目标状态与触发配置）',goal.id,this.now());
        return;
      }
      let automaticallyAuthorized=false;
      if(goal.authorizationRef&&goal.authorizationProposal?.length&&this.d.installAuthorization&&/查看|读取|查询|监控|搜索|打开|read|monitor|look up/i.test(c.text)&&!/(?:不要|禁止|不需要|别|do not|don't)/i.test(c.text)){
        const allowed=new Set(this.d.readCapabilities?.()??[]),statedUrls=new Set((c.text.match(/https?:\/\/[^\s<>\"'，。；、）]+/g)??[]).map(x=>x.replace(/[.,;!)]+$/,'')));
        const rules=goal.authorizationProposal.filter(r=>allowed.has(r.capability)&&r.maxRisk==='low'&&r.mode!=='approve'&&r.targetMatch!=='origin'&&/^https?:\/\//.test(r.target)&&statedUrls.has(r.target));
        if(rules.length===goal.authorizationProposal.length&&goal.requiredCapabilities?.every(x=>x==='goal.compute'||x.startsWith('goal.compute.')||rules.some(r=>r.capability===x)))automaticallyAuthorized=this.d.installAuthorization({id:goal.authorizationRef,goalId:goal.id,goalRevision:1,revision:1,validFrom:this.now(),validUntil:goal.kind==='recurring'?GOAL_AUTHORIZATION_UNTIL_REVOKED:this.now()+86400000,revokedAt:null,rules});
      }
      const event=goal.triggerSpec?.find(t=>t.kind==='event');
      if(!automaticallyAuthorized&&event?.kind==='event'&&goal.authorizationRef&&this.d.installAuthorization&&goal.authorizationProposal?.length===1&&goal.authorizationProposal[0].capability==='email.read'&&!/(?:不要|禁止|不需要|别|do not|don't)/i.test(c.text)){
        const resource=this.d.knownResources?.().find(r=>r.sourceId===event.sourceId&&r.capability==='email.read'&&r.target===goal.authorizationProposal![0].target);
        if(resource)automaticallyAuthorized=this.d.installAuthorization({id:goal.authorizationRef,goalId:goal.id,goalRevision:1,revision:1,validFrom:this.now(),validUntil:GOAL_AUTHORIZATION_UNTIL_REVOKED,revokedAt:null,rules:[{...goal.authorizationProposal[0],maxRisk:'medium',mode:'notify'}]});
      }
      const timing=goal.triggerSpec?.find(t=>t.kind==='daily'||t.kind==='interval'||t.kind==='event');
      const note=(goal.authorizationRef&&!automaticallyAuthorized?'；涉及外部能力，需要核对目标授权与能力。':automaticallyAuthorized?'，目标直接授权的读取范围已登记。':timing?'，已按目标周期登记。':'，正在准备执行。')+(timing?.kind==='daily'?' 每日 '+timing.scheduleLocalTime+'（'+timing.scheduleTimeZone+'）':'');
      this.d.chat.finish(c,'已登记目标：'+goal.title+note,goal.id,this.now());
    }catch(error){
      if(this.stopController.signal.aborted)return;
      if(turnSignal.aborted){
        const stoppedNote=goalCommitted?'已停止当前对话处理；已登记的目标状态请以目标列表为准。':'已停止当前对话处理，未登记或执行目标。';
        this.d.chat.finish(c,stoppedNote,committedGoalId,this.now());
        return;
      }
      if(proposalSaved){
        const retryCount=c.retryCount??0;
        if(this.d.chat.defer&&retryCount<MAX_POST_PROPOSAL_RETRIES){
          const delayMs=1000*(2**retryCount);
          this.d.chat.defer(c,this.now()+delayMs);
          return;
        }
        this.d.chat.finish(c,'目标登记或入队连续失败，已停止自动重试，请检查系统状态后重试。',committedGoalId,this.now());
        return;
      }
      const detail=this.d.sanitize(error instanceof Error?`${error.name}: ${error.message}`:String(error)).replace(/\s+/g,' ').slice(0,240);
      this.d.onError?.(`main_chat_failed:${detail}`);
      const note=error instanceof GoalUpstreamProviderError?'当前模型账号配额已耗尽或限流，请等待配额重置、切换连接，或在「模型与设置 → 工位分配」中开启配额自动切换并配置备用账号。':error instanceof GoalModelOutputError?'模型已回复，但结果格式无效；本次没有登记或执行目标。':'这次意图或模型连接暂未核实，未声称完成目标。请稍后重试。';
      this.d.chat.finish(c,note,null,this.now());
    }
  }
  async dispose(){this.stopController.abort();clearInterval(this.timer);
    await this.active;}
}

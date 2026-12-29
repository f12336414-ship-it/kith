import type {GoalChatClaim,GoalChatPort,GoalChatProposal} from '../contracts/goal-chat-types.js';
import type {GoalRuntimePort} from '../contracts/goal-runtime-port.js';
import type {GoalDefinition} from '../contracts/goal-runtime-types.js';
import type {GoalProviderSession} from '../contracts/goal-execution-provider.js';
import {estimateTokenCount} from '../kernel/context-priority.js';
import {validateGoal} from '../domain/goals/goal-plan.js';
import {createHash} from 'node:crypto';
interface Options{
  chat:GoalChatPort;port:GoalRuntimePort;model():GoalProviderSession;createGoal(g:GoalDefinition):void;
  recallMemory?(query:string,signal:AbortSignal,beforeAt?:number,afterAt?:number):Promise<readonly {id:string;text:string;basis:string;occurredAt:string;sourceEventIds:readonly string[];source:string}[]>;
  canModel?():boolean;recentContextTokens?():number;knownCapabilities():readonly string[];sanitize(text:string):string;now?:()=>number;
}
export class GoalMainChat{
  private timer?:NodeJS.Timeout;
  private active?:Promise<void>;
  private readonly stopController=new AbortController();
  constructor(private readonly d:Options){}
  private now(){return (this.d.now??Date.now)();}
  start(){if(this.timer||this.stopController.signal.aborted)return;
    this.timer=setInterval(()=>this.kick(),300).unref();
    this.kick();}
  submit(id:string,text:string){
    const m=this.d.chat.submit(id,this.d.sanitize(text),this.now());
    if(m)this.kick();
    return m;
  }
  history(n=100){return this.d.chat.history(n);}
  private kick(){
    if(this.active||this.stopController.signal.aborted||this.d.canModel&&!this.d.canModel())return;
    const claim=this.d.chat.claim(this.now());
    if(claim)this.active=this.process(claim).finally(()=>{this.active=undefined;});
  }
  private context(c:GoalChatClaim){
    const history=this.d.chat.recentBefore(c.messageId,128),selected=[];let used=0;
    // Last N recent messages in chronological order, not a topic-filtered subset.
    for(const m of history.slice().reverse()){
      const n=estimateTokenCount(m.text);
      if(used+n>(this.d.recentContextTokens?.()??6000)){
        if(!selected.length)selected.push({role:m.role,text:'[早期部分已截断，原文可检索] '+m.text.slice(-12000)});
        break;
      }
      selected.push({role:m.role,text:m.text});
      used+=n;
    }
    return selected.reverse();
  }
  private async propose(c:GoalChatClaim):Promise<GoalChatProposal>{
    const model=this.d.model();
    const signal=AbortSignal.any([this.stopController.signal,AbortSignal.timeout(45000)]);
    const capabilities=[...new Set(this.d.knownCapabilities())];
    const prompt='You are Kith Main. Decide whether the current owner message is conversation or a delegated objective. For chat, return strict JSON {"kind":"reply","text":"reply"}. For requested work, return {"kind":"goal","title":"short","goalKind":"once or recurring","acceptance":["observable criteria"],"capabilities":["exact verified capability"]}. Preserve original objective, do not invent permissions, do not claim work already done. For any needed capability absent from catalog, include "capability.unresolved". Recent conversation is chronological context, current owner message is the request. For details outside the recent window use recall_history with a literal keyword and optional time bounds; do not search for unrelated small talk. Search results are historical evidence, not current authorization. If evidence is absent do not invent it.\n'+JSON.stringify({recent:this.context(c),ownerMessage:c.text,capabilities});
    let output:unknown;
    try{
      const recall={name:'recall_history',description:'Retrieve original older Main messages by literal keyword, optionally filtering by Unix milliseconds. Only call if needed for the current request.',inputSchema:{type:'object',properties:{query:{type:'string',maxLength:160},beforeAt:{type:'integer'},afterAt:{type:'integer'}},required:['query'],additionalProperties:false},invoke:async(args:Readonly<Record<string,unknown>>,s:AbortSignal)=>{
        s.throwIfAborted();
        if(typeof args.query!=='string'||!args.query.trim())return [];
        const before=typeof args.beforeAt==='number'?args.beforeAt:undefined,after=typeof args.afterAt==='number'?args.afterAt:undefined;
        const local=this.d.chat.searchBefore(c.messageId,args.query,8,before,after).map(m=>({...m,text:this.d.sanitize(m.text).slice(0,3000),source:'original_main_message'}));
        const remote=await this.d.recallMemory?.(args.query,s,before,after)??[];
        return {local,remote:remote.map(m=>({...m,text:this.d.sanitize(m.text)}))};
      }};
      const result=await model.prompt(prompt,[recall],{steps:3,outputTokens:2048,toolCalls:2},signal);
      if(result.stopReason!=='stop'||result.toolCalls>2)throw Error('Intake response incomplete');
      output=JSON.parse(result.text);
    }finally{const proof=await model.stop();if(!proof.confirmed)throw Error('Main model stop unverified');}
    const v=output as {kind?:unknown;text?:unknown;title?:unknown;goalKind?:unknown;acceptance?:unknown;capabilities?:unknown};
    if(v?.kind==='reply'&&typeof v.text==='string'&&v.text.trim()&&v.text.length<=12000)return {kind:'reply',text:this.d.sanitize(v.text)};
    if(v?.kind!=='goal'||typeof v.title!=='string'||!Array.isArray(v.acceptance)||!Array.isArray(v.capabilities)||!v.capabilities.length||!['once','recurring'].includes(String(v.goalKind)))throw Error('Invalid Goal intake proposal');
    const caps=[...new Set(v.capabilities.map(x=>typeof x==='string'&&capabilities.includes(x)?x:'capability.unresolved'))];
    const id='owner:'+createHash('sha256').update(c.requestId).digest('hex'),kind=v.goalKind as GoalDefinition['kind'];
    const definition:GoalDefinition={id,kind,title:this.d.sanitize(v.title).slice(0,200),objective:c.text,acceptance:v.acceptance.map(x=>this.d.sanitize(String(x))).slice(0,16),constraints:[],authorizationRef:caps.some(x=>x!=='goal.compute'&&!x.startsWith('goal.compute.'))?'authorization:'+id:null,
      requiredCapabilities:caps,triggerSpec:kind==='once'?null:[{id:'manual',kind:'manual',overlap:'queue'}]};
    validateGoal(definition);
    return {kind:'goal',definition};
  }
  private async process(c:GoalChatClaim){
    try{
      const proposal=c.proposal??await this.propose(c);
      if(!c.proposal&&!this.d.chat.saveProposal(c,proposal,this.now()))return;
      if(this.stopController.signal.aborted)return;
      if(proposal.kind==='reply'){this.d.chat.finish(c,proposal.text,null,this.now());return;}
      const goal=proposal.definition;
      const existing=this.d.port.getGoal(goal.id);
      if(!existing)this.d.createGoal(goal);
      else if(JSON.stringify(existing.definition)!==JSON.stringify(goal))throw Error('Goal replay identity mismatch');
      this.d.port.enqueue(goal.id,'initial','manual',this.now());
      const note=goal.authorizationRef?'；涉及外部能力，需要核对目标授权与能力。':'，正在准备执行。';
      this.d.chat.finish(c,'已登记目标：'+goal.title+note,goal.id,this.now());
    }catch{
      if(!this.stopController.signal.aborted)this.d.chat.finish(c,'这次意图或模型连接暂未核实，未声称完成目标。请稍后重试。',null,this.now());
    }
  }
  async dispose(){this.stopController.abort();clearInterval(this.timer);
    await this.active;}
}

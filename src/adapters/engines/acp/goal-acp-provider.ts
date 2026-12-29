import {prepareGoalAttachments} from '../goal-attachment-prompt.js';
import {GoalAttachmentUnavailable} from '../../../contracts/goal-attachment.js';
import type {ChatAttachmentInput} from '../../../contracts/types.js';
import type {ModelPin} from '../../../contracts/model-types.js';
import {GoalAcpFinalOutput} from './goal-acp-final-output.js';
import type {GoalPromptLimits,GoalModelTool,GoalProviderSession,GoalModelResult} from '../../../contracts/goal-execution-provider.js';
import type {AcpTransportFactory} from '../../../contracts/acp-transport.js';
import {AcpEngine} from './acp-engine.js';
import {GoalAcpMcpService} from './goal-acp-mcp-service.js';
import {GoalAcpModelService} from './goal-acp-model-service.js';

interface Services{
  active():boolean;
  model(body:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
  mcp(body:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
}
export class GoalAcpProvider implements GoalProviderSession{
  private engine?:AcpEngine;
  private model?:GoalAcpModelService;
  private mcp?:GoalAcpMcpService;
  private running?:Promise<GoalModelResult>;
  private closed=false;
  private readonly abort=new AbortController();
  private stopWork?:Promise<{confirmed:boolean;evidence:string}>;
  constructor(readonly pin:ModelPin,private readonly taskId:string,private readonly factory:(services:Services)=>AcpTransportFactory,private readonly config:{baseUrl:string;key:string;proxyUrl?:string},private readonly live:()=>boolean){}
  prompt(text:string,tools:readonly GoalModelTool[],limits:GoalPromptLimits,signal:AbortSignal,attachments?:readonly ChatAttachmentInput[]){
    if(this.closed||this.running||!this.live())throw Error('ACP attempt inactive');
    const work=this.run(text,tools,limits,AbortSignal.any([signal,this.abort.signal]),attachments);
    this.running=work;
    return work;
  }
  private async run(text:string,tools:readonly GoalModelTool[],limits:GoalPromptLimits,signal:AbortSignal,attachments?:readonly ChatAttachmentInput[]){
    const prepared=prepareGoalAttachments(text,attachments);
    if(prepared.binary.length)throw new GoalAttachmentUnavailable('附件原件已保存，当前 ACP API 中转仅支持文本附件。请使用支持该附件的连接。');
    text=prepared.text;
    const started=Date.now();
    let prompting=false,calls=0;
    const active=()=>!signal.aborted&&!this.closed&&this.live(),promptActive=()=>active()&&prompting;
    const final=limits.outputFormat==='json-object'?new GoalAcpFinalOutput(limits.toolCalls):undefined;
    const managed=tools.map(t=>({...t,invoke:async(args:Readonly<Record<string,unknown>>,s:AbortSignal)=>{calls++;return final?final.invoke(t,args,s):t.invoke(args,s);}}));
    const mcp=new GoalAcpMcpService(managed,promptActive,limits.toolCalls);
    this.mcp=mcp;
    const model=new GoalAcpModelService(this.pin,this.config.baseUrl,this.config.key,limits,promptActive,this.config.proxyUrl);
    this.model=model;
    const transport=this.factory({active,model:async(body,s)=>{
      const reply=await model.call(body,s);
      final?.trustedModelReply(reply,tools);return reply;
    },mcp:(body,s)=>mcp.handle(body,s)});
    const engine=new AcpEngine({preset:'custom'},undefined,undefined,30000,undefined,undefined,transport);
    this.engine=engine;
    const session=await engine.createSession({lane:'task',taskId:this.taskId,cwd:'/work',mcpServers:[],signal,isExecutionActive:active,
      onPermission:async req=>{
        const option=req.options.find(o=>o.kind==='allow_once');
        const permitted=tools.some(t=>req.toolName==='kith_goal_gateway_'+t.name||req.toolName==='mcp__kith_goal_gateway__'+t.name);
        return promptActive()&&permitted&&option?{outcome:'selected',optionId:option.optionId}:{outcome:'cancelled',reason:'Goal boundary controls effects'};}});
    prompting=true;
    try{
      let chars=0;
      const result=await session.prompt(text,final?{onTextDelta:s=>{chars+=s.length;if(chars>Math.min(120000,limits.outputTokens*8))this.abort.abort();else final.text(s);},
        onToolUpdate:(id,_,status,origin)=>final.tool(id,status,origin),onForeignSessionUpdate:()=>final.foreign()}:undefined);
      signal.throwIfAborted();
      const usage=model.usage();
      return {text:final?final.result():result.text,stopReason:result.stopReason==='end_turn'?'stop':result.stopReason,modelSteps:usage.steps,toolCalls:calls,inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,durationMs:Date.now()-started};
    }finally{prompting=false;}
  }
  stop(){
    return this.stopWork??=(async()=>{
      this.closed=true;
      this.abort.abort();
      const settled=Promise.allSettled([this.engine?.dispose(),this.model?.stop(),this.mcp?.stop(),this.running]);
      const result=await Promise.race([settled,new Promise<null>(resolve=>setTimeout(()=>resolve(null),15000).unref())]);
      return {confirmed:!!result&&result[0].status==='fulfilled'&&result[1].status==='fulfilled'&&result[2].status==='fulfilled',evidence:result&&result[0].status==='fulfilled'&&result[1].status==='fulfilled'&&result[2].status==='fulfilled'?'acp_transport_and_model_calls_stopped':'acp_stop_unverified'};
    })().then(result=>{if(!result.confirmed)this.stopWork=undefined;return result;});
  }
}

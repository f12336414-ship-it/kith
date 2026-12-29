import {Output,jsonSchema,stepCountIs,streamText,tool,type JSONSchema7,type ToolSet} from 'ai';
import type {ModelPin,ModelProviderSettings} from '../../../contracts/model-types.js';
import type {GoalModelResult,GoalModelTool,GoalProviderSession,GoalPromptLimits} from '../../../contracts/goal-execution-provider.js';
import {prepareGoalAttachments} from '../goal-attachment-prompt.js';
import type {ChatAttachmentInput} from '../../../contracts/types.js';
import {createLanguageModel,createProviderProxy,safeModelError,buildUserMessage} from './model-provider-client.js';
// Reviewed first-party Profiles only. A custom URL or a shared family prefix is not evidence
// that the pinned endpoint implements JSON mode. Never retry a business/tool turn to probe it.
// https://developers.openai.com/api/docs/guides/structured-outputs#supported-models
const jsonObjectModels=new Set(['gpt-4o','gpt-4o-2024-08-06','gpt-4o-mini','gpt-4o-mini-2024-07-18','gpt-4.1','gpt-4.1-mini','gpt-4.1-nano','gpt-6.3-astra']);
function supportsJsonObject(cfg:ModelProviderSettings){return cfg.provider==='openai'&&!cfg.baseUrl&&!process.env.OPENAI_BASE_URL&&jsonObjectModels.has(cfg.model);}
/** Goal-specific tool-only session. It never opens external MCP/host commands or legacy built-in tools. */
export class GoalApiModel implements GoalProviderSession{
  private running:Promise<GoalModelResult>|undefined;
  private abort:AbortController|undefined;
  private closed=false;
  constructor(readonly pin:ModelPin,private readonly cfg:ModelProviderSettings,private readonly key:string,private readonly proxyUrl?:string){}
  prompt(text:string,managed:readonly GoalModelTool[],limits:GoalPromptLimits,signal:AbortSignal,attachments?:readonly ChatAttachmentInput[]):Promise<GoalModelResult>{
    if(this.closed||this.running||signal.aborted||!text.trim()||text.length>240000||managed.length>128||new Set(managed.map(t=>t.name)).size!==managed.length||
      !Number.isSafeInteger(limits.steps)||limits.steps<1||limits.steps>32||!Number.isSafeInteger(limits.outputTokens)||limits.outputTokens<128||limits.outputTokens>32768||
      !Number.isSafeInteger(limits.toolCalls)||limits.toolCalls<0||limits.toolCalls>128)throw Error('Invalid Goal API scope');
    this.abort=new AbortController();
    const work=this.run(text,managed,limits,AbortSignal.any([this.abort.signal,signal]),attachments);
    this.running=work;
    return work.finally(()=>{this.running=undefined;this.abort=undefined;});
  }
  private async run(text:string,managed:readonly GoalModelTool[],limits:GoalPromptLimits,signal:AbortSignal,attachments?:readonly ChatAttachmentInput[]):Promise<GoalModelResult>{
    const prepared=prepareGoalAttachments(text,attachments);
    const started=Date.now(),proxy=createProviderProxy(this.proxyUrl),tools:ToolSet={};
    let calls=0,active=0,characters=0,failure:Error|undefined;
    const live=new Set<Promise<unknown>>();
    for(const t of managed){
      if(!/^[A-Za-z0-9_-]{1,128}$/.test(t.name))throw Error('Invalid managed tool name');
      tools[t.name]=tool({description:t.description,inputSchema:jsonSchema(t.inputSchema as JSONSchema7),execute:async(args,execution)=>{
        signal.throwIfAborted();
        if(++calls>limits.toolCalls||active>=4)return {status:'denied',reason:'bounded_tool_budget'};
        active++;
        const bounded=execution?.abortSignal?AbortSignal.any([signal,execution.abortSignal]):signal;
        const work=Promise.resolve().then(()=>t.invoke(args as Record<string,unknown>,bounded));
        live.add(work);
        try{return await work;}finally{active--;live.delete(work);}
      }});
    }
    try{
      const result=streamText({model:createLanguageModel(this.cfg,this.key,proxy),
        ...(limits.outputFormat==='json-object'&&supportsJsonObject(this.cfg)?{output:Output.json()}:{}),messages:[buildUserMessage(prepared.text,prepared.binary)],tools,
        maxOutputTokens:limits.outputTokens,stopWhen:stepCountIs(limits.steps),temperature:this.cfg.temperature,maxRetries:0,abortSignal:signal,onError:({error})=>{failure??=safeModelError(error);}});
      for await(const part of result.fullStream){
        if(part.type==='text-delta'){
          characters+=part.text.length;
          if(characters>120000)throw Error('Goal response exceeds bounded output');
        }else if(part.type==='error')failure??=safeModelError(part.error);
      }
      signal.throwIfAborted();
      if(failure)throw failure;
      const [usage,finishReason,steps,lastText]=await Promise.all([result.totalUsage,result.finishReason,result.steps,result.text]);
      // Structured callers consume the *final* assistant step, not narration preceding tool calls.
      // Preserve the historical aggregate text contract for unstructured Worker/evaluation turns.
      return {text:limits.outputFormat==='json-object'?lastText:steps.map(s=>s.text).join(''),stopReason:finishReason,modelSteps:steps.length,toolCalls:calls,inputTokens:usage.inputTokens??null,outputTokens:usage.outputTokens??null,durationMs:Date.now()-started};
    }finally{
      // The host never hands out stop evidence while a managed adapter invocation is still running.
      await Promise.allSettled([...live]);
      await proxy?.destroy().catch(()=>undefined);
    }
  }
  async stop(){
    this.closed=true;
    this.abort?.abort();
    if(this.running){
      const settled=await Promise.race([this.running.then(()=>true,()=>true),new Promise<boolean>(r=>setTimeout(()=>r(false),5000).unref())]);
      if(!settled)return {confirmed:false,evidence:'goal_api_stream_or_tool_still_running'};
    }
    return {confirmed:true,evidence:'goal_api_stream_and_managed_calls_stopped'};
  }
}

import {GoalModelOutputError} from '../../../contracts/goal-model-output.js';
import {NativeProviderUnavailableError} from '../../../contracts/goal-provider-health.js';
import {canonicalNativeProtocolPolicy,LEGACY_NATIVE_CODEX_MODE,LEGACY_NATIVE_GATEWAY_ENCODINGS,nativeGatewayToolName,type GoalNativeProtocolPolicy} from '../../../contracts/goal-native-provider.js';
import type {ModelPin} from '../../../contracts/model-types.js';
import {GoalAcpFinalOutput} from './goal-acp-final-output.js';
import type {GoalPromptLimits,GoalModelTool,GoalProviderSession,GoalModelResult} from '../../../contracts/goal-execution-provider.js';
import type {AcpTransportFactory} from '../../../contracts/acp-transport.js';
import {AcpEngine} from './acp-engine.js';
import {GoalAcpMcpService} from './goal-acp-mcp-service.js';
const SAFE_BUILTIN_READONLY_TOOLS=new Set(['read_file','list_resources','read_resource']);
const SOFT_BUDGET_GRACE=4;
interface Services{
  active():boolean;
  model(body:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
  mcp(body:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
}
export class GoalNativeAcpProvider implements GoalProviderSession{
  private engine?:AcpEngine;
  private mcp?:GoalAcpMcpService;
  private running?:Promise<GoalModelResult>;
  private closed=false;
  private readonly abort=new AbortController();
  private idleTimer?:NodeJS.Timeout;
  private stopWork?:Promise<{confirmed:boolean;evidence:string}>;
  constructor(readonly pin:ModelPin,private readonly taskId:string,private readonly factory:(services:Services)=>AcpTransportFactory,private readonly live:()=>boolean,private readonly policy?:GoalNativeProtocolPolicy,private readonly idleTimeoutMs=180000){}
  prompt(text:string,tools:readonly GoalModelTool[],limits:GoalPromptLimits,signal:AbortSignal){
    if(this.closed||this.running||!this.live())throw Error('Native ACP scope inactive');
    this.running=this.run(text,tools,limits,AbortSignal.any([signal,this.abort.signal]));
    return this.running;
  }
  private async run(text:string,tools:readonly GoalModelTool[],limits:GoalPromptLimits,signal:AbortSignal){
    let prompting=false,calls=0,chars=0;
    let disallowedBuiltInTool:string|undefined;
    let abortReason:string|undefined;
    const hardCallLimit=limits.toolCalls+SOFT_BUDGET_GRACE;
    const started=Date.now(),active=()=>!signal.aborted&&!this.closed&&this.live(),promptActive=()=>active()&&prompting;
    const clearIdle=()=>{if(this.idleTimer){clearTimeout(this.idleTimer);this.idleTimer=undefined;}};
    const touch=()=>{
      clearIdle();
      if(prompting&&active()&&this.idleTimeoutMs>0){
        this.idleTimer=setTimeout(()=>{
          abortReason='goal_worker_idle_timeout';
          this.abort.abort();
        },this.idleTimeoutMs);
        this.idleTimer.unref?.();
      }
    };
    const final=limits.outputFormat==='json-object'?new GoalAcpFinalOutput(hardCallLimit):undefined;
    const budgetExhaustedReply={
      status:'budget_exhausted',
      reason:'tool_call_budget_exhausted_finalize_now',
      maxCalls:limits.toolCalls,
      message:'Tool call budget reached. Do not call more tools; return your final answer now using the evidence already collected.',
    };
    const managed=tools.map(t=>({...t,invoke:async(args:Readonly<Record<string,unknown>>,s:AbortSignal)=>{
      touch();
      try{
        if(calls>=limits.toolCalls){
          calls++;
          if(calls>hardCallLimit){
            abortReason='goal_worker_tool_limit';
            this.abort.abort();
            throw new GoalModelOutputError('goal_worker_tool_limit: Worker exceeded tool call budget');
          }
          return final?final.invoke({...t,invoke:async()=>budgetExhaustedReply},args,s):budgetExhaustedReply;
        }
        calls++;
        return final?await final.invoke(t,args,s):await t.invoke(args,s);
      }finally{touch();}
    }}));
    const mcp=new GoalAcpMcpService(managed,promptActive,hardCallLimit+1);
    this.mcp=mcp;
    const policy=this.policy===undefined?null:canonicalNativeProtocolPolicy(this.policy);
    if(this.policy!==undefined&&!policy)throw new NativeProviderUnavailableError('inner_permission_configuration_rejected');
    const requiredMode=policy?.requiredMode??LEGACY_NATIVE_CODEX_MODE,encodings=policy?.gatewayEncodings??LEGACY_NATIVE_GATEWAY_ENCODINGS;
    const source=this.factory({active,model:async()=>{throw Error('Native provider cannot use API substitution');},mcp:(body,s)=>mcp.handle(body,s)});
    const transport:AcpTransportFactory={open:async options=>{
      const child=await source.open(options);
      // Authentication setup is an explicit owner-only operation, never a business prompt side effect.
      if(child.requiredMode!==requiredMode||child.authMethod!==''||child.mcpServers.length>1||
        child.mcpServers.some(server=>!('type' in server)||server.type!=='http'||server.name!=='kith_goal_gateway')){
        await child.stop();
        throw new NativeProviderUnavailableError('inner_permission_configuration_rejected');
      }
      return child;
    }};
    const engine=new AcpEngine({preset:'custom',model:this.pin.model},undefined,undefined,45000,undefined,undefined,transport);
    this.engine=engine;
    const session=await engine.createSession({lane:'task',taskId:this.taskId,cwd:'/work',mcpServers:[],signal,isExecutionActive:active,
      onPermission:async req=>{
        const option=req.options.find(o=>o.kind==='allow_once'),permitted=req.toolName!==req.toolCallId&&tools.some(t=>encodings.some(e=>req.toolName===nativeGatewayToolName(e,t.name)));
        return promptActive()&&permitted&&option?{outcome:'selected',optionId:option.optionId}:{outcome:'cancelled',reason:'Only the verified Goal gateway is allowed'};
      }});
    const isGatewayTool = (name: string) =>
      name === 'call_mcp_tool' ||
      tools.some((t) => encodings.some((e) => name === nativeGatewayToolName(e, t.name)));
    const reserveHint=limits.reservedToolCalls&&limits.reservedToolCalls>0
      ?` (reserving the last ${limits.reservedToolCalls} calls strictly for missing required evidence/screenshots and final output)`
      :'';
    const formatHint=limits.outputFormat==='json-object'
      ?' Your final reply MUST be ONLY a single valid JSON object (no prose before or after, no unclosed code fences).'
      :'';
    const boundaryNotice=tools.length
      ?`[Kith Runtime Tool Boundary] You MUST ONLY use the managed kith_goal_gateway MCP tools (${tools.map(t=>t.name).join(', ')}) via call_mcp_tool (and read_file/list_resources/read_resource solely to inspect their schemas). NEVER invoke built-in tools such as search_web, run_command, write_file, or edit_file — calling any disallowed built-in tool immediately aborts the task. You have a budget of at most ${limits.toolCalls} gateway tool calls${reserveHint}; plan concisely, avoid redundant URL guesses, and capture any required screenshots or outputs well before reaching the limit.${formatHint}`
      :`[Kith Runtime Tool Boundary] No external tools are available for this step. NEVER invoke any built-in tools such as search_web, run_command, write_file, or edit_file — answer directly from the provided context.${formatHint}`;
    prompting=true;
    touch();
    try{
      const result = await session.prompt(`${boundaryNotice}\n\n${text}`, {
        onTextDelta: (s) => {
          touch();
          chars += s.length;
          if (chars > Math.min(120000, limits.outputTokens * 8)) {
            abortReason = 'goal_worker_output_limit';
            this.abort.abort();
          } else final?.text(s);
        },
        onThoughtDelta: () => touch(),
        onForeignSessionUpdate: () => final?.foreign(),
        onToolUpdate: (id, _, status, origin, toolName) => {
          touch();
          if (toolName && !isGatewayTool(toolName)) {
            if (SAFE_BUILTIN_READONLY_TOOLS.has(toolName)) return;
            if (status === 'completed') {
              disallowedBuiltInTool = toolName;
              this.abort.abort();
            }
            return;
          }
          final?.tool(id, status, origin);
          if (status === 'pending' && calls >= hardCallLimit) {
            abortReason = 'goal_worker_tool_limit';
            this.abort.abort();
          }
        },
      });
      if (disallowedBuiltInTool) {
        throw new GoalModelOutputError('Disallowed built-in ACP tool completed: ' + disallowedBuiltInTool);
      }
      if (abortReason) {
        throw new GoalModelOutputError(abortReason);
      }
      signal.throwIfAborted();
      return {text:final?final.result():result.text,stopReason:result.stopReason==='end_turn'?'stop':result.stopReason,modelSteps:limits.steps,toolCalls:calls,inputTokens:result.inputTokens??null,outputTokens:result.outputTokens??null,durationMs:Date.now()-started};
    } catch (err) {
      if (disallowedBuiltInTool) {
        throw new GoalModelOutputError('Disallowed built-in ACP tool completed: ' + disallowedBuiltInTool);
      }
      if (abortReason) {
        throw new GoalModelOutputError(abortReason);
      }
      throw err;
    } finally { clearIdle(); prompting = false; }
  }
  stop(){return this.stopWork??=(async()=>{
    this.closed=true;
    if(this.idleTimer){clearTimeout(this.idleTimer);this.idleTimer=undefined;}
    this.abort.abort();
    const work=Promise.allSettled([this.engine?.dispose(),this.mcp?.stop(),this.running]);
    const result=await Promise.race([work,new Promise<null>(r=>setTimeout(()=>r(null),15000).unref())]);
    const confirmed=!!result&&result[0].status==='fulfilled'&&result[1].status==='fulfilled';
    return {confirmed,evidence:confirmed?'native_acp_and_managed_calls_stopped':'native_acp_stop_unverified'};
  })().then(result=>{if(!result.confirmed)this.stopWork=undefined;return result;});}
}

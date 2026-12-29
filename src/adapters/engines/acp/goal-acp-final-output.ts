import {GoalModelOutputError} from '../../../contracts/goal-model-output.js';
import type {GoalModelTool} from '../../../contracts/goal-execution-provider.js';

/** ACP chunks are not JSON fragments. A new final segment may start only after a complete group of
 * same-session ACP tool lifecycles AND the same number of actual, settled Goal gateway calls.
 * ACP tool call IDs and MCP request IDs are independent; never match a display title or guess an ID.
 * Data in an unresolved group cannot be a final reply. Guest-only announcements cannot reset text. */
export class GoalAcpFinalOutput{
  private readonly seen=new Set<string>();
  // Only the Kith-controlled model relay can register upstream call IDs here. Native agents
  // without this channel cannot retrospectively attach a guest notification to a past host call.
  private readonly issued=new Map<string,{name:string;used:boolean}>();
  private readonly matched=new Set<string>();
  private pending=new Set<string>();private completed=new Set<string>();
  private starts=0;private ends=0;private invalid=false;private segment='';
  constructor(private readonly maxCalls:number){}
  trustedModelReply(data:unknown,tools:readonly GoalModelTool[]){
    const response=data as {choices?:{message?:{tool_calls?:{type?:string;id?:string;function?:{name?:string}}[]}}[]};
    if(!Array.isArray(response?.choices)||response.choices.length!==1)return;
    const calls=response.choices[0]?.message?.tool_calls;
    if(!Array.isArray(calls))return;
    for(const call of calls){
      const name=call?.function?.name,id=call?.id;
      const t=tools.find(t=>name==='kith_goal_gateway_'+t.name||name==='mcp__kith_goal_gateway__'+t.name);
      if(call?.type!=='function'||!t)continue;
      if(!id||typeof id!=='string'||id.length>256||this.issued.size>=this.maxCalls||this.issued.has(id)||this.seen.has(id)){this.invalid=true;return;}
      this.issued.set(id,{name:t.name,used:false});
    }
  }
  foreign(){this.invalid=true;}
  text(s:string){if(!this.pending.size&&!this.starts)this.segment+=s;}
  tool(id:string,status:string,origin?:'open'|'update'){
    if(origin==='open'){
      if(!id||this.seen.has(id)||this.seen.size>=this.maxCalls||!['pending','in_progress'].includes(status)){this.invalid=true;return;}
      this.seen.add(id);this.pending.add(id);
      return;
    }
    if(!this.pending.has(id)||this.completed.has(id)||!['pending','in_progress','completed','failed'].includes(status)){this.invalid=true;return;}
    if(status==='completed'||status==='failed'){
      if(this.ends<=this.completed.size){this.invalid=true;return;}
      this.completed.add(id);this.advance();
    }
  }
  async invoke(tool:GoalModelTool,args:Readonly<Record<string,unknown>>,signal:AbortSignal){
    // Across independent transports OpenCode may flush its ACP lifecycle *after* the host tool
    // finished. Only an actual, unspent upstream relay prediction of this exact named call may
    // authorize such a match; opaque guest/displays titles and unrelated past calls never qualify.
    const issued=[...this.issued].filter(([,v])=>!v.used&&v.name===tool.name);
    const candidates=issued.length>1?issued.filter(([id])=>this.pending.has(id)):issued;
    if(candidates.length===1){
      candidates[0][1].used=true;this.matched.add(candidates[0][0]);
    }else{
      if(issued.length)this.invalid=true;
      if(this.starts>=this.pending.size)await new Promise<void>(resolve=>setImmediate(resolve));
      if(this.starts>=this.pending.size)this.invalid=true;
    }
    this.starts++;
    try{return await tool.invoke(args,signal);}finally{this.ends++;this.advance();}
  }
  private advance(){
    if(this.invalid||!this.pending.size||this.pending.size!==this.completed.size||this.starts!==this.ends||this.ends!==this.completed.size)return;
    if([...this.matched].some(id=>!this.completed.has(id))){this.invalid=true;return;}
    this.matched.clear();
    this.pending.clear();this.completed.clear();
    this.starts=this.ends=0;this.segment='';
  }
  result(){
    if(this.invalid||this.pending.size||this.starts||this.ends||[...this.issued.values()].some(v=>!v.used))throw new GoalModelOutputError('Unconfirmed ACP structured turn boundary');
    return this.segment;
  }
}

import type {GoalModelTool} from '../../../contracts/goal-execution-provider.js';
type JsonObject=Record<string,unknown>;
function obj(x:unknown):JsonObject|null{return x&&typeof x==='object'&&!Array.isArray(x)?x as JsonObject:null;}
/** The guest receives only tools already bound to the attempt's host authority boundary. */
export class GoalAcpMcpService{
  private count=0;
  private inflight=0;
  private closed=false;
  private readonly calls=new Set<Promise<unknown>>();
  constructor(private readonly tools:readonly GoalModelTool[],private readonly active:()=>boolean,private readonly maxCalls:number){
    if(tools.length>128||new Set(tools.map(t=>t.name)).size!==tools.length||tools.some(t=>!/^[a-zA-Z0-9_-]{1,128}$/.test(t.name)))throw Error('Invalid MCP catalog');
  }
  async handle(request:JsonObject,signal:AbortSignal):Promise<unknown>{
    const id=request.id,method=request.method,params=obj(request.params);
    const reply=(result:unknown)=>({jsonrpc:'2.0',id,result});
    const error=(code:number,message:string)=>({jsonrpc:'2.0',id:id??null,error:{code,message}});
    if(request.jsonrpc!=='2.0'||typeof method!=='string'||id!==undefined&&typeof id!=='string'&&typeof id!=='number')return error(-32600,'Invalid Request');
    if(id===undefined)return null;
    if(method==='initialize')return reply({protocolVersion:params?.protocolVersion==='2025-06-18'?'2025-06-18':'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'kith_goal_gateway',version:'1'}});
    if(method==='ping')return reply({});
    if(method==='tools/list')return reply({tools:this.tools.map(t=>({name:t.name,description:t.description,inputSchema:t.inputSchema}))});
    if(method!=='tools/call')return error(-32601,'Method not found');
    const tool=this.tools.find(t=>t.name===params?.name),args=obj(params?.arguments??{});
    if(this.closed||!this.active()||signal.aborted||!tool||!args||++this.count>this.maxCalls||this.inflight>=4)return error(-32602,'Tool unavailable');
    this.inflight++;
    const work=Promise.resolve().then(()=>tool.invoke(args,signal));
    this.calls.add(work);
    try{
      const result=await work;
      const text=JSON.stringify(result)??'null';
      if(text.length>60000)return error(-32603,'Bounded result exceeded');
      return reply({content:[{type:'text',text}]});
    }catch{return error(-32603,'Tool invocation failed');}
    finally{this.inflight--;this.calls.delete(work);}
  }
  async stop(){this.closed=true;await Promise.allSettled([...this.calls]);}
}

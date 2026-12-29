import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {ExternalMcpConfig} from '../../contracts/runtime-types.js';
import type {GoalManagedAdapterTool} from '../../contracts/goal-execution-provider.js';
import {makeGoalMcpWriteTool,validGoalMcpWriteRule,type GoalMcpWriteRule} from './goal-mcp-write.js';
import type {McpCapabilityManifest} from '../../contracts/goal-capability-types.js';
type Rule={service:string;tool:string;capability:string;targetArgument:string;reviewedDigest:string;reviewedEndpointDigest?:string};
export interface GoalMcpPoolEntry{manifest:McpCapabilityManifest;tools:readonly GoalManagedAdapterTool[];resources?:readonly {capability:string;target:string;label:string}[]}
const digest=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const goalMcpEndpointDigest=(c:ExternalMcpConfig)=>digest(['goal-mcp-endpoint-v1',c.name,c.url,c.headerSecrets??{}]);
function endpointApproved(c:ExternalMcpConfig,r:{reviewedEndpointDigest?:string}){
  return !Object.keys(c.headerSecrets??{}).length||r.reviewedEndpointDigest===goalMcpEndpointDigest(c);
}
const name=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const cap=/^[a-z][a-z0-9_.-]{0,127}$/;
function file<T>(p:string,key:string):T[]{
  try{
    const s=fs.lstatSync(p);
    if(!s.isFile()||s.isSymbolicLink()||s.size>1024*1024)return [];
    const r=JSON.parse(fs.readFileSync(p,'utf8'))[key];
    return Array.isArray(r)?r.slice(0,128):[];
  }catch{return [];}
}
export class GoalMcpPool{
  private entries:GoalMcpPoolEntry[]=[];
  constructor(private readonly workspace:string,private readonly secret:(key:string)=>string|undefined){}
  snapshot(){return this.entries;}
  private async connection(config:ExternalMcpConfig,signal:AbortSignal,reviewedEndpointDigest?:string){
    if(!endpointApproved(config,{reviewedEndpointDigest}))throw Error('MCP credential destination not reviewed');
    const url=new URL(config.url!);
    if(url.username||url.password||url.search||url.hash||!['http:','https:'].includes(url.protocol)||url.protocol!=='https:'&&!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw Error('Unreviewed MCP endpoint');
    const headers:Record<string,string>={};
    for(const [header,secret] of Object.entries(config.headerSecrets??{})){
      const value=this.secret(secret);
      if(!value||!/^[a-zA-Z0-9-]+$/.test(header))throw Error('MCP credential unavailable');
      headers[header]=value;
    }
    const transport=new StreamableHTTPClientTransport(url,{requestInit:{headers,redirect:'error',signal}});
    const client=new Client({name:'kith-goal-gateway',version:'1'});
    try{await client.connect(transport,{signal,timeout:5000});return client;}
    catch(e){await client.close().catch(()=>{});throw e;}
  }
  async refresh(){
    const configs=file<ExternalMcpConfig>(path.join(this.workspace,'config','mcp.json'),'servers'),rules=file<Rule>(path.join(this.workspace,'config','goal-mcp.json'),'readTools'),writes=file<GoalMcpWriteRule>(path.join(this.workspace,'config','goal-mcp.json'),'writeTools'),next:GoalMcpPoolEntry[]=[];
    for(const c of configs.filter(c=>c&&c.enabled===true&&c.transport==='http'&&typeof c.url==='string'&&Array.isArray(c.allowedLanes)&&c.allowedLanes.includes('task')&&typeof c.name==='string'&&name.test(c.name)&&configs.filter(x=>x?.name===c.name).length===1).slice(0,16)){
      const selected=rules.filter(r=>r&&r.service===c.name&&typeof r.tool==='string'&&typeof r.capability==='string'&&typeof r.targetArgument==='string'&&typeof r.reviewedDigest==='string'&&/^[a-f0-9]{64}$/.test(r.reviewedDigest)&&rules.filter(x=>x?.service===r.service&&x.tool===r.tool).length===1&&name.test(r.tool)&&cap.test(r.capability)&&r.capability!=='goal.compute'&&!r.capability.startsWith('goal.compute.')&&name.test(r.targetArgument)&&endpointApproved(c,r));
      const selectedWrites=writes.filter(r=>validGoalMcpWriteRule(r)&&r.service===c.name&&endpointApproved(c,r)&&writes.filter(x=>x?.service===r.service&&x.tool===r.tool).length===1&&!selected.some(x=>x.tool===r.tool||x.tool===r.verifierTool)&&!writes.some(x=>x!==r&&x?.service===r.service&&(x.tool===r.verifierTool||x.capability===r.capability&&Array.isArray(x.targets)&&x.targets.some(t=>r.targets.includes(t)))));
      if(!selected.length&&!selectedWrites.length)continue;
      let client:Client|undefined;
      const credentialStamp=()=>digest(Object.values(c.headerSecrets??{}).map(k=>this.secret(k)??'')),credential=credentialStamp(),version=digest([c,selected,selectedWrites,credential]);
      const live=()=>credentialStamp()===credential&&file<ExternalMcpConfig>(path.join(this.workspace,'config','mcp.json'),'servers').some(x=>digest(x)===digest(c))&&selected.every(r=>file<Rule>(path.join(this.workspace,'config','goal-mcp.json'),'readTools').some(x=>digest(x)===digest(r)))&&selectedWrites.every(r=>file<GoalMcpWriteRule>(path.join(this.workspace,'config','goal-mcp.json'),'writeTools').some(x=>digest(x)===digest(r)));
      try{
        const signal=AbortSignal.timeout(10000);
        client=await this.connection(c,signal,selected[0]?.reviewedEndpointDigest??selectedWrites[0]?.reviewedEndpointDigest);
        const listed=await client.listTools(undefined,{signal,timeout:5000}),tools:GoalManagedAdapterTool[]=[],caps:McpCapabilityManifest['tools'][number][]=[];
        for(const rule of selected){
          const remote=listed.tools.find(t=>t.name===rule.tool);
          if(!remote||rule.reviewedDigest!==digest([c.name,c.url,c.headerSecrets??{},rule.tool,remote.inputSchema,rule.capability,rule.targetArgument])||remote.inputSchema.type!=='object'||remote.inputSchema.additionalProperties!==false)continue;
          const schema=remote.inputSchema as Record<string,unknown>,properties=schema.properties as Record<string,unknown>|undefined;
          if(!properties||!Object.hasOwn(properties,rule.targetArgument))continue;
          const target=(args:Readonly<Record<string,unknown>>)=>typeof args[rule.targetArgument]==='string'?String(args[rule.targetArgument]):null;
          tools.push({name:'mcp_'+digest([c.name,rule.tool]).slice(0,14),description:remote.description??rule.tool,inputSchema:schema,binding:{id:c.name,version},
            acceptsTarget:r=>{const spec=properties[rule.targetArgument] as {type?:string;enum?:unknown[];maxLength?:number};return r.capability===rule.capability&&r.targetMatch!=='origin'&&spec?.type==='string'&&r.target.length<=(spec.maxLength??2048)&&(!spec.enum||spec.enum.includes(r.target));},
            classify:args=>{
              const value=target(args);
              if(!value||value.length>2048||Object.keys(args).some(k=>!Object.hasOwn(properties,k))||Array.isArray(schema.required)&&schema.required.some(k=>typeof k!=='string'||!Object.hasOwn(args,k)))return null;
              for(const [k,v] of Object.entries(args)){const spec=properties[k] as {type?:string;enum?:unknown[];maxLength?:number};if(!spec||!['string','integer','number','boolean'].includes(String(spec.type))||spec.type==='integer'&&!Number.isSafeInteger(v)||spec.type!=='integer'&&typeof v!==spec.type||spec.enum&&!spec.enum.includes(v)||typeof v==='string'&&v.length>(spec.maxLength??2048))return null;}
              const argumentDigest=digest(args);
              return {logicalActionKey:rule.tool+':'+argumentDigest,operation:{adapterId:c.name,capability:rule.capability,target:value,argumentDigest,risk:c.riskLevel,effect:'read',verified:true,systemBoundary:'permitted',reviewPreview:rule.tool+' '+value}};
            },call:async(args,bounded,confirm)=>{
              bounded.throwIfAborted();
              if(!live())throw Error('Reviewed MCP credential changed or service revoked');
              const active=await this.connection(c,bounded,rule.reviewedEndpointDigest);
              try{
                const current=await active.listTools(undefined,{signal:bounded,timeout:5000});
                if(!current.tools.some(t=>t.name===rule.tool&&digest(t.inputSchema)===digest(schema))||!live()||!confirm())throw Error('MCP version or scope changed');
                const result=await active.callTool({name:rule.tool,arguments:args},undefined,{signal:bounded,timeout:20000});
                if(result.isError)throw Error('Reviewed MCP returned error');
                return result;
              }finally{await active.close();}
            }});
          caps.push({name:rule.tool,provides:[rule.capability]});
        }
        for(const rule of selectedWrites){
          const tool=makeGoalMcpWriteTool(c,rule,version,listed.tools,s=>this.connection(c,s,rule.reviewedEndpointDigest),live);
          if(tool){tools.push(tool);caps.push({name:rule.tool,provides:[rule.capability]});}
        }
        if(tools.length)next.push({manifest:{id:c.name,version,health:'available',tools:caps},tools,resources:selectedWrites.filter(r=>caps.some(t=>t.name===r.tool)).flatMap(r=>r.targets.map(target=>({capability:r.capability,target,label:c.name+' · '+target})))});
      }catch{next.push({manifest:{id:c.name,version,health:'offline',tools:[...selected,...selectedWrites].map(r=>({name:r.tool,provides:[r.capability]}))},tools:[]});}finally{await client?.close().catch(()=>{});}
    }
    this.entries=next;
  }
}

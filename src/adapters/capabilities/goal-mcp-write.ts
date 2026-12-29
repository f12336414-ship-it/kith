import {createHash} from 'node:crypto';
import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import type {Tool} from '@modelcontextprotocol/sdk/types.js';
import type {ExternalMcpConfig} from '../../contracts/runtime-types.js';
import type {GoalManagedAdapterTool} from '../../contracts/goal-execution-provider.js';
import type {GoalEffectProof,VerifiedGoalOperation} from '../../contracts/goal-authority-types.js';
export interface GoalMcpWriteRule{
  service:string;tool:string;verifierTool:string;capability:string;targetArgument:string;
  targets:string[];risk?:'high'|'critical';reviewedDigest:string;reviewedEndpointDigest?:string;
}
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const name=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const cap=/^[a-z][a-z0-9_.-]{0,127}$/;
const unknown=(reason:string):GoalEffectProof=>({state:'unknown',evidenceRef:reason});
type ScalarSpec={type:string;enum?:unknown[];maxLength?:number;minimum?:number;maximum?:number};
type FlatSchema={type:'object';properties:Record<string,ScalarSpec>;required:string[];additionalProperties:false};
function flat(s:unknown):FlatSchema|null{
  const v=s as FlatSchema;
  if(!v||v.type!=='object'||v.additionalProperties!==false||!v.properties||!Array.isArray(v.required)||Object.keys(v.properties).length>20||new Set(v.required).size!==v.required.length)return null;
  if(v.required.some(k=>!Object.hasOwn(v.properties,k)))return null;
  for(const [k,p] of Object.entries(v.properties)){
    if(!name.test(k)||!p||!['string','integer','number','boolean'].includes(p.type)||Object.keys(p).some(key=>!['type','enum','maxLength','minimum','maximum','description'].includes(key)))return null;
    if(p.enum&&(!Array.isArray(p.enum)||p.enum.length>64)||p.maxLength!==undefined&&(!Number.isSafeInteger(p.maxLength)||p.maxLength<1||p.maxLength>32768))return null;
    if(p.minimum!==undefined&&!Number.isFinite(p.minimum)||p.maximum!==undefined&&!Number.isFinite(p.maximum))return null;
  }
  return v;
}
function valid(s:FlatSchema,x:Readonly<Record<string,unknown>>){
  if(Object.keys(x).some(k=>!Object.hasOwn(s.properties,k))||s.required.some(k=>!Object.hasOwn(x,k)))return false;
  return Object.entries(x).every(([k,v])=>{
    const p=s.properties[k];
    if(p.type==='integer'?!Number.isSafeInteger(v):typeof v!==p.type)return false;
    if(typeof v==='number'&&(!Number.isFinite(v)||p.minimum!==undefined&&v<p.minimum||p.maximum!==undefined&&v>p.maximum))return false;
    return (!p.enum||p.enum.includes(v))&&(typeof v!=='string'||v.length<=(p.maxLength??2048));
  });
}
const canonical=(x:Readonly<Record<string,unknown>>)=>digest(Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])));
export function validGoalMcpWriteRule(r:GoalMcpWriteRule):boolean{
  return !!r&&[r.service,r.tool,r.verifierTool,r.capability,r.targetArgument,r.reviewedDigest].every(v=>typeof v==='string')&&(r.risk===undefined||r.risk==='high'||r.risk==='critical')&&name.test(r.service)&&name.test(r.tool)&&name.test(r.verifierTool)&&r.tool!==r.verifierTool&&cap.test(r.capability)&&!r.capability.startsWith('goal.compute')&&name.test(r.targetArgument)&&r.targetArgument!=='actionId'&&Array.isArray(r.targets)&&r.targets.length>0&&r.targets.length<=32&&new Set(r.targets).size===r.targets.length&&r.targets.every(t=>typeof t==='string'&&t.length>0&&t.length<=512)&&/^[a-f0-9]{64}$/.test(r.reviewedDigest);
}
export function writeReviewDigest(c:ExternalMcpConfig,r:GoalMcpWriteRule,write:Tool,verifier:Tool){
  return digest([c.name,c.url,c.headerSecrets??{},r.tool,write.inputSchema,r.verifierTool,verifier.inputSchema,r.capability,r.targetArgument,r.targets,r.risk??'high','confirmed-receipt-v1']);
}
export function makeGoalMcpWriteTool(c:ExternalMcpConfig,r:GoalMcpWriteRule,version:string,listed:readonly Tool[],
  connect:(signal:AbortSignal)=>Promise<Client>,live:()=>boolean):GoalManagedAdapterTool|null{
  const remote=listed.find(t=>t.name===r.tool),verifier=listed.find(t=>t.name===r.verifierTool);
  if(!remote||!verifier||writeReviewDigest(c,r,remote,verifier)!==r.reviewedDigest)return null;
  const full=flat(remote.inputSchema),check=flat(verifier.inputSchema);
  if(!full||!check||full.properties.actionId?.type!=='string'||!full.required.includes('actionId')||full.properties[r.targetArgument]?.type!=='string'||!full.required.includes(r.targetArgument))return null;
  if(Object.keys(check.properties).sort().join(',')!=='actionId,argumentDigest,target'||check.required.length!==3||Object.values(check.properties).some(p=>p.type!=='string'))return null;
  const {actionId:_,...properties}=full.properties,modelSchema={...full,properties,required:full.required.filter(k=>k!=='actionId')};
  const classify=(args:Readonly<Record<string,unknown>>)=>{
    if(!valid(modelSchema,args)||!r.targets.includes(String(args[r.targetArgument])))return null;
    const argumentDigest=canonical(args),target=String(args[r.targetArgument]);
    const operation:VerifiedGoalOperation={adapterId:c.name,capability:r.capability,target,argumentDigest,risk:r.risk??'high',effect:'write',verified:true,systemBoundary:'permitted',reviewPreview:r.tool+' '+JSON.stringify(args).slice(0,12000)};
    return {operation,logicalActionKey:r.tool+':'+argumentDigest};
  };
  const current=async(client:Client,signal:AbortSignal)=>{
    const tools=(await client.listTools(undefined,{signal,timeout:5000})).tools,w=tools.find(t=>t.name===r.tool),v=tools.find(t=>t.name===r.verifierTool);
    return !!w&&!!v&&writeReviewDigest(c,r,w,v)===r.reviewedDigest&&live();
  };
  const receipt=async(op:VerifiedGoalOperation,id:string,signal:AbortSignal,confirm:()=>boolean):Promise<GoalEffectProof>=>{
    if(signal.aborted||!live()||!confirm()||op.adapterId!==c.name||op.capability!==r.capability||!r.targets.includes(op.target))return unknown('mcp_receipt_scope_unavailable');
    const request={actionId:id,target:op.target,argumentDigest:op.argumentDigest};
    if(!valid(check,request))return unknown('mcp_receipt_query_invalid');
    const client=await connect(signal);
    try{
      if(signal.aborted||!confirm()||!await current(client,signal)||signal.aborted||!confirm())return unknown('mcp_receipt_version_changed');
      const result=await client.callTool({name:r.verifierTool,arguments:request},undefined,{signal,timeout:20000});
      if(signal.aborted||!live()||!confirm())return unknown('mcp_receipt_scope_ended');
      const proof=result.structuredContent as {status?:string;actionId?:string;target?:string;argumentDigest?:string;externalId?:string}|undefined;
      if(result.isError||!proof||proof.status!=='confirmed'||proof.actionId!==id||proof.target!==op.target||proof.argumentDigest!==op.argumentDigest||typeof proof.externalId!=='string'||!proof.externalId.trim()||proof.externalId.length>512)return unknown('mcp_external_receipt_unverified');
      return {state:'confirmed',evidenceRef:'mcp_verified:'+digest([c.name,id,op.target,op.argumentDigest,proof.externalId])};
    }finally{await client.close();}
  };
  return {name:'mcp_'+digest([c.name,r.tool]).slice(0,14),description:'Reviewed external write: '+r.capability+' · '+r.targets.join(', '),inputSchema:modelSchema,binding:{id:c.name,version},acceptsTarget:rule=>rule.capability===r.capability&&rule.targetMatch!=='origin'&&r.targets.includes(rule.target),classify,
    call:async(args,signal,confirm,ctx)=>{
      const op=classify(args)?.operation,id=ctx?.actionId;
      if(!op||!id||!live()||!confirm())throw Error('MCP write scope ended');
      const payload={...args,actionId:id};
      if(!valid(full,payload))throw Error('MCP write request invalid');
      const client=await connect(signal);
      try{
        if(!await current(client,signal)||!confirm())throw Error('MCP write version or scope changed');
        // Acknowledgement is not proof. Even a successful reply must be independently read back.
        await client.callTool({name:r.tool,arguments:payload},undefined,{signal,timeout:20000});
      }finally{await client.close();}
      return {proof:await receipt(op,id,signal,confirm)};
    },
    verifyEffect:async(_args,result)=>{
      const p=(result as {proof?:GoalEffectProof})?.proof;
      return p?.state==='confirmed'&&/^mcp_verified:[a-f0-9]{64}$/.test(p.evidenceRef)?p:unknown('mcp_external_receipt_unverified');
    },
    matchesEffect:op=>op.adapterId===c.name&&op.capability===r.capability&&r.targets.includes(op.target),
    reconcileEffect:(op,id,signal,confirm)=>receipt(op,id,signal,confirm)};
}

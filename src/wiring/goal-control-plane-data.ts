import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {HttpError} from '../adapters/channels/web-http.js';
import type {SettingsStore} from '../adapters/config/settings-store.js';
import {configuredProxyUrl} from '../contracts/configured-proxy.js';
import {assertMcpNamespaces} from '../contracts/mcp-names.js';
import {GoalSkillPool} from '../adapters/capabilities/goal-skill-pool.js';
import type {GoalMcpPoolEntry} from '../adapters/capabilities/goal-mcp-pool.js';
import type {SecretsStore} from '../adapters/secrets/secrets-store.js';
import type {KithSettings} from '../contracts/settings-types.js';
import type {ExternalMcpConfig} from '../contracts/runtime-types.js';
import type {ExternalMcpPort} from '../contracts/ports.js';
import {redactSecrets} from '../kernel/dlp.js';

const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const mask='[已隐藏]';
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const unavailable=(message:string):never=>{throw new HttpError(409,message);};
export const goalControlPlaneFeatures={
  modelProbe:true,modelQuotas:false,sitesVerify:true,sitesOpen:true,loginRequests:false,im:false,observability:false,
  health:true,backup:false,maintenance:false,archive:false,emailConnect:true,secretsWrite:true,mcpWrite:true,
  persona:true,toolsInspect:false,modelFallbacks:false,legacyAssignments:false,networkProbe:false,sandbox:false,
  oauth:false,nativeAcpDirectory:true,memoryService:true,approvalNotices:false,
} as const;

export function cleanGoalSettingText(v:string):string{
  // Existing settings may contain an embedded password or query credential. Preserve on disk, never echo it.
  try{const u=new URL(v);if(u.username||u.password||u.search||u.hash)return mask;}catch{}
  return redactSecrets(v);
}
function project(v:unknown):unknown{
  if(typeof v==='string')return cleanGoalSettingText(v);
  if(Array.isArray(v))return v.map(project);
  if(record(v))return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,/^(?:password|passwd|secret|token|apiKey|accessToken|refreshToken)$/i.test(k)&&x?mask:project(x)]));
  return v;
}
export function settingsView(settings:SettingsStore){
  const current=settings.get();
  const publicValue=project(current) as KithSettings;
  publicValue.models={...publicValue.models,connections:publicValue.models.connections.map(c=>{
    const {secretName:_secret,...info}=c;
    return c.kind==='acp'?{...info,acp:{preset:c.acp.preset,profileId:c.acp.profileId,apiKeyEnv:c.acp.apiKeyEnv}} as typeof c:info as typeof c;
  })};
  // Separate revision domain: model/credential/email changes do not invalidate unrelated persona/settings drafts.
  return {settings:publicValue,revision:hash([current.persona,current.network,current.sites,current.memoryService]),features:goalControlPlaneFeatures};
}
const supported=new Set(['persona','network','sites','memoryService']);
const memoryKeys=new Set(['enabled','baseUrl','mcpGatewayUrl','ownerId','sourceId']);
function endpoint(v:unknown,allowProxy=false):string{
  if(typeof v!=='string'||v.length>2048)throw new HttpError(400,'地址格式无效');
  if(allowProxy){
    if(!v.trim())return '';
    try{return configuredProxyUrl(v.trim()).href;}
    catch{throw new HttpError(400,'代理仅支持 HTTP、HTTPS、SOCKS5 或 SOCKS5H，认证须同时填写用户名和密码，不含路径、参数或片段（SOCKS 暂不支持 IPv6 字面地址）');}
  }
  try{
    const u=new URL(v);
    if(!['https:','http:'].includes(u.protocol)||u.search||u.hash||u.username||u.password)throw Error();
    if(u.protocol==='http:'&&!['localhost','127.0.0.1','[::1]'].includes(u.hostname))throw Error();
    return u.href;
  }catch{throw new HttpError(400,'请使用安全有效的 HTTP(S) 地址，不含参数或片段');}
}
/** Exact revision + field-specific write policy; retired settings stay durable and untouched. */
export function updateGoalSettings(settings:SettingsStore,body:Record<string,unknown>,memoryBound=false){
  const current=settings.get(),view=settingsView(settings),{revision,...updates}=body;
  if(revision!==view.revision)unavailable('配置已更新，请刷新后重新保存');
  const patch:Partial<KithSettings>={};
  for(const [key,value] of Object.entries(updates)){
    const previous=(view.settings as unknown as Record<string,unknown>)[key];
    if(isDeepStrictEqual(value,previous))continue;
    if(!supported.has(key))unavailable('该设置未接入 Goal 运行时，原配置保持不变：'+key);
    if(key==='network'){
      if(!record(value)||Object.keys(value).some(k=>k!=='proxyUrl'))throw new HttpError(400,'网络配置无效');
      if(value.proxyUrl!==undefined&&value.proxyUrl!==view.settings.network.proxyUrl)patch.network={...current.network,proxyUrl:endpoint(value.proxyUrl,true)};
    }
    if(key==='persona'){
      if(!record(value)||Object.keys(value).some(k=>!['assistantName','userName','tonePreset','stylePrompt'].includes(k)))throw new HttpError(400,'个性设置无效');
      const before=(view.settings.persona??{}) as Record<string,unknown>,next={...current.persona} as Record<string,unknown>;
      for(const [k,v] of Object.entries(value)){
        if(isDeepStrictEqual(before[k],v))continue;
        if(typeof v!=='string'||v.length>(k==='stylePrompt'?1200:40)||k==='tonePreset'&&!['default','patrick','worker','concise','warm','custom'].includes(v))throw new HttpError(400,'个性字段格式无效');
        next[k]=v;
      }
      patch.persona=next as unknown as KithSettings['persona'];
    }
    if(key==='memoryService'){
      if(!record(value))throw new HttpError(400,'记忆服务配置无效');
      const old=(view.settings.memoryService??{}) as Record<string,unknown>,next={...current.memoryService} as Record<string,unknown>;
      for(const [k,v] of Object.entries(value)){
        if(isDeepStrictEqual(v,old[k]))continue;
        if(!memoryKeys.has(k))unavailable('该旧记忆调节项尚未接入 Goal 运行时：'+k);
        if(k!=='enabled'&&(memoryBound||current.memoryService?.enabled))unavailable('已有记忆服务绑定；更换地址、来源、所有者或网关需要独立迁移和重新审核。');
        if(k==='enabled'&&typeof v!=='boolean'||['ownerId','sourceId'].includes(k)&&(typeof v!=='string'||!/^[A-Za-z0-9._:-]{1,64}$/.test(v)))throw new HttpError(400,'记忆服务字段格式无效');
        next[k]=k==='baseUrl'||k==='mcpGatewayUrl'&&v!==''?endpoint(v):v;
      }
      patch.memoryService=next as unknown as KithSettings['memoryService'];
    }
    if(key==='sites'){
      if(!Array.isArray(value)||value.length>64||!value.every(record))throw new HttpError(400,'站点配置无效');
      const ids=new Set<string>(),names=new Set<string>();
      patch.sites=value.map(site=>{
        const orig=current.sites?.find(x=>x.id===site.id),old=view.settings.sites?.find(x=>x.id===site.id);
        if(typeof site.id!=='string'||!/^[a-z0-9_-]{1,64}$/.test(site.id)||ids.has(site.id)||
          typeof site.name!=='string'||!site.name.trim()||site.name.length>100||names.has(site.name.trim().toLowerCase())||
          !['token','browser'].includes(String(site.authMode)))throw new HttpError(400,'站点名称、ID 或认证方式无效或重复');
        ids.add(site.id);names.add(site.name.trim().toLowerCase());
        if(orig&&old&&isDeepStrictEqual(site,old))return orig;
        const actual={...site};
        if(orig&&old)for(const [k,v] of Object.entries(site))if(isDeepStrictEqual(v,(old as unknown as Record<string,unknown>)[k]))actual[k]=(orig as unknown as Record<string,unknown>)[k];
        if(typeof actual.secretPrefix!=='string'||!/^[A-Z0-9_]{1,24}$/.test(actual.secretPrefix)||actual.note!==undefined&&typeof actual.note!=='string')throw new HttpError(400,'站点凭据前缀或备注无效');
        const url=actual.url===orig?.url&&orig?orig.url:endpoint(actual.url);
        // Only the probe service sets lastVerifiedAt; editing credentials or target cannot supply proof.
        return {id:actual.id,name:actual.name,authMode:actual.authMode,secretPrefix:actual.secretPrefix,note:actual.note,url,
          lastVerifiedAt:orig&&url===orig.url&&actual.authMode===orig.authMode&&actual.secretPrefix===orig.secretPrefix?orig.lastVerifiedAt:undefined};
      }) as KithSettings['sites'];
    }
  }
  if(patch.network&&patch.network.proxyUrl!==current.network.proxyUrl){
    patch.models={...current.models,revision:current.models.revision+1};
    patch.emails=current.emails?.map(a=>a.useProxy?{...a,lastVerifiedAt:undefined}:a);
  }
  if(Object.keys(patch).length)settings.update(patch);
  return settingsView(settings);
}
function secureMcpFile(workspace:string,name='mcp.json'){
  const dir=path.join(fs.realpathSync(workspace),'config'),p=path.join(dir,name);
  if(fs.realpathSync(dir)!==dir)throw new HttpError(409,'MCP 配置目录不可信');
  try{const s=fs.lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||s.size>1024*1024)throw new HttpError(409,'MCP 配置文件不可信');}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  return p;
}
function readMcpConfig(workspace:string):ExternalMcpConfig[]{
  const p=secureMcpFile(workspace);
  try{
    const value:unknown=JSON.parse(fs.readFileSync(p,'utf8'));
    if(!record(value)||!Array.isArray(value.servers)||value.servers.length>128||!value.servers.every(c=>record(c)&&typeof c.name==='string'))throw Error('invalid');
    return value.servers as unknown as ExternalMcpConfig[];
  }catch(e){
    if((e as NodeJS.ErrnoException).code==='ENOENT')return [];
    throw new HttpError(409,'原 MCP 配置无效，已保留；需修复原文件后再保存');
  }
}
function reviewedMcpNames(workspace:string):Set<string>{
  const p=secureMcpFile(workspace,'goal-mcp.json');
  try{
    const v:unknown=JSON.parse(fs.readFileSync(p,'utf8'));
    if(!record(v)||[v.readTools,v.writeTools].some(x=>x!==undefined&&!Array.isArray(x)))throw Error('invalid');
    return new Set([...(v.readTools as unknown[]??[]),...(v.writeTools as unknown[]??[])].filter(record).flatMap(x=>typeof x.service==='string'?[x.service]:[]));
  }catch(e){
    if((e as NodeJS.ErrnoException).code==='ENOENT')return new Set();
    throw new HttpError(409,'原 MCP 审核文件无效，未修改配置');
  }
}
function saveMcpConfig(workspace:string,old:ExternalMcpConfig[],next:ExternalMcpConfig[]){
  assertMcpNamespaces(next);
  const p=secureMcpFile(workspace),tmp=p+'.'+randomUUID()+'.tmp';
  try{
    fs.writeFileSync(tmp,JSON.stringify({servers:next},null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
    if(!isDeepStrictEqual(readMcpConfig(workspace),old))unavailable('MCP 配置已更新，请重新保存');
    fs.renameSync(tmp,p);
  }finally{fs.rmSync(tmp,{force:true});}
}
function publicMcp(c:ExternalMcpConfig){
  const value=project(c) as ExternalMcpConfig;
  if(c.env)value.env=Object.fromEntries(Object.keys(c.env).map(k=>[k,mask]));
  if(c.args)value.args=c.args.map(()=>mask);
  return value;
}
const validList=(v:unknown,max:number)=>Array.isArray(v)&&v.length<=max&&v.every(s=>typeof s==='string'&&s.length<=512);
function validMap(v:unknown){
  return v===undefined||record(v)&&Object.keys(v).length<=64&&Object.entries(v).every(([k,val])=>/^[a-zA-Z0-9_-]{1,128}$/.test(k)&&typeof val==='string'&&val.length<=8192);
}
function validateMcp(raw:Record<string,unknown>,prior?:ExternalMcpConfig):ExternalMcpConfig{
  if(prior&&isDeepStrictEqual(raw,publicMcp(prior)))return prior;
  const allowed=new Set(['name','transport','url','command','args','env','envSecrets','allowedLanes','tags','riskLevel','lockKey','useHostHome','enabled','headerSecrets']);
  if(Object.keys(raw).some(k=>!allowed.has(k)))throw new HttpError(400,'未知 MCP 配置字段');
  const next={...raw} as unknown as ExternalMcpConfig;
  if(typeof next.name!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(next.name)||
    !['http','stdio'].includes(next.transport)||typeof next.enabled!=='boolean'||!validList(next.allowedLanes,2)||
    next.allowedLanes.some(l=>!['chat','task'].includes(l))||!validList(next.tags,64)||!['low','medium','high'].includes(next.riskLevel)||
    !validMap(next.env)||!validMap(next.envSecrets)||!validMap(next.headerSecrets)||next.args!==undefined&&!validList(next.args,32))throw new HttpError(400,'MCP 配置格式无效');
  if(next.env)next.env=Object.fromEntries(Object.entries(next.env).map(([k,v])=>[k,v===mask&&prior?.env?.[k]!==undefined?prior.env[k]:v]));
  if(next.args)next.args=next.args.map((v,i)=>v===mask&&prior?.args?.[i]!==undefined?prior.args[i]:v);
  if(next.url===mask&&prior?.url)next.url=prior.url;
  if(next.transport==='http')next.url=endpoint(next.url);
  else if(typeof next.command!=='string'||!next.command.trim()||next.command.length>512)throw new HttpError(400,'请输入有效的标准输入输出命令（仅保存，不执行）');
  return next;
}
export function createGoalMcpSettings(workspace:string,secrets:SecretsStore,snapshot:()=>readonly GoalMcpPoolEntry[],refresh:()=>void){
  const manager:ExternalMcpPort={listConfigs:()=>readMcpConfig(workspace),saveConfigs:c=>saveMcpConfig(workspace,readMcpConfig(workspace),c),getServersForLane:()=>{throw Error('Goal 不挂载旧 MCP 客户端');}};
  const stale=new Map<string,string>();
  const raw=()=>manager.listConfigs();
  const view=()=>{
    const configs=raw(),entries=snapshot();
    const availability=configs.map(c=>{
      const live=entries.find(e=>e.manifest.id===c.name);
      if(!c.enabled)return {name:c.name,status:'disabled',reason:'此服务已停用'};
      if(c.transport!=='http'||!c.allowedLanes?.includes('task'))return {name:c.name,status:'unsupported',reason:'Goal 只使用经过审核的 HTTP 任务工具，不启动标准输入输出客户端'};
      if(!live||stale.get(c.name)===live.manifest.version)return {name:c.name,status:'review_required',reason:'需要独立审核工具声明与当前版本'};
      stale.delete(c.name);
      return {name:c.name,status:live.manifest.health==='available'?'available':'offline',reason:live.manifest.health==='available'?'已核实工具版本；目标权限另行检查':'经审核服务当前不可用'};
    });
    return {servers:configs.map(publicMcp),revision:hash(configs),availability};
  };
  return {manager,view,save(body:Record<string,unknown>){
    const current=raw();
    if(body.revision!==hash(current))unavailable('MCP 配置已更新，请刷新后重新保存');
    if(!Array.isArray(body.servers)||body.servers.length>128||!body.servers.every(record))throw new HttpError(400,'MCP 服务列表无效');
    const next=body.servers.map(c=>validateMcp(c,current.find(p=>p.name===c.name))),reviewed=reviewedMcpNames(workspace);
    for(const c of next){
      const old=current.find(x=>x.name===c.name);
      if(reviewed.has(c.name)&&(!old||old.transport!==c.transport||old.url!==c.url||!isDeepStrictEqual(old.headerSecrets??{},c.headerSecrets??{})))unavailable('该 MCP 具有既有审核记录；请使用新服务名称并重新审核凭据目标。');
    }
    for(const c of next)if(!isDeepStrictEqual(c,current.find(p=>p.name===c.name))){
      const old=snapshot().find(e=>e.manifest.id===c.name);
      if(old)stale.set(c.name,old.manifest.version);
    }
    saveMcpConfig(workspace,current,next);refresh();
    return {ok:true,...view()};
  }};
}
export function goalSkillDocuments(workspace:string,versions:()=>readonly {manifest:{id:string;version:string};currentProfile?:unknown}[]){
  const pool=new GoalSkillPool(workspace);
  return ()=>{
    const known=versions();
    return pool.scan().map(e=>{
      const meta=/^---\r?\n([\s\S]{0,4000}?)\r?\n---/.exec(e.content)?.[1]??'';
      const field=(k:string)=>redactSecrets(new RegExp('^'+k+':\\s*(.+)$','mi').exec(meta)?.[1]?.trim()??'');
      const id=e.manifest.id,version=known.find(v=>v.manifest.id===id&&v.manifest.version===e.manifest.version);
      return {id,name:field('name')||id,description:field('description')||'本地 Skill',scope:field('scope')||'skill:'+id,
        filePath:'skills/'+id+'/SKILL.md',content:redactSecrets(e.content),version:e.manifest.version,reviewed:e.reviewed,currentProfile:version?.currentProfile??null};
    });
  };
}

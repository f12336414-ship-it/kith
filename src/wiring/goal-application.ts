import fs from 'node:fs';
import path from 'node:path';
import {GoalEmailPool} from '../adapters/email/goal-email-pool.js';
import {EmailService} from '../adapters/email/email-service.js';
import {BrowserProfiles} from '../adapters/browser/browser-profiles.js';
import {GoalMcpPool} from '../adapters/capabilities/goal-mcp-pool.js';
import {MemoryHttpClient} from '../adapters/memory/memory-http-client.js';
import {createHash,randomUUID} from 'node:crypto';
import {assertGoalBrowserOriginRoute,reviewGoalBrowserOrigin} from './goal-browser-origin-review.js';
import {SettingsStore} from '../adapters/config/settings-store.js';
import {SecretsStore} from '../adapters/secrets/secrets-store.js';
import {GoalApiModel} from '../adapters/engines/llm/goal-api-model.js';
import {createImChannels} from '../adapters/channels/im-channels.js';
import {bindImChannelRoutes} from '../adapters/channels/im-routes.js';
import {HttpError,type WebRouteModule} from '../adapters/channels/web-http.js';
import {WebChannel} from '../adapters/channels/web-channel.js';
import {WebSessions} from '../adapters/channels/web-sessions.js';
import {createGoalRuntimeRoutes} from '../adapters/channels/web-routes-goal-runtime.js';
import {availableRecoveryActions,deriveEvidenceRequirements,evaluateRunDisplayStatus,evaluateTaskDisplayStatus} from '../domain/goals/goal-recovery-policy.js';
import {EventBus} from '../kernel/event-bus.js';
import {redactSecrets} from '../kernel/dlp.js';
import {resolveModel} from '../runtime/model-routing.js';
import {isLocalModelUrl,safeGoalApiEndpoint,isGoalAcpApiProvider,goalAcpApiBridgeStatus,type ModelPin} from '../contracts/model-types.js';
import {createGoalRuntimeHost} from './goal-runtime-host.js';
import {createGoalSandboxBackends,dockerSandboxProfileRef,type DockerSandboxProfile} from './goal-sandbox-backend-wiring.js';
import {GoalNativeProviderRegistry} from './goal-native-provider-registry.js';
import {createGoalControlPlaneRoutes} from './goal-control-plane-wiring.js';
import {SqliteGoalEmailIdentities} from '../adapters/storage/sqlite-goal-email-identities.js';
import {createGoalControlPlaneReader} from '../adapters/storage/sqlite-goal-control-plane-read.js';

import type {GoalCsdnWriteProfile} from '../contracts/goal-browser.js';
export const DEFAULT_GOAL_BROWSER_PROFILES=[
  {name:'X · 浏览',origin:'https://x.com',profile:'',subresourceOrigins:['https://abs.twimg.com','https://pbs.twimg.com','https://video.twimg.com','https://ton.twimg.com','https://api.x.com','https://api.twitter.com']},
  {name:'CSDN · 浏览',origin:'https://blog.csdn.net',profile:'',subresourceOrigins:['https://csdnimg.cn','https://g.csdnimg.cn','https://img-blog.csdnimg.cn','https://img-home.csdnimg.cn','https://www.csdn.net']},
  {name:'CSDN · 主页',origin:'https://www.csdn.net',profile:'',subresourceOrigins:['https://csdnimg.cn','https://g.csdnimg.cn','https://img-blog.csdnimg.cn','https://img-home.csdnimg.cn','https://blog.csdn.net']},
  {name:'CSDN · 创作者中心',origin:'https://mp.csdn.net',profile:'',subresourceOrigins:['https://csdnimg.cn','https://g.csdnimg.cn','https://img-blog.csdnimg.cn','https://img-home.csdnimg.cn','https://bizapi.csdn.net','https://blog.csdn.net','https://www.csdn.net']},
  {name:'CSDN · 编辑器',origin:'https://editor.csdn.net',profile:'',subresourceOrigins:['https://csdnimg.cn','https://g.csdnimg.cn','https://img-blog.csdnimg.cn','https://img-home.csdnimg.cn','https://bizapi.csdn.net','https://mp.csdn.net','https://blog.csdn.net','https://www.csdn.net']},
];
export async function startGoalApplication(workspace:string,webDir:string){
  const settings=new SettingsStore(workspace),secrets=new SecretsStore(workspace);
  const executionImageId=process.env.KITH_GOAL_ACP_IMAGE_ID?.replace(/^sha256:/,'');
  if(executionImageId&&!/^[a-f0-9]{64}$/.test(executionImageId))throw Error('Invalid reviewed ACP image identity');
  const nativeProviders=new GoalNativeProviderRegistry(process.env);
  const resolveChoiceConfig=(config:ReturnType<typeof settings.get>,lane:'chat'|'task',choice?:{connectionId:string;model:string})=>{
    const pin=resolveModel(config.models,lane,undefined,choice),target=config.models.connections.find(c=>c.id===pin.connectionId&&c.version===pin.version);
    if(!target)throw Error('Pinned model connection unavailable');
    if(target.kind==='acp'){
      const native=nativeProviders.profile(target,config.network.proxyUrl);
      if(!native||!pin.model)throw Error('Native ACP connection requires a reviewed isolated adapter and fixed model');
      return {pin,catalogRevision:config.models.revision,capacity:1,executionImageId:native.config.imageId,executionKind:native.kind,sandboxProfile:dockerSandboxProfileRef(native),sandboxRequirement:'isolated_environment' as const};
    }
    if(!safeGoalApiEndpoint(target))throw Error('Reviewed API endpoint unavailable');
    const compatible=lane==='task'&&isGoalAcpApiProvider(target.provider)&&!!executionImageId;
    if(target.requiredTransport==='acp-api'&&!compatible)throw Error('Required isolated ACP API transport unavailable');
    return {pin,catalogRevision:config.models.revision,capacity:Math.min(7,target.maxTasks),executionImageId:compatible?executionImageId:undefined,executionKind:compatible?'acp-api' as const:'api' as const,...(compatible&&executionImageId?{sandboxProfile:dockerSandboxProfileRef({kind:'acp-api',imageId:executionImageId}),sandboxRequirement:'isolated_environment' as const}:{})};
  };
  const selectModel=(lane:'chat'|'task')=>resolveChoiceConfig(settings.get(),lane);
  const dockerProfiles=():DockerSandboxProfile[]=>{
    const profiles:DockerSandboxProfile[]=executionImageId?[{kind:'acp-api',imageId:executionImageId}]:[];
    const config=settings.get();
    return [...profiles,...nativeProviders.profiles(config.models.connections,config.network.proxyUrl)];
  };
  const model=()=>selectModel('task'),mainModel=()=>{
    const models=settings.get().models,task=models.connections.find(c=>c.id===models.defaults.task?.connectionId);
    return selectModel(models.defaults.chat||task?.kind==='api'&&task.requiredTransport==='acp-api'?'chat':'task');
  };
  const modelCandidates=(lane:'chat'|'task')=>{
    const config=settings.get(),models=config.models;
    const effectiveLane=lane==='chat'&&!models.defaults.chat&&models.connections.find(c=>c.id===models.defaults.task?.connectionId)?.kind!=='api'?'task':lane;
    const primary=lane==='chat'?mainModel():model();
    const out=[primary];
    if(models.defaults.autoFallbackOnQuota!==true)return out;
    const rawFallbacks=(lane==='chat'?(models.defaults.chatFallbacks??(effectiveLane==='task'?models.defaults.taskFallbacks:undefined)):models.defaults.taskFallbacks)??[];
    const seen=new Set([`${primary.pin.connectionId}:${primary.pin.model}`]);
    for(const fb of rawFallbacks){
      const k=`${fb.connectionId}:${fb.model}`;
      if(seen.has(k))continue;
      try{out.push(resolveChoiceConfig(config,lane,fb));seen.add(k);}catch{}
    }
    return out;
  };
  const autoFallbackOnQuota=()=>settings.get().models.defaults.autoFallbackOnQuota===true;
  const modelCapacity=()=>{
    const config=settings.get();
    return {revision:config.models.revision,connections:config.models.connections.filter(c=>c.kind==='api'?safeGoalApiEndpoint(c)&&(c.requiredTransport!=='acp-api'||!!executionImageId&&isGoalAcpApiProvider(c.provider)):c.models.length>0&&!!nativeProviders.profile(c,config.network.proxyUrl)).map(c=>({connectionId:c.id,connectionVersion:c.version,capacity:c.kind==='acp'?1:Math.min(7,c.maxTasks)}))};
  };
  const openModel=(pin:ModelPin)=>{
    const config=settings.get(),target=config.models.connections.find(c=>c.id===pin.connectionId&&c.version===pin.version&&c.models.includes(pin.model));
    if(!target||target.kind!=='api'||!safeGoalApiEndpoint(target)||target.requiredTransport==='acp-api')throw Error('Pinned direct API connection unavailable');
    const local=isLocalModelUrl(target.baseUrl),key=target.secretName?secrets.modelKeys.get(target.secretName):local&&target.provider==='openai-compatible'?'local':undefined;
    if(!key)throw Error('Reviewed API credential missing');
    return new GoalApiModel(pin,{provider:target.provider,model:pin.model,baseUrl:target.baseUrl,temperature:target.temperature,apiKeySecretName:target.secretName},key,local?undefined:config.network.proxyUrl);
  };
  const modelStatus=(lane:'chat'|'task')=>{
    try{
      const sel=host.activeLaneSelection(lane);
      const m=sel?.active??(lane==='chat'?mainModel():model()),config=settings.get();
      const target=config.models.connections.find(c=>c.id===m.pin.connectionId&&c.version===m.pin.version);
      if(!target)return {configured:false,label:'',status:'模型连接已失效'};
      const failoverNote=sel?.failoverActive?`（已自动切换至备用账号：${target.name}${sel.primaryCooldown?`，主账号冷却至 ${new Date(sel.primaryCooldown.untilAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}`:''}）`:'';
      const native=target.kind==='acp'?nativeProviders.connectionStatus(target,config.network.proxyUrl):undefined;
      const nativeFields=native?{native,modelPin:'fixed' as const}:{};
      const blocked=host.policyBlocked(lane);
      if(blocked)return {configured:false,label:target.name,status:blocked.reason==='sandbox_minimum_incompatible'?'原隔离要求仍生效，当前执行环境配置不符合':'隔离执行后端尚未核实',blocked:true,policyBlocked:true,...nativeFields};
      if(target.kind==='acp'){
        const health=host.providerStatus(lane);
        const prof=!health&&native?.adapter==='configured'?nativeProviders.profile(target,config.network.proxyUrl):null;
        const verified=!!prof&&controlPlaneRead.nativeExecutionVerified(prof.config.imageId,prof.config.volume.profile,target.id);
        const detail=(verified?'已核实原生 '+target.acp.preset.toUpperCase()+' 隔离执行与登录。':native!.detail)+failoverNote;
        const projected=verified?{...native!,login:'verified' as const,model:'verified' as const,detail}:native!;
        return {configured:true,label:target.name,status:health?health.retryAt>Date.now()?'原生隔离或登录待恢复：'+health.reason:'原生连接等待重新核实':detail,blocked:!!health,retryAt:health?.retryAt,native:projected,modelPin:'fixed' as const};
      }
      if(!target.secretName&&!(target.provider==='openai-compatible'&&isLocalModelUrl(target.baseUrl))||target.secretName&&!secrets.modelKeys.get(target.secretName))return {configured:false,label:target.name,status:'模型凭据缺失'};
      const health=host.providerStatus(lane);
      return {configured:true,label:target.name,status:(health?'执行环境待恢复：'+health.reason:m.sandboxProfile?'已配置 '+m.sandboxProfile.backendId+' 隔离后端，运行时核实':'已配置，运行时核实连接')+failoverNote,blocked:!!health,retryAt:health?.retryAt};
    }catch{
      const config=settings.get(),models=config.models;
      const choice=lane==='chat'?models.defaults.chat??models.defaults.task:models.defaults.task,target=models.connections.find(c=>c.id===choice?.connectionId);
      const blocked=host.policyBlocked(lane);
      if(target?.kind==='acp'){
        const native=nativeProviders.connectionStatus(target,config.network.proxyUrl);
        const modelPin=!choice?.model?'missing' as const:target.models.includes(choice.model)?'fixed' as const:'unavailable' as const;
        const status=native.adapter!=='configured'?native.detail:modelPin!=='fixed'?'原生 ACP 需要固定且存在于保存列表的模型，运行时另行核实':'隔离执行配置待恢复';
        return {configured:false,label:target.name,status,blocked:true,policyBlocked:!!blocked,native,modelPin};
      }
      if(target?.kind==='api'&&target.requiredTransport==='acp-api')return {configured:false,label:target.name,status:lane==='chat'?'受控 ACP API 连接仅用于后台执行，请分配独立主对话模型':goalAcpApiBridgeStatus(!!executionImageId).detail,blocked:true,policyBlocked:!!blocked};
      if(blocked)return {configured:false,label:target?.name??'',status:'隔离执行配置待恢复',blocked:true,policyBlocked:true};
      return {configured:false,label:target?.name??'',status:target?.kind==='api'&&!safeGoalApiEndpoint(target)?'历史接口地址不安全，原配置已保留':'未分配兼容模型'};
    }
  };
  const acpConnection=(pin:ModelPin)=>{
    const config=settings.get(),target=config.models.connections.find(c=>c.id===pin.connectionId&&c.version===pin.version&&c.models.includes(pin.model));
    if(!target||target.kind!=='api'||!safeGoalApiEndpoint(target)||!isGoalAcpApiProvider(target.provider))throw Error('ACP relay requires a pinned OpenAI-compatible API connection');
    const baseUrl=target.baseUrl??(target.provider==='openai'?'https://api.openai.com/v1':'');
    if(!baseUrl)throw Error('ACP upstream URL missing');
    const local=isLocalModelUrl(baseUrl),key=target.secretName?secrets.modelKeys.get(target.secretName):local?'local':undefined;
    if(!key)throw Error('ACP API credential missing');
    return {baseUrl,key,proxyUrl:local?undefined:config.network.proxyUrl};
  };
  let memoryClient:MemoryHttpClient|undefined,memoryTransport='',memoryScope:AbortController|undefined;
  const revokeMemory=()=>{
    memoryScope?.abort();memoryClient=undefined;
    memoryScope=undefined;memoryTransport='';
    return null;
  };
  const memory=()=>{
    const cfg=settings.get().memoryService;
    if(!cfg?.enabled)return revokeMemory();
    const url=new URL(cfg.baseUrl);
    if(url.username||url.password||url.search||url.hash||url.protocol!=='https:'&&!isLocalModelUrl(cfg.baseUrl))return revokeMemory();
    const identity=createHash('sha256').update(JSON.stringify([cfg.baseUrl,cfg.sourceId,cfg.ownerId])).digest('hex');
    const transport=createHash('sha256').update(JSON.stringify([identity,cfg.mcpGatewayUrl??null])).digest('hex');
    if(!memoryClient||memoryTransport!==transport){
      revokeMemory();memoryScope=new AbortController();
      memoryClient=new MemoryHttpClient({baseUrl:cfg.baseUrl,mcpGatewayUrl:cfg.mcpGatewayUrl,secrets});memoryTransport=transport;
    }
    return {identity,sourceId:cfg.sourceId,client:memoryClient,signal:memoryScope!.signal};
  };
  const browsers=new BrowserProfiles(workspace,()=>settings.get().network.proxyUrl);
  const configuredBrowserProfiles=()=>{
    let entries=DEFAULT_GOAL_BROWSER_PROFILES;
    const browserCfgFile=path.join(workspace,'config','goal-browser.json');
    try{
      if(fs.existsSync(browserCfgFile)){
        const stat=fs.lstatSync(browserCfgFile);
        if(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<100000){
          const value=JSON.parse(fs.readFileSync(browserCfgFile,'utf8'));
          if(Array.isArray(value.profiles))entries=value.profiles;
        }
      }
    }catch{
      console.warn('[kith] Goal runtime: browser_config_invalid');
    }
    const origin=(s:string)=>{try{const u=new URL(s);return u.protocol==='https:'&&u.origin===s&&!u.username&&!u.password&&/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(u.hostname)&&!/^\d|\.(?:local|localhost|internal)$/.test(u.hostname);}catch{return false;}};
    const seen=new Set(entries.filter(e=>e&&typeof e.origin==='string').map(e=>e.origin)),ownerSites=new Set<string>();
    for(const site of settings.get().sites??[])if(site.authMode==='browser'){
      try{const u=new URL(site.url);if(u.protocol==='https:'&&!u.username&&!u.password&&origin(u.origin)&&!seen.has(u.origin)){
        entries=[...entries,{name:'站点 '+site.id+' · '+site.name.slice(0,20),origin:u.origin,profile:'',subresourceOrigins:[]}];
        seen.add(u.origin);ownerSites.add(u.origin);}}catch{}
    }
    return entries.filter(e=>e&&typeof e.name==='string'&&e.name.length<=100&&typeof e.profile==='string'&&origin(e.origin)&&Array.isArray(e.subresourceOrigins)&&e.subresourceOrigins.length<=32&&e.subresourceOrigins.every(origin)).slice(0,16).map(e=>({name:e.name+' ['+(e.profile||'default')+']',origin:e.origin,profile:e.profile||'default',subresourceOrigins:e.subresourceOrigins,connect:async()=>{
      const ownerAdded=ownerSites.has(e.origin),getProxy=()=>settings.get().network.proxyUrl;
      await reviewGoalBrowserOrigin(e.origin,ownerAdded,getProxy);
      const launcher=browsers.get(e.profile);
      if(!await launcher.ensureRunning())throw Error('Reviewed browser profile unavailable');
      const verifiedWs=await launcher.verifiedBrowserWs();
      if(!verifiedWs)throw Error('Browser route identity changed');
      assertGoalBrowserOriginRoute(ownerAdded,getProxy);
      return {endpoint:launcher.cdpUrl,verifiedWs};}}));
  };
  const configuredCsdnWriteProfiles=():GoalCsdnWriteProfile[]=>{
    const csdnSite=(settings.get().sites??[]).find(s=>s.id==='csdn'&&s.authMode==='browser'&&s.lastVerifiedAt);
    if(!csdnSite)return [];
    const file=path.join(workspace,'config','goal-csdn.json');
    try{
      if(!fs.existsSync(file))return [];
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16384)return [];
      const cfg=JSON.parse(fs.readFileSync(file,'utf8')) as {account?:unknown;profile?:unknown;defaultColumn?:unknown;dailyLimits?:{publish?:number;draft?:number;reply?:number}};
      if(typeof cfg.account!=='string'||!/^[a-zA-Z0-9_-]{2,64}$/.test(cfg.account))return [];
      const profileName=typeof cfg.profile==='string'?cfg.profile:'';
      return [{account:cfg.account,profile:profileName,defaultColumn:typeof cfg.defaultColumn==='string'?cfg.defaultColumn:undefined,dailyLimits:cfg.dailyLimits,proxyUrl:()=>settings.get().network.proxyUrl,connect:async()=>{
        const launcher=browsers.get(profileName);
        if(!await launcher.ensureRunning())throw Error('Managed CSDN browser profile unavailable');
        const verifiedWs=await launcher.verifiedBrowserWs();
        if(!verifiedWs)throw Error('CSDN browser route identity changed');
        return {endpoint:launcher.cdpUrl,verifiedWs};
      }}];
    }catch{
      console.warn('[kith] Goal runtime: csdn_config_invalid');
      return [];
    }
  };
  const emailService=new EmailService(settings,secrets);
  let emailIdentities:SqliteGoalEmailIdentities|undefined;
  const emailPool=new GoalEmailPool(()=>(settings.get().emails??[]).filter(a=>emailIdentities?.matches(a)),key=>secrets.get(key),emailService);
  const gateway=new GoalMcpPool(workspace,key=>secrets.get(key));
  const host=createGoalRuntimeHost({workspace,model,mainModel,modelCandidates,autoFallbackOnQuota,modelCapacity,persona:()=>settings.get().persona,sandboxBackends:d=>createGoalSandboxBackends({...d,dockerProfiles}),openModel,acpConnection,memory,emailPool:()=>emailPool.snapshot(),browserProfiles:configuredBrowserProfiles,csdnWriteProfiles:configuredCsdnWriteProfiles,mcpPool:()=>gateway.snapshot(),refreshMcp:()=>gateway.refresh(),onError:code=>console.warn('[kith] Goal runtime:',code)});
  const controlPlaneRead=createGoalControlPlaneReader(host.db,workspace);
  const goalRouteOptions:Parameters<typeof createGoalRuntimeRoutes>[0]={
    port:host.port,
    store:host.store,
    chat:host.chat,
    createGoal:g=>host.kernel.createGoal(g),
    reviseGoal:(g,r)=>host.kernel.reviseGoal(g,r),
    requestSchedule:(g,r,n)=>host.kernel.requestSchedule(g,r,n),
    installRoot:r=>host.authority.installOwnerAuthorization(r),
    browserArtifacts:t=>host.browserJournal.listArtifacts(t),
    browserArtifact:id=>host.browserJournal.getArtifact(id),
    authorization:id=>host.port.root(id),
    skillVersions:host.skillView,
    incidents:t=>host.incidents.list(t),
    budgetUsage:s=>host.port.budgets.usage(s),
    extendBudget:(s,v,p,n)=>host.port.extendBudget(s,v,p,n),
    pendingScopeRequests:()=>host.port.pendingScopeRequests(),
    resolveScopeRequest:(id,v,a,n,m)=>host.port.resolveScopeRequest(id,v,a,n,m),
    pendingApprovals:()=>host.port.pendingApprovals(),
    resolveApproval:(id,k,a,n)=>host.port.resolveApproval(id,k,a,n),
    recoverTask:req=>host.recoverTask({...req,issues:[],reason:'manual_recovery_request'}),
    resolveHumanReview:host.resolveHumanReview,
    verificationHistory:host.verificationHistory,
    recoveryHistory:host.recoveryHistory,
    taskHasExternalEffects:host.taskHasExternalEffects,
    kickReconcile:host.kickReconcile,
    evaluateTaskDisplayStatus,
    evaluateRunDisplayStatus,
    availableRecoveryActions,
    deriveEvidenceRequirements,
    modelHealth:()=>({chat:modelStatus('chat'),task:modelStatus('task')}),
    modelRetry:lane=>host.retryProvider(lane),
    sandboxPlacement:host.sandboxPlacement,
    sandboxCandidates:()=>[],
    capabilityGaps:host.capabilityGaps,
    discovery:host.discovery.list,
    legacyHistory:(id,before)=>host.legacyHistory.goal(id,before),
    legacyReview:(id,r)=>host.legacyReview.prepare(id,r),
    legacyReviewStatus:id=>host.legacyReview.inspect(id),
    recentIncidents:()=>host.incidents.recent().map(i=>({...i,diagnostic:host.diagnostics.status(i.id),issueDraft:host.diagnostics.issueDraft(i.id)})),
    memorySearch:async(q,s)=>({
      local:host.chatStore.searchHistory(q,20).map(m=>({...m,text:redactSecrets(m.text)})),
      remote:await host.memoryOwner.search(q,s).then(r=>({...r,items:r.items.map(i=>({...i,text:redactSecrets(i.text)}))})),
    }),
    memoryMutate:(a,id,r,o,v)=>a==='correct'?host.memoryOwner.correct(id,r,v??'',o):host.memoryOwner.forget(id,r,o),
    memoryRebind:g=>host.memoryOwner.rebind(g),
    memoryHealth:()=>({enabled:!!settings.get().memoryService?.enabled,...host.memoryStore.health()}),
    mode:()=>host.port.runtimeMode(),
    isStopped:()=>host.port.isStopped(),
    emergencyStop:(s,n)=>host.port.emergencyStop(s,n),
    sanitize:redactSecrets,
  };
  const routes:WebRouteModule[]=[createGoalRuntimeRoutes(goalRouteOptions)];
  emailIdentities=new SqliteGoalEmailIdentities(workspace);
  for(const account of settings.get().emails??[])emailIdentities.reserve(account);
  host.refresh();
  const cleanups:Array<()=>Promise<void>>=[];
  const im=createImChannels({
    workspaceDir:workspace,
    settings,
    secrets,
    sendMessage:(text,requestId)=>host.chat.ask(requestId??'im-'+randomUUID(),text),
    stopActive:async()=>({stopped:host.chat.abortActive()}),
    tryHandleApproval:async text=>{
      const normalized=text.trim().toLowerCase();
      const decision=/^(同意|允许|批准|approve|yes)$/.test(normalized)
        ? true
        : /^(拒绝|禁止|deny|no)$/.test(normalized)
          ? false
          : null;
      if(decision===null)return null;
      const pending=host.port.pendingApprovals();
      if(pending.length!==1)return '当前有 '+pending.length+' 项待审批操作，请在网页端逐项处理。';
      const item=pending[0];
      const ok=host.port.resolveApproval(item.id,item.operationKey,decision,Date.now());
      return ok?(decision?'已批准该操作。':'已拒绝该操作。'):'审批状态已变化，请在网页端核实。';
    },
  });
  const imRoutes=bindImChannelRoutes({qqBot:im.qqBotChannel,qqQrBind:im.qqQrBind,weixin:im.weixinChannel});
  const guardedImRoutes:WebRouteModule={
    name:'goal-im-channels',
    handle(ctx){
      const p=ctx.url.pathname;
      if(!p.startsWith('/api/channels/'))return false;
      const isWebhook=ctx.method==='POST'&&p==='/api/channels/qqbot/webhook';
      if(!isWebhook&&!ctx.ownerSessionKey)throw new HttpError(403,'IM 通道管理仅允许已配对的用户浏览器');
      if(!isWebhook)ctx.res.setHeader('Cache-Control','no-store');
      return imRoutes.handle(ctx);
    },
  };
  routes.push(guardedImRoutes);
  routes.push(...createGoalControlPlaneRoutes({
    workspace,settings,secrets,browsers,email:emailService,emailIdentities,
    controlPlaneRead,
    refresh:()=>{revokeMemory();host.refresh();},
    mcp:()=>gateway.snapshot(),
    skillVersions:host.skillView,
    nativeProviders,
    acpApiBridgeConfigured:!!executionImageId,
    modelStatus,
    runtimeMode:()=>host.port.runtimeMode(),
    stopped:()=>host.port.isStopped(),
    onClose:fn=>cleanups.push(fn),
  }));
  const web=new WebChannel(webDir,routes,new EventBus(),{port:process.env.KITH_PORT!==undefined?Number(process.env.KITH_PORT):undefined,
    sessions:new WebSessions(workspace),entryPage:'goal-app.html',getHealthStatus:()=>({online:true,mode:host.port.runtimeMode()==='active'?'goal-active':'goal-candidate'})});
  const stopIm=async()=>{
    im.qqQrBind.dispose();
    await Promise.allSettled([im.qqBotChannel.stop(),im.weixinChannel.stop()]);
  };
  try{
    await web.start();
    host.start();
    await Promise.all([im.qqBotChannel.start(),im.weixinChannel.start()]);
    console.log('[kith] Goal runtime ready on http://127.0.0.1:'+web.getPort()+' ('+host.port.runtimeMode()+')');
    const close=async()=>{
      revokeMemory();
      await Promise.allSettled(cleanups.map(fn=>fn()));
      await stopIm();
      await web.stop();
      await host.close();
      browsers.dispose();
    };
    process.once('SIGINT',()=>void close());
    process.once('SIGTERM',()=>void close());
    return {host,web,close};
  }catch(e){
    revokeMemory();
    await Promise.allSettled(cleanups.map(fn=>fn()));
    await stopIm();
    await web.stop();
    await host.close();
    browsers.dispose();
    throw e;
  }
}

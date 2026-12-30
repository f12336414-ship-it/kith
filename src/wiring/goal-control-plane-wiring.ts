import {isDeepStrictEqual} from 'node:util';
import {goalControlPlaneStats,goalMemoryEndpointBound,type GoalControlPlaneReader} from '../adapters/storage/sqlite-goal-control-plane-read.js';
import {createGoalEmailTestRoute} from './goal-control-plane-email.js';
import {createModelRoutes} from '../adapters/channels/web-routes-models.js';
import {createEmailRoutes} from '../adapters/channels/web-routes-emails.js';
import {HttpError,decodePathParam,type WebRouteModule} from '../adapters/channels/web-http.js';
import {EmailAccounts} from '../adapters/config/email-accounts.js';
import {EmailService} from '../adapters/email/email-service.js';
import {probeBrowserSiteSessions} from '../adapters/browser/site-session-probe.js';
import type {BrowserProfiles} from '../adapters/browser/browser-profiles.js';
import type {SettingsStore} from '../adapters/config/settings-store.js';
import type {SecretsStore} from '../adapters/secrets/secrets-store.js';
import type {GoalMcpPoolEntry} from '../adapters/capabilities/goal-mcp-pool.js';
import type {SqliteGoalEmailIdentities} from '../adapters/storage/sqlite-goal-email-identities.js';
import type {AcpPreset} from '../contracts/model-types.js';
import type {GoalModelHealthStatus} from '../contracts/goal-native-provider.js';
import type {GoalNativeProviderRegistry} from './goal-native-provider-registry.js';
import {GoalAgyWebLoginManager} from './goal-agy-owner-login.js';
import {CLI_PROVIDERS} from '../contracts/cli-providers.js';
import {createGoalModelManagement} from './goal-control-plane-models.js';
import {createGoalMcpSettings,goalSkillDocuments,settingsView,updateGoalSettings} from './goal-control-plane-data.js';

interface Options{
  workspace:string;settings:SettingsStore;secrets:SecretsStore;browsers:BrowserProfiles;
  email:EmailService;emailIdentities:SqliteGoalEmailIdentities;refresh:()=>void;mcp:()=>readonly GoalMcpPoolEntry[];
  skillVersions:()=>readonly {manifest:{id:string;version:string};currentProfile?:unknown}[];
  nativeProviders:GoalNativeProviderRegistry;acpApiBridgeConfigured:boolean;modelStatus(lane:'chat'|'task'):GoalModelHealthStatus;
  controlPlaneRead?:GoalControlPlaneReader;
  runtimeMode:()=>string;stopped:()=>boolean;onClose?:(fn:()=>Promise<void>)=>void;
}
function ownerOnly(route:WebRouteModule,prefix:string):WebRouteModule{
  return {name:'goal-owner-'+route.name,handle(ctx){
    if(ctx.url.pathname===prefix||ctx.url.pathname.startsWith(prefix+'/')){
      if(!ctx.ownerSessionKey)throw new HttpError(403,'配置管理仅允许已配对的用户浏览器');
      ctx.res.setHeader('Cache-Control','no-store');
    }
    return route.handle(ctx);
  }};
}
const unavailable=()=>{throw new HttpError(501,'该功能尚未接入已核实的 Goal 运行时；原有配置未删除。');};
function doctor(o:Options){
  const chat=o.modelStatus('chat'),task=o.modelStatus('task'),stopped=o.stopped();
  const verified=(m:GoalModelHealthStatus)=>m.configured&&!m.blocked&&m.native?.login!=='unknown';
  const checks=[
    {id:'runtime',label:'Goal 运行时',ok:o.runtimeMode()==='active'&&!stopped,detail:stopped?'已暂停执行':o.runtimeMode()==='active'?'正式运行模式':'当前模式：'+o.runtimeMode()},
    {id:'chat-model',label:'对话模型',ok:verified(chat),detail:chat.status},
    {id:'task-model',label:'任务模型',ok:verified(task),detail:task.status},
  ];
  return {checkedAt:new Date().toISOString(),overallOk:checks.every(c=>c.ok),checks,dbStats:o.controlPlaneRead?o.controlPlaneRead.stats():goalControlPlaneStats(o.workspace)};
}
/** One owner-only configuration plane for the Goal application; never instantiate a retired lane/scheduler. */
export function createGoalControlPlaneRoutes(o:Options):WebRouteModule[]{
  const {settings,secrets}=o,mcps=createGoalMcpSettings(o.workspace,secrets,o.mcp,o.refresh);
  const agyLogin=new GoalAgyWebLoginManager(o.workspace,settings,{agyImageId:o.nativeProviders.imageId('agy')});
  o.onClose?.(()=>agyLogin.close());
  const models=createGoalModelManagement({workspace:o.workspace,settings,secrets,mcps:mcps.manager,refresh:o.refresh,nativeProviders:o.nativeProviders,acpApiBridgeConfigured:o.acpApiBridgeConfigured,
    controlPlaneRead:o.controlPlaneRead,
    isolatedLoginReady:(c,rev,proxy)=>c.acp.preset==='agy'&&agyLogin.isReady(c.id,rev,c.acp.profileId,proxy),
    isolatedLoginPreparable:(c,proxy)=>c.acp.preset==='agy'&&agyLogin.canPrepare(c.id,proxy)});
  const skills=goalSkillDocuments(o.workspace,o.skillVersions);
  const emails=new EmailAccounts(settings,secrets,{cleanupOrphans:false,reserveIdentity:a=>o.emailIdentities.reserve(a),retireIdentity:id=>o.emailIdentities.retire(id)});
  const emailBindings={views:()=>emails.views().map(a=>({...a,maskedPassword:a.hasPassword?'******':undefined})),
    save:emails.save.bind(emails),setDefault:emails.setDefault.bind(emails),remove:emails.remove.bind(emails),markVerified:emails.markVerified.bind(emails)};
  const secretView=()=>{
    const cur=settings.get(),names=['GEMINI_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY','GOOGLE_API_KEY',
      ...cur.emails?.map(a=>a.secretKey)??[],...cur.sites?.flatMap(s=>[s.secretPrefix+'_TOKEN',s.secretPrefix+'_COOKIE',s.secretPrefix+'_USERNAME',s.secretPrefix+'_PASSWORD'])??[]];
    return secrets.listMasked(names).map(s=>({...s,masked:s.configured?'******':''}));
  };
  const basic:WebRouteModule={name:'goal-configuration',async handle(ctx){
    const p=ctx.url.pathname,method=ctx.method,send=ctx.sendJson;
    const owned=['/api/settings','/api/mcps','/api/skills','/api/tools','/api/secrets','/api/auth','/api/sites','/api/network','/api/doctor'];
    if(!owned.some(k=>p===k||p.startsWith(k+'/')))return false;
    if(!ctx.ownerSessionKey)throw new HttpError(403,'配置管理仅允许已配对的用户浏览器');
    ctx.res.setHeader('Cache-Control','no-store');
    if(p==='/api/settings'&&method==='GET'){
      const chat=o.modelStatus('chat'),choice=settings.get().models.defaults.chat??settings.get().models.defaults.task;
      const connection=settings.get().models.connections.find(c=>c.id===choice?.connectionId);
      const authorized=(connection?.kind==='api'&&!!connection.verifiedAt&&chat.configured)||(connection?.kind==='acp'&&chat.configured&&!chat.blocked&&chat.native?.login==='verified');
      send(200,{...settingsView(settings),clis:settings.detectAcpClis(),authStatus:{authorized,configured:chat.configured,
        mode:connection?.kind??'api',method:connection?.kind==='acp'?'isolated-cli':connection?.secretName?'api-key':'local',
        summary:chat.status,...(chat.native?{native:chat.native,modelPin:chat.modelPin}:{}),localCliAuth:Object.fromEntries(CLI_PROVIDERS.map(c=>[c.id,{loggedIn:false,loginCmd:c.loginCmd}]))}});
      return true;
    }
    if(p==='/api/settings'&&method==='PUT'){
      const result=updateGoalSettings(settings,await ctx.readJson(256000),o.controlPlaneRead?o.controlPlaneRead.memoryEndpointBound():goalMemoryEndpointBound(o.workspace));
      o.refresh();send(200,result);
      return true;
    }
    if(p==='/api/secrets'&&method==='GET'){send(200,{secrets:secretView()});return true;}
    if(p==='/api/secrets'&&method==='PUT'){
      const body=await ctx.readJson(32768),key=String(body.key??''),value=body.value;
      if(!/^[A-Za-z0-9_]{1,128}$/.test(key)||/^KITH_MODEL_/i.test(key)||typeof value!=='string'||!value.trim()||value.length>16384)throw new HttpError(400,'凭据名称或内容无效');
      if(settings.get().emails?.some(a=>a.secretKey===key)||/^EMAIL_/i.test(key))throw new HttpError(409,'邮箱凭据请通过邮箱绑定管理界面更新');
      secrets.set(key,value);o.refresh();
      send(200,{ok:true,secrets:secretView()});
      return true;
    }
    if(p.startsWith('/api/secrets/')&&method==='DELETE'){
      const key=decodePathParam(p.slice('/api/secrets/'.length));
      if(settings.get().emails?.some(a=>a.secretKey===key)||/^EMAIL_/i.test(key))throw new HttpError(409,'邮箱凭据请通过邮箱绑定管理界面更新');
      if(!/^[A-Za-z0-9_]{1,128}$/.test(key)||/^KITH_MODEL_/i.test(key))throw new HttpError(400,'凭据名称无效');
      secrets.remove(key);o.refresh();
      send(200,{ok:true,secrets:secretView()});
      return true;
    }
    if(p==='/api/mcps'){
      if(method==='GET'){send(200,mcps.view());return true;}
      if(method==='PUT'){send(200,mcps.save(await ctx.readJson(1024*1024)));return true;}
    }
    if((p==='/api/skills'||p.startsWith('/api/skills/'))&&method==='GET'){
      const id=p==='/api/skills'?ctx.url.searchParams.get('id'):decodePathParam(p.slice('/api/skills/'.length)),docs=skills();
      if(id){const doc=docs.find(s=>s.id===id);send(doc?200:404,doc?{skill:doc}:{error:'Skill 不存在'});}
      else send(200,{skills:docs.map(({content:_content,...doc})=>doc)});
      return true;
    }
    if(p==='/api/tools'&&method==='GET'){
      send(200,{scannedAt:new Date().toISOString(),cliTools:settings.detectAcpClis().filter(c=>c.available).map(c=>({name:c.name,path:c.path??'',source:'system',category:'发现的本机 ACP（未运行验证）'})),
        workspaceTools:[],workspaceToolsStatus:'未启用本机工具执行或自动探测',skills:skills().map(({content:_content,filePath:_path,...skill})=>skill)});
      return true;
    }
    if(p==='/api/auth/profiles'&&method==='GET'){
      const preset=ctx.url.searchParams.get('preset') as AcpPreset;
      send(200,{profiles:models.profiles(preset),verified:false,status:'旧档案配置保留；未检查本机登录凭据'});return true;
    }
    if(p==='/api/auth/oauth/prepare'&&method==='POST'){
      const body=await ctx.readJson(8192);
      const connectionId=typeof body.connectionId==='string'?body.connectionId:'';
      if(!connectionId)throw new HttpError(400,'缺少连接标识');
      const prepared=await agyLogin.prepare(connectionId);
      o.refresh();
      send(200,prepared);return true;
    }
    if(p==='/api/auth/oauth/start'&&method==='POST'){
      const body=await ctx.readJson(8192);
      const connectionId=typeof body.connectionId==='string'?body.connectionId:'';
      if(!connectionId)throw new HttpError(400,'缺少连接标识');
      send(200,{flow:await agyLogin.start(connectionId)});return true;
    }
    if(/^\/api\/auth\/oauth\/[^/]+\/code$/.test(p)&&method==='POST'){
      const body=await ctx.readJson(16384);
      send(200,{flow:await agyLogin.submitCode(decodePathParam(p.split('/')[4]),body.code)});return true;
    }
    if(/^\/api\/auth\/oauth\/[^/]+\/cancel$/.test(p)&&method==='POST'){
      send(200,await agyLogin.cancel(decodePathParam(p.split('/')[4])));return true;
    }
    if(p==='/api/sites/open'&&method==='POST'){
      const body=await ctx.readJson(4000);
      const siteId=typeof body.siteId==='string'?body.siteId.trim():'';
      const site=(settings.get().sites??[]).find(s=>s.id===siteId);
      if(!site)throw new HttpError(404,'未找到对应站点配置');
      const launcher=o.browsers.get('');
      const result=await launcher.openUrlForLogin(site.url);
      if(!result.launched)throw new HttpError(409,result.message||'专用浏览器未能启动');
      let verifyReport:Awaited<ReturnType<typeof probeBrowserSiteSessions>>|undefined;
      if(typeof launcher.isRunning==='function'||typeof launcher.verifiedBrowserWs==='function'){
        try{
          const beforeSites=settings.get().sites;
          verifyReport=await probeBrowserSiteSessions({launcher,settings,secrets,ensureBrowser:false});
          if(!isDeepStrictEqual(beforeSites,settings.get().sites))o.refresh();
        }catch{}
      }
      send(200,{ok:true,...result,siteId:site.id,url:site.url,...(verifyReport?{verifyReport}:{}),...settingsView(settings)});
      return true;
    }
    if(p==='/api/sites/verify-browser'&&method==='POST'){
      const body=await ctx.readJson(4000);
      const beforeSites=settings.get().sites;
      const report=await probeBrowserSiteSessions({launcher:o.browsers.get(''),settings,secrets,ensureBrowser:body.ensureBrowser===true});
      if(!isDeepStrictEqual(beforeSites,settings.get().sites))o.refresh();
      send(200,{...report,...settingsView(settings),verificationScope:'default_browser_cookie_metadata'});
      return true;
    }
    if(p==='/api/doctor'&&method==='GET'){send(200,doctor(o));return true;}
    return unavailable();
  }};
  return [basic,ownerOnly(createModelRoutes(models),'/api/models'),ownerOnly(createGoalEmailTestRoute(settings,secrets,emailBindings,o.email,a=>o.emailIdentities.matches(a)),'/api/emails'),
    ownerOnly(createEmailRoutes({bindings:emailBindings,email:o.email}),'/api/emails')];
}

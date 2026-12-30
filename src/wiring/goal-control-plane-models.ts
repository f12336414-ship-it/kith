import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {SettingsStore} from '../adapters/config/settings-store.js';
import type {SecretsStore} from '../adapters/secrets/secrets-store.js';
import type {GoalNativeProviderRegistry} from './goal-native-provider-registry.js';
import {ModelProviderEngine} from '../adapters/engines/llm/model-provider-engine.js';
import {ModelService} from '../runtime/model-service.js';
import {assertUnique,nativeConnectionRequest,parse,probeRequest,routeRequest,goalRouteRequest} from '../runtime/model-validation.js';
import {resolveModel} from '../runtime/model-routing.js';
import {CLI_PROVIDERS} from '../contracts/cli-providers.js';
import {isLocalModelUrl,safeGoalApiEndpoint,goalAcpApiBridgeStatus,isGoalAcpApiProvider,type AcpPreset,type ModelConnection} from '../contracts/model-types.js';
import type {OAuthPort,ExternalMcpPort} from '../contracts/ports.js';
import {activeGoalModelConnections,goalNativeExecutionVerified,type GoalControlPlaneReader} from '../adapters/storage/sqlite-goal-control-plane-read.js';
import {cleanGoalSettingText} from './goal-control-plane-data.js';

interface ModelControlOptions {
  workspace:string; settings:SettingsStore; secrets:SecretsStore; mcps:ExternalMcpPort;
  refresh():void; nativeProviders:GoalNativeProviderRegistry; acpApiBridgeConfigured:boolean;
  controlPlaneRead?:GoalControlPlaneReader;
  isolatedLoginReady?:(c:Extract<ModelConnection,{kind:'acp'}>,revision:number,proxyUrl?:string)=>boolean;
  isolatedLoginPreparable?:(c:Extract<ModelConnection,{kind:'acp'}>,proxyUrl?:string)=>boolean;
}
const unavailable=()=>{throw Error('当前仅支持经过隔离验证的原生连接，不能启动本机 ACP 或授权程序');};
const blockedProbe={ok:false,engine:'acp',latencyMs:0,detail:'原生 ACP 尚未完成隔离和登录核实；不会启动本机客户端。'};

export function createGoalModelManagement(o:ModelControlOptions){
  const profiles=(preset:AcpPreset)=>
    o.settings.get().models.connections.flatMap(c=>c.kind==='acp'&&c.acp.preset===preset&&c.acp.profileId?
      [{id:c.acp.profileId,preset,label:c.name,loggedIn:false,isSystem:false}]:[]);
  const oauth:OAuthPort={
    resolveProfileHome:unavailable,listProfiles:profiles,startFlow:async()=>unavailable(),getFlow:()=>null,
    submitCode:async()=>unavailable(),cancelFlow:unavailable,deleteProfile:unavailable,
  };
  const bridge=goalAcpApiBridgeStatus(o.acpApiBridgeConfigured);
  const readActive=()=>o.controlPlaneRead?o.controlPlaneRead.activeModelConnections():activeGoalModelConnections(o.workspace);
  const isVerified=(imageId:string,volumeProfile:string,connectionId?:string)=>o.controlPlaneRead?o.controlPlaneRead.nativeExecutionVerified(imageId,volumeProfile,connectionId):goalNativeExecutionVerified(o.workspace,imageId,volumeProfile,connectionId);
  const service=new ModelService({
    goalAcpApiBridgeConfigured:()=>o.acpApiBridgeConfigured,
    settings:o.settings,keys:o.secrets.modelKeys,oauth,
    tasks:{listActive:readActive},
    onChange:o.refresh,
    factory(target,model,proxy,testKey){
      if(target.kind!=='api')return unavailable();
      if(!safeGoalApiEndpoint(target))throw Error('旧接口地址不安全，已保留但不能验证');
      const key=target.secretName?(testKey??o.secrets.modelKeys.get(target.secretName)):undefined;
      const cfg={provider:target.provider,model,baseUrl:target.baseUrl,temperature:target.temperature,apiKeySecretName:target.secretName};
      if(!key&&(!isLocalModelUrl(target.baseUrl)||target.provider!=='openai-compatible'))throw Error('模型凭据缺失');
      return new ModelProviderEngine(cfg,{get:()=>key},[],isLocalModelUrl(target.baseUrl)?undefined:proxy);
    }
  });
  function list(){
    const config=o.settings.get(),models=config.models;
    const active=readActive();
    const cooldowns=o.controlPlaneRead?.activeQuotaCooldowns?.()??[];
    const connections=models.connections.map(c=>{
      const {secretName,...info}=c;
      const safeInfo=c.kind==='acp'?{...info,acp:{preset:c.acp.preset,profileId:c.acp.profileId,apiKeyEnv:c.acp.apiKeyEnv}}:{...info,baseUrl:c.baseUrl&&cleanGoalSettingText(c.baseUrl)};
      const rawNative=c.kind==='acp'?o.nativeProviders.connectionStatus(c,config.network.proxyUrl):undefined;
      const prof=c.kind==='acp'&&rawNative?.adapter==='configured'?o.nativeProviders.profile(c,config.network.proxyUrl):null;
      const native=c.kind==='acp'&&rawNative&&prof&&isVerified(prof.config.imageId,prof.config.volume.profile,c.id)?{...rawNative,login:'verified' as const,model:'verified' as const,detail:'已核实原生 '+c.acp.preset.toUpperCase()+' 隔离执行与登录。'}:rawNative;
      const bridgeRequired=c.kind==='api'&&c.requiredTransport==='acp-api';
      const bridgeAvailable=c.kind==='api'&&o.acpApiBridgeConfigured&&isGoalAcpApiProvider(c.provider);
      const supported=c.kind==='api'?safeGoalApiEndpoint(c)&&(!bridgeRequired||bridgeAvailable):native?.adapter==='configured';
      const credential=c.kind==='api'&&(secretName?!!o.secrets.modelKeys.get(secretName):isLocalModelUrl(c.baseUrl)&&c.provider==='openai-compatible');
      const status=native?native.detail:bridgeRequired&&!bridgeAvailable?bridge.detail:!supported?'旧接口地址不安全（仅保留配置）':!credential?'凭据缺失':c.verifiedAt?'已保存验证记录，运行时核实':'已配置，尚待验证';
      const cd=cooldowns.find(x=>x.connectionId===c.id);
      const loginReady=c.kind==='acp'&&o.isolatedLoginReady?.(c,models.revision,config.network.proxyUrl)===true;
      const loginPreparable=c.kind==='acp'&&!loginReady&&o.isolatedLoginPreparable?.(c,config.network.proxyUrl)===true;
      return {...safeInfo,name:cleanGoalSettingText(c.name),usesKey:!!secretName,status,goalSupported:supported,...(native?{native}:{}),...(loginReady?{isolatedLoginReady:true}:{}),...(loginPreparable?{isolatedLoginPreparable:true}:{}),...(cd?{cooldownUntil:new Date(cd.untilAt).toISOString(),cooldownDetail:cd.detail}:{}),...(bridgeRequired?{acpApiBridge:{...bridge,required:true}}:{}),usageVerified:false,browser:false,
        active:active.filter(t=>JSON.parse(t.payloadJson)._model.connectionId===c.id).map(t=>({taskId:t.id,scopeId:t.scopeId,status:t.status,model:JSON.parse(t.payloadJson)._model.model}))};
    });
    return {...models,connections,acpApiBridge:bridge,scopes:[],clients:CLI_PROVIDERS.map(p=>({id:p.id,name:p.displayName,oauth:false,profile:false,
      keyTargets:[],available:false,native:o.nativeProviders.adapter(p.id),goalSupported:connections.some(c=>c.kind==='acp'&&c.acp.preset===p.id&&c.goalSupported),login:p.loginCmd}))};
  }
  return {
    list,profiles,
    async inspectQuotas(ids?:string[]){
      return {quotas:Object.fromEntries(o.settings.get().models.connections.filter(c=>!ids?.length||ids.includes(c.id)).map(c=>[c.id,{connectionId:c.id,kind:c.kind,status:'unsupported',fetchedAt:new Date().toISOString(),detail:'Goal 尚未接入上游余额核实'}]))};
    },
    async probe(body:unknown){
      const input=parse(probeRequest,body),models=o.settings.get().models;
      if(models.revision!==input.revision)throw Error('配置已更新，请刷新后重试');
      const c='id' in input?models.connections.find(c=>c.id===input.id):input;
      if(c?.kind==='acp'){
        const native='acp' in c?o.nativeProviders.connectionStatus(c,o.settings.get().network.proxyUrl):o.nativeProviders.adapter(c.preset);
        return {...blockedProbe,native,detail:native.adapter==='configured'?blockedProbe.detail:native.detail};
      }
      if(c?.kind==='api'&&c.requiredTransport==='acp-api'&&(!o.acpApiBridgeConfigured||!isGoalAcpApiProvider(c.provider)))return {ok:false,engine:'api',latencyMs:0,detail:bridge.detail};
      if(c?.kind==='api'&&!safeGoalApiEndpoint(c))return {ok:false,engine:'api',latencyMs:0,detail:'接口地址不符合安全边界，未发起网络请求。'};
      return service.probe(body);
    },
    save(body:unknown){const result=service.save(body);o.refresh();
      return result;},
    createNative(body:unknown){
      const input=parse(nativeConnectionRequest,body),models=o.settings.get().models;
      if(models.revision!==input.revision)throw Error('配置已更新，请刷新后重试');
      const adapter=o.nativeProviders.adapter(input.preset);
      if(adapter.adapter!=='configured')throw Error(adapter.detail);
      const item:ModelConnection={
        id:randomUUID(),name:input.name,version:1,kind:'acp',maxTasks:input.maxTasks,
        models:[...new Set(input.models)],verifiedAt:'',httpMcp:true,
        acp:{preset:input.preset,profileId:'acct_'+randomUUID(),authMethod:''},
      };
      assertUnique(models,item);
      models.connections.push(item);
      models.revision++;
      o.settings.update({models});
      o.refresh();
      return {id:item.id,revision:models.revision};
    },
    clearCooldown(body:unknown){
      const raw=body as {connectionId?:unknown;model?:unknown};
      if(typeof raw?.connectionId!=='string'||!raw.connectionId.trim())throw Error('缺少连接标识');
      const model=typeof raw.model==='string'&&raw.model.trim()?raw.model.trim():undefined;
      o.controlPlaneRead?.clearQuotaCooldown?.(raw.connectionId.trim(),model);
      o.refresh();
      return {ok:true};
    },
    edit(body:unknown){return service.edit(body);},
    remove(body:unknown){const result=service.remove(body);o.refresh();
      return result;},
    assign(body:unknown){
      const {revision,defaults,workstreams}=parse(goalRouteRequest,body),models=o.settings.get().models;
      if(models.revision!==revision)throw Error('配置已更新，请刷新后重试');
      // Retain retired overrides and fallbacks as history, never pretend the new Goal scheduler consumes them.
      if(Object.keys(workstreams).length&&!isDeepStrictEqual(workstreams,models.workstreams))throw Error('旧工位分配已保留；当前请使用 Goal 的默认对话及任务模型');
      const validateLaneChoice=(lane:'chat'|'task',choice:{connectionId:string;model:string})=>{
        const pin=resolveModel(models,lane,undefined,choice),target=models.connections.find(c=>c.id===pin.connectionId)!;
        if(target.kind==='acp'&&(!o.nativeProviders.profile(target,o.settings.get().network.proxyUrl)||!pin.model)){
          const native=o.nativeProviders.connectionStatus(target,o.settings.get().network.proxyUrl);
          throw Error(native.adapter==='configured'?'原生 ACP 需要固定模型，运行时核实隔离和登录':native.detail);
        }
        if(target.kind==='api'&&!safeGoalApiEndpoint(target))throw Error('旧接口地址不安全，已保留但不能分配');
        if(target.kind==='api'&&target.requiredTransport==='acp-api'&&(lane==='chat'||!o.acpApiBridgeConfigured||!isGoalAcpApiProvider(target.provider)))throw Error(lane==='chat'?'受控 ACP API 连接仅用于后台执行':bridge.detail);
      };
      const next={...models.defaults};
      for(const lane of ['chat','task'] as const){
        if(!Object.hasOwn(defaults,lane)||isDeepStrictEqual(defaults[lane],models.defaults[lane]))continue;
        const choice=parse(routeRequest.shape.defaults.shape[lane],defaults[lane]);
        validateLaneChoice(lane,choice);
        next[lane]=choice;
      }
      for(const lane of ['chat','task'] as const){
        const fallback=lane==='chat'?'chatFallbacks':'taskFallbacks';
        if(!Object.hasOwn(defaults,fallback)||defaults[fallback]===undefined||isDeepStrictEqual(defaults[fallback],models.defaults[fallback]))continue;
        const parsed=parse(routeRequest.shape.defaults.shape[fallback],defaults[fallback])??[];
        const primary=next[lane],seen=new Set<string>(),clean:Array<{connectionId:string;model:string}>=[];
        for(const item of parsed){
          validateLaneChoice(lane,item);
          if(primary&&item.connectionId===primary.connectionId&&item.model===primary.model)continue;
          const k=`${item.connectionId}:${item.model}`;
          if(!seen.has(k)){seen.add(k);clean.push(item);}
        }
        if(clean.length)next[fallback]=clean;
        else delete next[fallback];
      }
      if(defaults.autoFallbackOnQuota!==undefined){
        if(defaults.autoFallbackOnQuota)next.autoFallbackOnQuota=true;
        else delete next.autoFallbackOnQuota;
      }
      if(isDeepStrictEqual(next,models.defaults))return {revision:models.revision};
      models.defaults=next;
      models.revision++;
      o.settings.update({models});
      o.refresh();
      return {revision:models.revision};
    },
  };
}

import {GoalMcpPool} from '../adapters/capabilities/goal-mcp-pool.js';
import {MemoryHttpClient} from '../adapters/memory/memory-http-client.js';
import {createHash} from 'node:crypto';
import {SettingsStore} from '../adapters/config/settings-store.js';
import {SecretsStore} from '../adapters/secrets/secrets-store.js';
import {GoalApiModel} from '../adapters/engines/llm/goal-api-model.js';
import {WebChannel} from '../adapters/channels/web-channel.js';
import {WebSessions} from '../adapters/channels/web-sessions.js';
import {createGoalRuntimeRoutes} from '../adapters/channels/web-routes-goal-runtime.js';
import {EventBus} from '../kernel/event-bus.js';
import {redactSecrets} from '../kernel/dlp.js';
import {resolveModel} from '../runtime/model-routing.js';
import {isLocalModelUrl,type ModelPin} from '../contracts/model-types.js';
import {createGoalRuntimeHost} from './goal-runtime-host.js';

export async function startGoalApplication(workspace:string,webDir:string){
  const settings=new SettingsStore(workspace),secrets=new SecretsStore(workspace);
  const executionImageId=process.env.KITH_GOAL_ACP_IMAGE_ID?.replace(/^sha256:/,'');
  if(executionImageId&&!/^[a-f0-9]{64}$/.test(executionImageId))throw Error('Invalid reviewed ACP image identity');
  const model=()=>{
    const config=settings.get(),pin=resolveModel(config.models,'task'),target=config.models.connections.find(c=>c.id===pin.connectionId&&c.version===pin.version);
    if(!target||target.kind!=='api')throw Error('Goal candidate requires reviewed API connection; ACP sandbox pending validation');
    return {pin,catalogRevision:config.models.revision,capacity:Math.min(7,target.maxTasks),executionImageId};
  };
  const openModel=(pin:ModelPin)=>{
    const config=settings.get(),target=config.models.connections.find(c=>c.id===pin.connectionId&&c.version===pin.version&&c.models.includes(pin.model));
    if(!target||target.kind!=='api')throw Error('Pinned API connection unavailable');
    const local=isLocalModelUrl(target.baseUrl),key=target.secretName?secrets.modelKeys.get(target.secretName):local&&target.provider==='openai-compatible'?'local':undefined;
    if(!key)throw Error('Reviewed API credential missing');
    return new GoalApiModel(pin,{provider:target.provider,model:pin.model,baseUrl:target.baseUrl,temperature:target.temperature,apiKeySecretName:target.secretName},key,local?undefined:config.network.proxyUrl);
  };
  const acpConnection=(pin:ModelPin,imageId:string)=>{
    if(!executionImageId||executionImageId!==imageId)throw Error('ACP image configuration changed');
    const config=settings.get(),target=config.models.connections.find(c=>c.id===pin.connectionId&&c.version===pin.version&&c.models.includes(pin.model));
    if(!target||target.kind!=='api'||!['openai','openai-compatible'].includes(target.provider))throw Error('ACP relay requires a pinned OpenAI-compatible API connection');
    const baseUrl=target.baseUrl??(target.provider==='openai'?'https://api.openai.com/v1':'');
    if(!baseUrl)throw Error('ACP upstream URL missing');
    const local=isLocalModelUrl(baseUrl),key=target.secretName?secrets.modelKeys.get(target.secretName):local?'local':undefined;
    if(!key)throw Error('ACP API credential missing');
    return {baseUrl,key,proxyUrl:local?undefined:config.network.proxyUrl};
  };
  let memoryClient:MemoryHttpClient|undefined,memoryIdentity='';
  const memory=()=>{
    const cfg=settings.get().memoryService;
    if(!cfg?.enabled)return null;
    const url=new URL(cfg.baseUrl);
    if(url.username||url.password||url.search||url.hash||url.protocol!=='https:'&&!isLocalModelUrl(cfg.baseUrl))return null;
    const identity=createHash('sha256').update(JSON.stringify([cfg.baseUrl,cfg.sourceId,cfg.ownerId])).digest('hex');
    if(!memoryClient||memoryIdentity!==identity){memoryClient=new MemoryHttpClient({baseUrl:cfg.baseUrl,mcpGatewayUrl:cfg.mcpGatewayUrl,secrets});memoryIdentity=identity;}
    return {identity,sourceId:cfg.sourceId,client:memoryClient};
  };
  const gateway=new GoalMcpPool(workspace,key=>secrets.get(key));
  const host=createGoalRuntimeHost({workspace,model,openModel,acpConnection,memory,mcpPool:()=>gateway.snapshot(),refreshMcp:()=>gateway.refresh(),onError:code=>console.warn('[kith] Goal runtime:',code)});
  const routes=[createGoalRuntimeRoutes({port:host.port,store:host.store,chat:host.chat,createGoal:g=>host.kernel.createGoal(g),installRoot:r=>host.authority.installOwnerAuthorization(r),
    skillVersions:()=>host.skills.versions(),incidents:t=>host.incidents.list(t),budgetUsage:s=>host.port.budgets.usage(s),extendBudget:(s,v,p,n)=>host.port.extendBudget(s,v,p,n),
    pendingApprovals:()=>host.port.pendingApprovals(),resolveApproval:(id,k,a,n)=>host.port.resolveApproval(id,k,a,n),isStopped:()=>host.port.isStopped(),emergencyStop:(s,n)=>host.port.emergencyStop(s,n),sanitize:redactSecrets})];
  const web=new WebChannel(webDir,routes,new EventBus(),{port:process.env.KITH_PORT!==undefined?Number(process.env.KITH_PORT):undefined,
    sessions:new WebSessions(workspace),entryPage:'goal-candidate.html',getHealthStatus:()=>({online:true,mode:'goal-candidate'})});
  try{
    await web.start();
    host.start();
    console.log('[kith] Goal runtime ready on http://127.0.0.1:'+web.getPort()+' (isolated candidate)');
    const close=async()=>{await web.stop();await host.close();};
    process.once('SIGINT',()=>void close());
    process.once('SIGTERM',()=>void close());
    return {host,web,close};
  }catch(e){await web.stop();await host.close();
    throw e;}
}

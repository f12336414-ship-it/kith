import type {GoalCsdnWriteProfile,GoalReviewedBrowserProfile} from '../contracts/goal-browser.js';
import {createHash,randomUUID} from 'node:crypto';
import type {SqliteGoalKernel} from '../adapters/storage/sqlite-goal-kernel.js';
import type {GoalKernel} from '../runtime/goal-kernel.js';
import type {SqliteGoalSkills} from '../adapters/storage/sqlite-goal-skills.js';
import {stagedSkillReviewAccepted,stagedSkillReviewFingerprint,type GoalSkillPool} from '../adapters/capabilities/goal-skill-pool.js';
import type {GoalBrowserReader} from '../adapters/browser/goal-browser-reader.js';
import type {GoalCsdnWriter} from '../adapters/browser/goal-csdn-writer.js';
import type {GoalMcpPoolEntry} from '../adapters/capabilities/goal-mcp-pool.js';
import type {GoalEmailEntry} from '../adapters/email/goal-email-pool.js';
import type {GoalManagedAdapterTool} from '../contracts/goal-execution-provider.js';
import type {CapabilityCatalogSnapshot,GoalWorkerRegistrationInput,WorkerBindingSpec,GoalWorkerRegistration} from '../contracts/goal-capability-types.js';
import type {GoalExecutionKind} from '../contracts/goal-native-provider.js';
import type {GoalSandboxProfileRef} from '../contracts/goal-sandbox-backend.js';
import type {ModelPin} from '../contracts/model-types.js';
import {capabilityInGoalScope,ruleInGoalScope,type GoalDefinition,type GoalTaskSnapshot} from '../contracts/goal-runtime-types.js';
import {materializeWorkerCapabilities,proposeWorkerBindings} from '../domain/goals/worker-capabilities.js';
export interface ReviewedGoalBlueprint{
  id:string;title:string;role:string;readOnly:boolean;resourceLocks?:readonly string[];bindings:GoalWorkerRegistrationInput['bindings'];catalog:CapabilityCatalogSnapshot;
  tools:readonly GoalManagedAdapterTool[];procedures?:string;
}
export interface GoalWorkerCatalogOptions{
  model():{pin:ModelPin;catalogRevision:number;capacity:number;executionImageId?:string;executionKind?:GoalExecutionKind;sandboxProfile?:GoalSandboxProfileRef;sandboxRequirement?:'local_isolated'|'isolated_environment'};
  modelCapacity?():{revision:number;connections:readonly {connectionId:string;connectionVersion:number;capacity:number}[]};
  blueprints?():readonly ReviewedGoalBlueprint[];
  emailPool?():readonly GoalEmailEntry[];
  browserProfiles?():readonly GoalReviewedBrowserProfile[];
  csdnWriteProfiles?():readonly GoalCsdnWriteProfile[];
  mcpPool?():readonly GoalMcpPoolEntry[];
}
export const COMMON_WORKER_PROCEDURES=[
  'Use only supplied facts and approved Kith gateway tools.',
  'Never call built-in subagents, shell commands, or local workspace filesystem tools; /work does not contain the host repository.',
  'Respect your tool call budget and reserve the final calls for required evidence, screenshots, and final output; do not repeatedly fetch the same URL when content does not change.',
  'When repairing a prior attempt, call read_prior_artifact to inspect previous staged drafts instead of redoing completed work or replaying external writes.',
  'Separate observations from verified receipts and return the complete final answer directly in this turn.',
].join(' ');
const compute:ReviewedGoalBlueprint={id:'goal-compute',title:'综合执行',role:'分析与合成',readOnly:true,bindings:{skills:[{id:'goal-compute',version:'v1'}],mcp:[]},
  catalog:{skills:[{id:'goal-compute',version:'v1',enabled:true,provides:['goal.compute'],requiresMcp:[]}],mcp:[]},tools:[],procedures:COMMON_WORKER_PROCEDURES};
export const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const sameSandboxProfile=(a?:GoalSandboxProfileRef,b?:GoalSandboxProfileRef)=>a?.backendId===b?.backendId&&a?.profileId===b?.profileId;
export const skillProfileKey=(pin?:ModelPin,kind?:GoalExecutionKind,imageId?:string,sandbox?:GoalSandboxProfileRef)=>fingerprint([pin?.connectionId,pin?.version,pin?.model,kind??'api',imageId??null,...(sandbox?[sandbox.backendId,sandbox.profileId]:[])]);
export function createGoalWorkerCatalog(o:GoalWorkerCatalogOptions,d:{port:SqliteGoalKernel;kernel:GoalKernel;skills:SqliteGoalSkills;pool:GoalSkillPool;browserReader:GoalBrowserReader;csdnWriter?:GoalCsdnWriter;now:()=>number;harnessVersion?:string}){
  const {port,kernel,skills,pool,browserReader,csdnWriter,now}=d;
  let current:readonly ReviewedGoalBlueprint[]=[];
  const modelConfig=()=>o.model();
    function refresh(){
      let config:ReturnType<typeof modelConfig>;
      try{config=modelConfig();}catch{
        const capacity=o.modelCapacity?.();
        if(capacity)port.syncModelCapacity(capacity.revision,capacity.connections);
        current=[];return false;
      }
      const capacity=o.modelCapacity?.()??{revision:config.catalogRevision,connections:[{connectionId:config.pin.connectionId,connectionVersion:config.pin.version,capacity:config.capacity}]};
      if(!port.syncModelCapacity(capacity.revision,capacity.connections)){current=[];return false;}
      const entries=pool.scan();
      for(const e of entries)skills.register(e.manifest,now(),e.reviewed);
      const mcp=o.mcpPool?.()??[];
      const services:ReviewedGoalBlueprint[]=mcp.map(e=>{
        const readOnly=!e.tools.some(t=>!!t.verifyEffect);
        return {id:'mcp:'+e.manifest.id,title:e.manifest.id,role:'已核实 MCP 服务',readOnly,resourceLocks:readOnly?[]:['mcp-write:'+e.manifest.id],bindings:{skills:[],mcp:[{id:e.manifest.id,version:e.manifest.version}]},catalog:{skills:[],mcp:[e.manifest]},tools:e.tools,procedures:COMMON_WORKER_PROCEDURES};
      });
      const profile=skillProfileKey(config.pin,config.executionKind,config.executionImageId,config.sandboxProfile);
      const standalone:ReviewedGoalBlueprint[]=entries
        .filter(e =>
          e.manifest.provides.length &&
          skills.usable(e.manifest.id, e.manifest.version, profile) &&
          (!e.staged || (
            !!d.harnessVersion &&
            stagedSkillReviewAccepted(
              stagedSkillReviewFingerprint(e, profile, d.harnessVersion, mcp.map(m => m.manifest)),
              skills.profile(e.manifest.id, e.manifest.version, profile),
            )
          ))
        )
        .flatMap(e => {
          const deps = mcp.filter(m => e.manifest.requiresMcp.some(dep => dep.serviceId === m.manifest.id));
          if (e.manifest.requiresMcp.some(dep => !deps.some(m => m.manifest.id === dep.serviceId && m.manifest.tools.some(t => t.name === dep.tool)))) return [];
          if (!deps.length && e.manifest.provides.some(c => c !== 'goal.compute' && !c.startsWith('goal.compute.'))) return [];
          const readOnly=!deps.some(dep => dep.tools.some(t => !!t.verifyEffect));
          const resourceLocks=readOnly?[]:[...new Set(deps.filter(dep => dep.tools.some(t => !!t.verifyEffect)).map(dep => 'mcp-write:'+dep.manifest.id))].sort();
          return [{
            id: 'skill:' + e.manifest.id,
            title: e.manifest.id,
            role: e.manifest.id,
            readOnly,
            resourceLocks,
            bindings: {
              skills: [{ id: e.manifest.id, version: e.manifest.version }],
              mcp: deps.map(dep => ({ id: dep.manifest.id, version: dep.manifest.version })),
            },
            catalog: { skills: [e.manifest], mcp: deps.map(dep => dep.manifest) },
            tools: deps.flatMap(dep => dep.tools),
            procedures: COMMON_WORKER_PROCEDURES + '\n\n' + e.content.slice(0, 30000),
          }];
        });
      const browserList=o.browserProfiles?.()??[];
      const browsers:ReviewedGoalBlueprint[]=typeof browserReader.groupTools==='function'
        ? (() => {
            const grouped=new Map<string,GoalReviewedBrowserProfile[]>();
            for(const p of browserList){
              const key=p.profile?.trim()||'default';
              const list=grouped.get(key)??[];
              list.push(p);
              grouped.set(key,list);
            }
            const keys=[...grouped.keys()].sort((a,b)=>(a==='default'?-1:b==='default'?1:a.localeCompare(b)));
            return keys.flatMap(profileKey=>{
              const group=grouped.get(profileKey)!;
              const tools=browserReader.groupTools(profileKey,group);
              if(!tools.length)return [];
              const binding=tools[0].binding;
              const manifest={id:binding.id,version:binding.version,health:'available' as const,tools:[{name:tools[0].name,provides:['browser.read']},{name:tools[1].name,provides:['browser.screenshot']}]};
              return [{
                id:'browser-read:'+(profileKey==='default'?'default':fingerprint(profileKey).slice(0,16)),
                title:profileKey==='default'?'受控网页只读':'受控网页只读 ['+profileKey+']',
                role:'已核实站点只读采集与截图（'+group.length+' 个站点）',
                readOnly:true,
                resourceLocks:[],
                bindings:{skills:[],mcp:[binding]},
                catalog:{skills:[],mcp:[manifest]},
                tools,
                procedures:COMMON_WORKER_PROCEDURES,
              }];
            });
          })()
        : browserList.map(p=>{
            const tools=browserReader.tools(p),binding=tools[0].binding,manifest={id:binding.id,version:binding.version,health:'available' as const,tools:[{name:tools[0].name,provides:['browser.read']},{name:tools[1].name,provides:['browser.screenshot']}]};
            return {id:'browser:'+fingerprint(p.name).slice(0,24),title:p.name,role:'受控网页读取与截图',readOnly:true,resourceLocks:[],bindings:{skills:[],mcp:[binding]},catalog:{skills:[],mcp:[manifest]},tools,procedures:COMMON_WORKER_PROCEDURES};
          });
      const csdnWriters:ReviewedGoalBlueprint[]=csdnWriter?(o.csdnWriteProfiles?.()??[]).map(p=>{
        const tools=csdnWriter.tools(p),binding=tools[0].binding,manifest={id:binding.id,version:binding.version,health:'available' as const,tools:[{name:tools[0].name,provides:['csdn.save_draft']},{name:tools[1].name,provides:['csdn.publish']},{name:tools[2].name,provides:['csdn.reply_comment']}]};
        const resourceLocks=['csdn-account:'+p.account,'browser-write:'+(p.profile?.trim()||'default')];
        return {id:'csdn-writer:'+fingerprint(p.account).slice(0,24),title:'CSDN · 自主写作与发布 ('+p.account+')',role:'受控 CSDN 草稿、发布与评论回复',readOnly:false,resourceLocks,bindings:{skills:[],mcp:[binding]},catalog:{skills:[],mcp:[manifest]},tools,procedures:COMMON_WORKER_PROCEDURES};
      }):[];
      const email:ReviewedGoalBlueprint[]=(o.emailPool?.()??[]).map(e=>{
        const readOnly=!e.manifest.tools.some(t=>t.provides.includes('email.send'));
        return {id:e.sourceId,title:e.label,role:'受控收件箱及精确收件人邮件操作',readOnly,resourceLocks:readOnly?[]:['email-account:'+e.sourceId],bindings:{skills:[],mcp:[{id:e.manifest.id,version:e.version}]},catalog:{skills:[],mcp:[e.manifest]},tools:e.tools,procedures:COMMON_WORKER_PROCEDURES};
      });
      current=[compute,...standalone,...services,...browsers,...csdnWriters,...email,...(o.blueprints?.()??[])];
      const old=port.workers();
      for(const b of current){
        const previous=old.find(w=>w.registration.id===b.id);
        if(previous&&previous.state!=='eligible')continue;
        const configFingerprint=fingerprint([config.pin,b.bindings,b.catalog,config.capacity,b.readOnly,b.resourceLocks??[],config.executionImageId,config.executionKind,...(config.sandboxProfile?[config.sandboxProfile.backendId,config.sandboxProfile.profileId,config.sandboxRequirement??null]:[])]);
        if(previous?.registration.configFingerprint===configFingerprint)continue;
        const revision=configFingerprint+':'+randomUUID();
        kernel.registerWorker({id:b.id,displayName:b.title,role:b.role,revision,configFingerprint,lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:config.capacity,readOnly:b.readOnly,
          ...(b.resourceLocks?.length?{resourceLocks:b.resourceLocks}:{}),
          modelPin:{...config.pin,source:'worker'},executionImageId:config.executionImageId,executionKind:config.executionKind,sandboxProfile:config.sandboxProfile,sandboxRequirement:config.sandboxRequirement,bindings:b.bindings},b.catalog,now(),previous?.registration.revision??null);
      }
      const hasGroupedBrowser=current.some(b=>b.id.startsWith('browser-read:'));
      for(const {registration:w,state} of old){
        if(state!=='eligible'||w.id===compute.id)continue;
        if(w.lifecycle==='temporary'&&!resolveWorker(w)){port.retireWorker(w.id,w.revision);continue;}
        if(w.lifecycle==='permanent'&&!current.some(b=>b.id===w.id)){
          if(hasGroupedBrowser&&/^browser:[a-f0-9]{24}$/.test(w.id)){port.retireWorker(w.id,w.revision);continue;}
          const unavailable=fingerprint(['unavailable',w.id,config.pin,...(config.sandboxProfile?[config.sandboxProfile.backendId,config.sandboxProfile.profileId,config.sandboxRequirement??null]:[])]);
          if(w.configFingerprint!==unavailable)kernel.registerWorker({id:w.id,revision:unavailable+':'+randomUUID(),configFingerprint:unavailable,displayName:w.displayName,role:w.role,lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:w.maxConcurrency,readOnly:w.readOnly,...(w.resourceLocks?.length?{resourceLocks:w.resourceLocks}:{}),modelPin:{...config.pin,source:'worker'},executionImageId:config.executionImageId,executionKind:config.executionKind,sandboxProfile:config.sandboxProfile,sandboxRequirement:config.sandboxRequirement,bindings:w.capabilities.bindings},{skills:[],mcp:[]},now(),w.revision);
        }
      }
      return true;
    }
    function activeRules(g:GoalDefinition,revision:number){
      const root = g.authorizationRef ? port.root(g.authorizationRef) : null;
      return root &&
        root.goalId === g.id &&
        root.goalRevision === revision &&
        root.revokedAt === null &&
        root.validUntil > now() &&
        root.validFrom <= now()
        ? root.rules.filter(r => r.mode !== 'deny' && ruleInGoalScope(g, r))
        : [];
    }
    function scoped(g:GoalDefinition,revision:number,b:ReviewedGoalBlueprint){
      const available = materializeWorkerCapabilities(b.bindings, b.catalog.skills, b.catalog.mcp).available;
      const rules = activeRules(g, revision);
      return available.filter(c =>
        capabilityInGoalScope(g, c) &&
        (
          c === 'goal.compute' ||
          c.startsWith('goal.compute.') ||
          rules.some(r =>
            r.capability === c &&
            b.tools.some(t =>
              b.bindings.mcp.some(m => m.id === t.binding.id && m.version === t.binding.version) &&
              (
                t.acceptsTarget
                  ? t.acceptsTarget(r)
                  : b.catalog.mcp.some(m =>
                      m.id === t.binding.id &&
                      m.version === t.binding.version &&
                      m.tools.some(mt => mt.provides.includes(c))
                    )
              )
            )
          )
        )
      );
    }
    function scopedCatalog(g:GoalDefinition,revision:number,required:readonly string[]):CapabilityCatalogSnapshot{
      const needed = new Set(required);
      const rules = activeRules(g, revision);
      const skillMap = new Map<string,CapabilityCatalogSnapshot['skills'][number]>();
      const mcpMap = new Map<string,CapabilityCatalogSnapshot['mcp'][number]>();
      for (const b of current) {
        const allowed = new Set(scoped(g, revision, b).filter(c => needed.has(c)));
        if (!allowed.size) continue;
        for (const s of b.catalog.skills) {
          if (!s.enabled || !b.bindings.skills.some(bs => bs.id === s.id && bs.version === s.version)) continue;
          const provides = s.provides.filter(c => allowed.has(c));
          const key = s.id + ':' + s.version;
          const prev = skillMap.get(key);
          if (prev) {
            skillMap.set(key, { ...prev, provides: [...new Set([...prev.provides, ...provides])] });
          } else if (provides.length) {
            skillMap.set(key, { ...s, provides });
          }
        }
        for (const m of b.catalog.mcp) {
          if (m.health !== 'available' || !b.bindings.mcp.some(bm => bm.id === m.id && bm.version === m.version)) continue;
          const boundTools = b.tools.filter(t => t.binding.id === m.id && t.binding.version === m.version);
          const filteredTools = m.tools.map(mt => {
            const runtimeTool = boundTools.find(t => t.name === mt.name);
            const provides = mt.provides.filter(c => {
              if (!allowed.has(c)) return false;
              if (c === 'goal.compute' || c.startsWith('goal.compute.')) return true;
              if (!runtimeTool?.acceptsTarget) return true;
              return rules.some(r => r.capability === c && runtimeTool.acceptsTarget!(r));
            });
            return { ...mt, provides };
          });
          const key = m.id + ':' + m.version;
          const prev = mcpMap.get(key);
          if (prev) {
            const toolMap = new Map(prev.tools.map(t => [t.name, t]));
            for (const t of filteredTools) {
              const existing = toolMap.get(t.name);
              toolMap.set(t.name, existing ? { ...existing, provides: [...new Set([...existing.provides, ...t.provides])] } : t);
            }
            mcpMap.set(key, { ...prev, tools: [...toolMap.values()] });
          } else {
            mcpMap.set(key, { ...m, tools: filteredTools });
          }
        }
      }
      return { skills: [...skillMap.values()], mcp: [...mcpMap.values()] };
    }
    function poolCatalog():CapabilityCatalogSnapshot{
      const skills=new Map(current.flatMap(b=>b.catalog.skills).map(s=>[s.id+':'+s.version,s])),mcp=new Map(current.flatMap(b=>b.catalog.mcp).map(m=>[m.id+':'+m.version,m]));
      return {skills:[...skills.values()],mcp:[...mcp.values()]};
    }
    function composite(bindings:WorkerBindingSpec,readOnly:boolean):ReviewedGoalBlueprint|null{
      const catalog=poolCatalog(),selectedSkills=catalog.skills.filter(s=>bindings.skills.some(b=>b.id===s.id&&b.version===s.version)),selectedMcp=catalog.mcp.filter(m=>bindings.mcp.some(b=>b.id===m.id&&b.version===m.version));
      if(selectedSkills.length!==bindings.skills.length||selectedMcp.length!==bindings.mcp.length||selectedMcp.some(m=>m.health!=='available')||materializeWorkerCapabilities(bindings,selectedSkills,selectedMcp).unavailable.length)return null;
      if(!readOnly&&!current.some(b=>!b.readOnly&&b.bindings.mcp.some(m=>bindings.mcp.some(x=>x.id===m.id&&x.version===m.version))))return null;
      const tools=[...new Map(current.flatMap(b=>b.tools).filter(t=>bindings.mcp.some(m=>m.id===t.binding.id&&m.version===t.binding.version)).map(t=>[t.binding.id+':'+t.name,t])).values()];
      if(new Set(tools.map(t=>t.name)).size!==tools.length)return null;
      const extraProcedures=[...new Set(current
        .filter(b=>b.bindings.skills.some(s=>bindings.skills.some(x=>x.id===s.id&&x.version===s.version))
          ||b.bindings.mcp.some(m=>bindings.mcp.some(x=>x.id===m.id&&x.version===m.version)))
        .map(b=>(b.procedures??'').replace(COMMON_WORKER_PROCEDURES,'').trim())
        .filter(Boolean))];
      const procedures=[COMMON_WORKER_PROCEDURES,...extraProcedures].join('\n\n').slice(0,30000);
      const lockSet=new Set<string>();
      if(!readOnly){
        for(const b of current){
          if(b.readOnly)continue;
          const overlap=b.bindings.mcp.filter(m=>bindings.mcp.some(x=>x.id===m.id&&x.version===m.version));
          if(!overlap.length)continue;
          if(b.resourceLocks?.length){
            for(const l of b.resourceLocks)lockSet.add(l);
          }else{
            for(const m of overlap)lockSet.add('binding:'+m.id);
          }
        }
      }
      const resourceLocks=[...lockSet].sort();
      return {id:'composite:'+fingerprint(bindings).slice(0,24),title:'按需能力组合',role:'临时协作执行',readOnly,resourceLocks,bindings,catalog:{skills:selectedSkills,mcp:selectedMcp},tools,procedures};
    }
    function resolveWorker(w:GoalWorkerRegistration){
      // Candidate and local Skill files/pins can change between catalog refreshes. Do not admit an old binding.
      const managed=w.capabilities.bindings.skills.filter(s=>current.some(b=>b.id==='skill:'+s.id&&b.bindings.skills.some(x=>x.id===s.id&&x.version===s.version)));
      if(managed.length){
        const config=modelConfig(),profile=skillProfileKey(config.pin,config.executionKind,config.executionImageId,config.sandboxProfile),entries=pool.scan(),mcp=(o.mcpPool?.()??[]).map(m=>m.manifest);
        for(const s of managed){
          const e=entries.find(e=>e.manifest.id===s.id&&e.manifest.version===s.version);
          if(!e||!skills.usable(s.id,s.version,profile)||e.staged&&(!d.harnessVersion||!stagedSkillReviewAccepted(stagedSkillReviewFingerprint(e,profile,d.harnessVersion,mcp),skills.profile(s.id,s.version,profile))))return null;
        }
      }
      const direct=current.find(b=>fingerprint(b.bindings)===fingerprint(w.capabilities.bindings)&&b.readOnly===w.readOnly);
      if(direct)return materializeWorkerCapabilities(direct.bindings,direct.catalog.skills,direct.catalog.mcp).unavailable.length?null:direct;
      if(w.lifecycle!=='temporary')return null;
      return composite(w.capabilities.bindings,w.readOnly);
    }
    function choose(g:GoalDefinition,revision:number,t:Pick<GoalTaskSnapshot,'effectRisk'|'capabilities'>){
      const direct=current.find(b=>(!b.readOnly||t.effectRisk==='read_only')&&t.capabilities.every(c=>scoped(g,revision,b).includes(c)));
      if(direct)return direct;
      const proposed=proposeWorkerBindings(t.capabilities,scopedCatalog(g,revision,t.capabilities));
      if(proposed.missing.length)return null;
      const b=composite(proposed.bindings,t.effectRisk==='read_only');
      return b&&t.capabilities.every(c=>scoped(g,revision,b).includes(c))?b:null;
    }
    function candidates(g:GoalDefinition,revision:number){
      const choices=current.map(b=>({readOnly:b.readOnly,capabilities:scoped(g,revision,b)})).filter(b=>b.capabilities.length);
      const union=[...new Set(choices.flatMap(b=>b.capabilities))];
      if(union.length)choices.push({readOnly:choices.every(b=>b.readOnly),capabilities:union});
      return choices;
    }
    function eligibleWorkers(runId:string,taskId:string){
      const run=port.getRun(runId),t=port.listTasks(runId).find(t=>t.id===taskId);
      if(!run||!t||run.mode!=='running'||port.isStopped())return [];
      const config=modelConfig();
      return port.workers().flatMap(({registration:w,state})=>{
        if(state!=='eligible'||w.lifecycle==='temporary'&&(w.runId!==runId||w.expiresAt!<=now())||w.modelPin?.connectionId!==config.pin.connectionId||w.modelPin.version!==config.pin.version||w.modelPin.model!==config.pin.model||w.executionImageId!==config.executionImageId||w.executionKind!==config.executionKind||!sameSandboxProfile(w.sandboxProfile,config.sandboxProfile)||w.sandboxRequirement!==config.sandboxRequirement||w.readOnly&&t.effectRisk!=='read_only')return [];
        const b=resolveWorker(w);
        if(!b||!t.capabilities.every(c=>w.capabilities.available.includes(c)&&scoped(run.definition,run.goalRevision,b).includes(c)))return [];
        return [{id:w.id,revision:w.revision}];
      });
    }
    function ensureWorker(runId:string,taskId:string){
      const run=port.getRun(runId),t=port.listTasks(runId).find(t=>t.id===taskId);
      if(!run||!t||run.mode!=='running'||port.isStopped())return false;
      if(t.state==='waiting'&&t.blocker==='authorization_missing')return true;
      if(t.state!=='ready'&&!(t.state==='waiting'&&t.blocker==='capability'))return false;
      if(run.definition.authorizationRef){const r=port.root(run.definition.authorizationRef);if(!r||r.revokedAt!==null||r.validUntil<=now()||r.goalRevision!==run.goalRevision)return true;}
      const config=modelConfig(),b=choose(run.definition,run.goalRevision,t);
      if(!b)return false;
      if(eligibleWorkers(runId,taskId).length)return true;
      return kernel.registerWorker({id:'goal-temp:'+randomUUID(),displayName:'临时 '+b.title,role:b.role,revision:fingerprint([b.bindings,b.catalog,config.pin,b.resourceLocks??[]])+':'+randomUUID(),lifecycle:'temporary',runId,expiresAt:now()+1800000,
        maxConcurrency:1,readOnly:b.readOnly,...(b.resourceLocks?.length?{resourceLocks:b.resourceLocks}:{}),modelPin:{...config.pin,source:'worker'},executionImageId:config.executionImageId,executionKind:config.executionKind,sandboxProfile:config.sandboxProfile,sandboxRequirement:config.sandboxRequirement,bindings:b.bindings},b.catalog,now());
    }
  return {refresh,scoped,choose,candidates,resolveWorker,ensureWorker,eligibleWorkers,current:()=>current};
}

import type {GoalDefinition} from '../../contracts/goal-runtime-types.js';
import type {GoalAuthorization} from '../../contracts/goal-authority-types.js';
import type {GoalSkillVersion} from '../../contracts/goal-skill-lifecycle.js';
import type {McpCapabilityManifest} from '../../contracts/goal-capability-types.js';
export function goalCapabilityGaps(g:GoalDefinition,revision:number,available:readonly string[],skills:readonly GoalSkillVersion[],mcp:readonly McpCapabilityManifest[],root:GoalAuthorization|null,now:number){
  const valid=root&&root.goalRevision===revision&&root.revokedAt===null&&root.validFrom<=now&&root.validUntil>now;
  return (g.requiredCapabilities??[]).flatMap(capability=>{
    if(capability==='capability.unresolved')return [{capability,reason:'intent_unresolved',candidates:[]}];
    if(available.includes(capability)){
      if(capability==='goal.compute'||capability.startsWith('goal.compute.'))return [];
      return valid&&root.rules.some(r=>r.capability===capability&&r.mode!=='deny')?[]:[{capability,reason:'authorization_required',candidates:[]}];
    }
    const services=mcp.filter(m=>m.tools.some(t=>t.provides.includes(capability)));
    if(services.some(m=>m.health!=='available'))return [{capability,reason:'service_offline',candidates:services.map(m=>m.id)}];
    const related=skills.filter(s=>s.manifest.provides.includes(capability));
    if(related.length)return [{capability,reason:related.some(s=>s.state==='candidate')?'candidate_skill':'binding_unavailable',candidates:related.map(s=>s.manifest.id)}];
    return [{capability,reason:'not_in_pool',candidates:[]}];
  });
}

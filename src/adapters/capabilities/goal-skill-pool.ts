import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {GoalReviewedSkillSource} from './goal-reviewed-skill-source.js';
import type {McpCapabilityManifest,SkillCapabilityManifest} from '../../contracts/goal-capability-types.js';
export interface GoalSkillPoolEntry{manifest:SkillCapabilityManifest;content:string;reviewed:boolean;staged?:true;fixtures:readonly {id:string;prompt:string;expected:string}[]}
interface Rule{id:string;provides:string[];requiresMcp:{serviceId:string;tool:string}[];reviewedVersion?:string;fixtureVersion?:string;fixtures?:{id:string;prompt:string;expected:string}[]}
const cap=/^[a-z][a-z0-9_.-]{0,127}$/;
const id=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
function fixtures(rule:Rule|undefined):GoalSkillPoolEntry['fixtures']{
  return Array.isArray(rule?.fixtures)?rule.fixtures.filter(f=>f&&id.test(f.id)&&typeof f.prompt==='string'&&f.prompt.length<=4000&&typeof f.expected==='string'&&f.expected.trim()&&f.expected.length<=1000).slice(0,12):[];
}
/** Staged candidates never inherit an approval for a different fixture oracle, model, harness or MCP dependency. */
export function stagedSkillReviewFingerprint(e:GoalSkillPoolEntry,profile:string,harnessVersion:string,mcp:readonly McpCapabilityManifest[]){
  if(!e.staged||e.fixtures.length<5||e.fixtures.length>12||new Set(e.fixtures.map(f=>f.id)).size!==e.fixtures.length)return null;
  const deps=e.manifest.requiresMcp.map(dep=>{
    const services=mcp.filter(m=>m.id===dep.serviceId);
    return services.length===1&&services[0].health==='available'&&services[0].tools.some(t=>t.name===dep.tool)?services[0]:undefined;
  });
  if(deps.some(d=>!d))return null;
  return createHash('sha256').update(JSON.stringify([profile,e.fixtures,harnessVersion,deps])).digest('hex');
}
export function stagedSkillReviewAccepted(expected:string|null,review:{fingerprint:string;reason:string;decision:string|null}|null){
  return !!expected&&review?.fingerprint===expected&&(review.reason==='promote'||review.reason==='retain')&&(review.decision==='promote'||review.decision==='retain');
}
/** Global Skill files outlive Workers; only version-matched reviewed capability declarations can be bound. */
export class GoalSkillPool{
  constructor(private readonly workspace:string){}
  scan():GoalSkillPoolEntry[]{
    let base:string;
    try{base=fs.realpathSync(this.workspace);}catch{return [];}
    const root=path.join(base,'skills'),config=path.join(base,'config','goal-skills.json');
    let rules:Rule[]=[];
    try{
      const configDir=path.dirname(config);
      if(fs.lstatSync(configDir).isSymbolicLink()||fs.realpathSync(configDir)!==path.resolve(configDir))throw Error('Untrusted Skill configuration directory');
      const stat=fs.lstatSync(config);
      if(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=1024*1024){
        const value=JSON.parse(fs.readFileSync(config,'utf8'));
        if(Array.isArray(value.skills))rules=value.skills;
      }
    }catch{}
    const out:GoalSkillPoolEntry[]=[];
    if(!fs.existsSync(root)||fs.lstatSync(root).isSymbolicLink()||fs.realpathSync(root)!==path.resolve(root))return out;
    for(const entry of fs.readdirSync(root,{withFileTypes:true}).slice(0,512)){
      if(!entry.isDirectory()||!id.test(entry.name))continue;
      const file=path.join(root,entry.name,'SKILL.md');
      try{
        const stat=fs.lstatSync(file);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.size>128000)continue;
        const content=fs.readFileSync(file,'utf8');
        const matches=rules.filter(r=>r?.id===entry.name&&Array.isArray(r.provides)&&r.provides.length<=32&&r.provides.every(x=>typeof x==='string'&&cap.test(x))&&new Set(r.provides).size===r.provides.length&&Array.isArray(r.requiresMcp)&&r.requiresMcp.length<=16&&r.requiresMcp.every(x=>x&&typeof x.serviceId==='string'&&typeof x.tool==='string'&&id.test(x.serviceId)&&id.test(x.tool)));
        const rule=matches.length===1?matches[0]:undefined;
        const version=createHash('sha256').update(JSON.stringify([content,rule?.provides??[],rule?.requiresMcp??[]])).digest('hex');
        out.push({manifest:{id:entry.name,version,enabled:true,provides:rule?.provides??[],requiresMcp:rule?.requiresMcp??[]},content,reviewed:rule?.reviewedVersion===version,fixtures:fixtures(rule)});
      }catch{}
    }
    for(const c of new GoalReviewedSkillSource(this.workspace).scanStaged()){
      const matches=rules.filter(r=>r?.id===c.manifest.id&&r.fixtureVersion===c.manifest.version);
      // Source declarations, even pinned ones, cannot define their own evaluation evidence or confer reviewed status.
      out.push({manifest:c.manifest,content:c.content,reviewed:false,staged:true,fixtures:fixtures(matches.length===1?matches[0]:undefined)});
    }
    return out;
  }
}

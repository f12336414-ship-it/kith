import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {SkillCapabilityManifest} from '../../contracts/goal-capability-types.js';
export interface GoalSkillPoolEntry{manifest:SkillCapabilityManifest;content:string;reviewed:boolean;fixtures:readonly {id:string;prompt:string;expected:string}[]}
interface Rule{id:string;provides:string[];requiresMcp:{serviceId:string;tool:string}[];reviewedVersion?:string;fixtures?:{id:string;prompt:string;expected:string}[]}
const cap=/^[a-z][a-z0-9_.-]{0,127}$/;
const id=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
/** Global Skill files outlive Workers; only version-matched reviewed capability declarations can be bound. */
export class GoalSkillPool{
  constructor(private readonly workspace:string){}
  scan():GoalSkillPoolEntry[]{
    const root=path.join(this.workspace,'skills'),config=path.join(this.workspace,'config','goal-skills.json');
    let rules:Rule[]=[];
    try{
      const stat=fs.lstatSync(config);
      if(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=1024*1024){
        const value=JSON.parse(fs.readFileSync(config,'utf8'));
        if(Array.isArray(value.skills))rules=value.skills;
      }
    }catch{}
    const out:GoalSkillPoolEntry[]=[];
    if(!fs.existsSync(root)||fs.lstatSync(root).isSymbolicLink())return out;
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
        out.push({manifest:{id:entry.name,version,enabled:true,provides:rule?.provides??[],requiresMcp:rule?.requiresMcp??[]},content,reviewed:rule?.reviewedVersion===version,fixtures:Array.isArray(rule?.fixtures)?rule.fixtures.filter(f=>f&&id.test(f.id)&&typeof f.prompt==='string'&&f.prompt.length<=4000&&typeof f.expected==='string'&&f.expected.trim()&&f.expected.length<=1000).slice(0,12):[]});
      }catch{}
    }
    return out;
  }
}

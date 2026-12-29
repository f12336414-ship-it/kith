import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {GoalDiscoverySource} from '../../contracts/goal-capability-discovery.js';
import type {SkillCapabilityManifest} from '../../contracts/goal-capability-types.js';

const segment=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const cap=/^[a-z][a-z0-9_.-]{0,127}$/;
const sha=/^[a-f0-9]{64}$/;
const hash=(value:string)=>createHash('sha256').update(value,'utf8').digest('hex');
type Pin={kind:'skill';sourceId:string;itemId:string;revision:string;sha256:string;manifestSha256:string};
interface Candidate{pin:Pin;content:string;declaration:string}
type PinnedSource=GoalDiscoverySource & {kind:'skill';localCandidate:NonNullable<GoalDiscoverySource['localCandidate']>};
type SourceRef=Omit<GoalDiscoverySource,'provides'>;
function exact(value:unknown,keys:readonly string[]):value is Record<string,unknown>{
  return typeof value==='object'&&value!==null&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
}
function pinFrom(value:unknown):Pin|null{
  if(!exact(value,['kind','sourceId','itemId','revision','sha256','manifestSha256'])||value.kind!=='skill')return null;
  for(const k of ['sourceId','itemId','revision'])if(typeof value[k]!=='string'||!segment.test(value[k] as string))return null;
  for(const k of ['sha256','manifestSha256'])if(typeof value[k]!=='string'||!sha.test(value[k] as string))return null;
  return {kind:'skill',sourceId:String(value.sourceId),itemId:String(value.itemId),revision:String(value.revision),sha256:String(value.sha256),manifestSha256:String(value.manifestSha256)};
}
function validated(pin:Pin,content:string,declaration:string){
  if(hash(content)!==pin.sha256||hash(declaration)!==pin.manifestSha256||!content.trim()||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(content))return null;
  const rule:unknown=JSON.parse(declaration);
  if(!exact(rule,['id','provides','requiresMcp'])||rule.id!==pin.itemId)return null;
  const provides=rule.provides,requiresMcp=rule.requiresMcp;
  if(!Array.isArray(provides)||!provides.length||provides.length>32||provides.some(c=>typeof c!=='string'||!cap.test(c))||new Set(provides).size!==provides.length||!Array.isArray(requiresMcp)||requiresMcp.length>16||requiresMcp.some(d=>!exact(d,['serviceId','tool'])||typeof d.serviceId!=='string'||typeof d.tool!=='string'||!segment.test(d.serviceId)||!segment.test(d.tool)))return null;
  if(new Set(requiresMcp.map(d=>JSON.stringify([d.serviceId,d.tool]))).size!==requiresMcp.length)return null;
  const version=hash(JSON.stringify(['staged-local-skill-v1',pin.sourceId,pin.itemId,pin.revision,pin.sha256,pin.manifestSha256]));
  const manifest:SkillCapabilityManifest={id:pin.itemId,version,enabled:true,provides,requiresMcp};
  const source:PinnedSource={kind:'skill',sourceId:pin.sourceId,itemId:pin.itemId,revision:pin.revision,sha256:pin.sha256,
    localCandidate:{manifestSha256:pin.manifestSha256,skillVersion:version},provides};
  return {manifest,source};
}
function dir(root:string,relative:readonly string[]){
  let current=root;
  for(const part of ['',...relative]){
    if(part)current=path.join(current,part);
    const info=fs.lstatSync(current);
    if(info.isSymbolicLink()||!info.isDirectory())throw Error('Untrusted capability source directory');
  }
  if(fs.realpathSync(current)!==current)throw Error('Noncanonical capability source directory');
  return current;
}
function file(root:string,relative:readonly string[],max:number){
  const folder=dir(root,relative.slice(0,-1)),filename=path.join(folder,relative.at(-1)!);
  const info=fs.lstatSync(filename);
  if(info.isSymbolicLink()||!info.isFile()||info.size>max||fs.realpathSync(filename)!==filename)throw Error('Untrusted capability source file');
  const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const opened=fs.fstatSync(fd);
    if(!opened.isFile()||opened.size>max||opened.dev!==info.dev||opened.ino!==info.ino)throw Error('Capability source changed');
    const bytes=Buffer.alloc(max+1),length=fs.readSync(fd,bytes,0,bytes.length,0);
    if(length>max||fs.fstatSync(fd).size!==length)throw Error('Capability source exceeded size or changed');
    // Reject invalid UTF-8, preserve a UTF-8 BOM so the pinned byte digest remains exact.
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,length));
    return text;
  }finally{fs.closeSync(fd);}
}
function syncDirectory(folder:string){
  // POSIX fsync protects the new directory entry after power loss. Windows does not open directories this way.
  if(process.platform==='win32')return;
  const fd=fs.openSync(folder,'r');
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function exists(filename:string){
  try{fs.lstatSync(filename);return true;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}
}
function samePin(a:Pin,b:Pin){return JSON.stringify(a)===JSON.stringify(b);}
function sameSource(a:SourceRef,b:PinnedSource){
  return a.kind===b.kind&&a.sourceId===b.sourceId&&a.itemId===b.itemId&&a.revision===b.revision&&a.sha256===b.sha256&&
    a.localCandidate?.manifestSha256===b.localCandidate.manifestSha256&&a.localCandidate.skillVersion===b.localCandidate.skillVersion;
}
/** Only owner-pinned local bytes are eligible for staging. No fetch, subprocess, overwrite, or authority changes. */
export class GoalReviewedSkillSource{
  private readonly root:string;
  constructor(workspace:string){
    // Workspace is chosen by the host; normalize its authorized root (e.g. macOS /var -> /private/var).
    try{this.root=fs.realpathSync(workspace);}catch{this.root=path.resolve(workspace);}
  }
  private pins():Pin[]{
    try{
      const value=JSON.parse(file(this.root,['config','goal-capability-sources.json'],256000));
      const raw:unknown[]=Array.isArray(value.sources)?value.sources.slice(0,128):[];
      const pins=raw.map(pinFrom).filter((p):p is Pin=>!!p);
      // Multiple pins targeting one pool identity are ambiguous and cannot be automatically staged.
      return pins.filter(p=>pins.filter(q=>q.itemId===p.itemId).length===1);
    }catch{return [];}
  }
  private read(pin:Pin){
    const at=['skill-sources',pin.sourceId,pin.itemId,pin.revision];
    const content=file(this.root,[...at,'SKILL.md'],128000),declaration=file(this.root,[...at,'manifest.json'],16000);
    const valid=validated(pin,content,declaration);
    return valid?{...valid,content,declaration,pin}:null;
  }
  private occupied(id:string){
    return exists(path.join(this.root,'skills',id))||exists(path.join(this.root,'skills','.goal-candidates',id+'.json'));
  }
  snapshot():readonly GoalDiscoverySource[]{
    const out:GoalDiscoverySource[]=[];
    try{
      dir(this.root,[]);
      if(exists(path.join(this.root,'skills')))dir(this.root,['skills']);
    }catch{return out;}
    for(const pin of this.pins()){
      try{
        const v=this.read(pin);
        if(!v)continue;
        if(this.occupied(pin.itemId)){
          const {localCandidate:_,...proposal}=v.source;
          out.push(proposal);
        }else out.push(v.source);
      }catch{}
    }
    return out;
  }
  /** The envelope deliberately remains a candidate, even if owner config contains a reviewedVersion. */
  scanStaged(){
    const out:{manifest:SkillCapabilityManifest;content:string;source:PinnedSource}[]=[];
    for(const pin of this.pins()){
      try{
        if(exists(path.join(this.root,'skills',pin.itemId)))continue;
        const value=JSON.parse(file(this.root,['skills','.goal-candidates',pin.itemId+'.json'],384000));
        if(!exact(value,['pin','content','declaration'])||typeof value.content!=='string'||typeof value.declaration!=='string'||Buffer.byteLength(value.content)>128000||Buffer.byteLength(value.declaration)>16000)continue;
        const stagedPin=pinFrom(value.pin);
        if(!stagedPin||!samePin(pin,stagedPin))continue;
        const v=validated(pin,value.content,value.declaration);
        if(v)out.push({...v,content:value.content});
      }catch{}
    }
    return out;
  }
  stage(ref:SourceRef):boolean{
    if(ref.kind!=='skill'||!ref.localCandidate||!segment.test(ref.itemId))return false;
    try{
      const pin=this.pins().find(p=>p.itemId===ref.itemId);
      if(!pin)return false;
      const already=()=>this.scanStaged().some(c=>sameSource(ref,c.source));
      if(this.occupied(pin.itemId))return already();
      const v=this.read(pin);
      if(!v||!sameSource(ref,v.source))return false;
      const root=dir(this.root,[]);
      try{fs.mkdirSync(path.join(root,'skills'),{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
      const skills=dir(this.root,['skills']),folder=path.join(skills,'.goal-candidates');
      try{fs.mkdirSync(folder,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
      dir(this.root,['skills','.goal-candidates']);
      const temp=path.join(folder,'.stage-'+randomUUID()),final=path.join(folder,pin.itemId+'.json');
      const fd=fs.openSync(temp,'wx',0o600);
      try{
        try{
          const candidate:Candidate={pin,content:v.content,declaration:v.declaration};
          fs.writeFileSync(fd,JSON.stringify(candidate),'utf8');fs.fsyncSync(fd);
        }finally{fs.closeSync(fd);}
        if(!this.pins().some(p=>samePin(pin,p))||exists(path.join(skills,pin.itemId)))return false;
        dir(this.root,['skills','.goal-candidates']);
        try{fs.linkSync(temp,final);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
        syncDirectory(folder);syncDirectory(skills);
        syncDirectory(root);
        return already();
      }finally{fs.unlinkSync(temp);}
    }catch{return false;}
  }
}

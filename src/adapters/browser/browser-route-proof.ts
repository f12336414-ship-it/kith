import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {verifyProfile,readProfileSentinel} from './cdp-profile.js';

/** Process-specific proof: cannot reuse a previous browser or proxy after settings change.
 * Contents stay in the local managed profile; they are never used to select a proxy. */
function digest(globalProxy:string,effectiveProxy:string){
  return createHash('sha256').update(JSON.stringify(['browser-route-v1',globalProxy,effectiveProxy])).digest('hex');
}
function proofFile(profileDir:string){return path.join(profileDir,'.kith-browser-route.json');}
export function recordBrowserRoute(profileDir:string,wsUrl:string,globalProxy:string,effectiveProxy:string){
  const file=proofFile(profileDir),temporary=file+'.'+randomUUID()+'.tmp';
  try{
    fs.writeFileSync(temporary,JSON.stringify({ws:wsUrl,route:digest(globalProxy,effectiveProxy)}),{mode:0o600,flag:'wx'});
    fs.renameSync(temporary,file);
  }finally{fs.rmSync(temporary,{force:true});}
}
export async function verifiedBrowserRoute(profileDir:string,wsUrl:string,globalProxy:string,effectiveProxy:string){
  try{
    const state=JSON.parse(fs.readFileSync(proofFile(profileDir),'utf8')),sentinel=readProfileSentinel(profileDir);
    return state.ws===wsUrl&&state.route===digest(globalProxy,effectiveProxy)&&Boolean(sentinel)&&await verifyProfile(wsUrl,sentinel!);
  }catch{return false;}
}

export function browserLaunchPending(profileDir:string){return fs.existsSync(path.join(profileDir,'.kith-browser-launch-pending'));}

/** A pending launch survives host restart. Do not make another launch until this operation
 * completed with proven exit or a verified managed browser; never kill an unknown saved PID. */
export function beginBrowserLaunch(profileDir:string):()=>void{
  fs.mkdirSync(profileDir,{recursive:true,mode:0o700});
  const file=path.join(profileDir,'.kith-browser-launch-pending'),id=randomUUID();
  fs.writeFileSync(file,id,{mode:0o600,flag:'wx'});
  return ()=>{if(fs.readFileSync(file,'utf8')===id)fs.unlinkSync(file);};
}

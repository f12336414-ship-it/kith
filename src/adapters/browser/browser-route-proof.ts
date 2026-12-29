import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {CdpSessionClient} from './cdp-session.js';
import {hasBrowserContext,validBrowserContextId} from './browser-launch-proof.js';

/** Route and profile identity are local receipts only, never used to select a network route. */
function digest(input:unknown){return createHash('sha256').update(JSON.stringify(input)).digest('hex');}
export function browserProfileIdentity(profileDir:string,launchProfileDir:string){
  const canonical=fs.realpathSync(profileDir),stat=fs.statSync(canonical,{bigint:true});
  if(!stat.isDirectory())throw Error('Managed browser profile is not a directory');
  return digest(['browser-profile-v2',canonical,stat.dev.toString(),stat.ino.toString(),launchProfileDir]);
}
function routeDigest(globalProxy:string,effectiveProxy:string){return digest(['browser-route-v2',globalProxy,effectiveProxy]);}
function proofFile(profileDir:string){return path.join(profileDir,'.kith-browser-route.json');}
function validWs(ws:string){return /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-z0-9-]{16,128}$/i.test(ws);}
export interface BrowserRouteReceipt{launchProfileDir:string;profileIdentity:string;wsUrl:string;globalProxy:string;effectiveProxy:string;contextId:string}
export function recordBrowserRoute(profileDir:string,r:BrowserRouteReceipt){
  if(!validWs(r.wsUrl)||!validBrowserContextId(r.contextId)||r.profileIdentity!==browserProfileIdentity(profileDir,r.launchProfileDir))throw Error('Reviewed browser identity changed');
  const file=proofFile(profileDir),temporary=file+'.'+randomUUID()+'.tmp';
  try{
    fs.writeFileSync(temporary,JSON.stringify({version:2,ws:r.wsUrl,profile:r.profileIdentity,route:routeDigest(r.globalProxy,r.effectiveProxy),contextId:r.contextId}),{mode:0o600,flag:'wx'});
    fs.renameSync(temporary,file);
  }finally{fs.rmSync(temporary,{force:true});}
}
export async function verifiedBrowserRoute(profileDir:string,launchProfileDir:string,wsUrl:string,globalProxy:string,effectiveProxy:string){
  try{
    const file=proofFile(profileDir),stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.size>4096||!validWs(wsUrl)||browserLaunchPending(profileDir))return false;
    const state=JSON.parse(fs.readFileSync(file,'utf8'));
    if(state.version!==2||state.ws!==wsUrl||state.profile!==browserProfileIdentity(profileDir,launchProfileDir)||
      state.route!==routeDigest(globalProxy,effectiveProxy)||!validBrowserContextId(state.contextId))return false;
    const browser=await CdpSessionClient.connect(wsUrl);
    try{return await hasBrowserContext(browser,state.contextId)&&state.profile===browserProfileIdentity(profileDir,launchProfileDir);}
    finally{browser.close();}
  }catch{return false;}
}

export function browserLaunchPending(profileDir:string){return fs.existsSync(path.join(profileDir,'.kith-browser-launch-pending'));}

/** A pending launch survives host restart. Do not make another launch until this operation
 * completed with proven exit or a verified managed browser; never kill an unknown saved PID. */
export function beginBrowserLaunch(profileDir:string):()=>void{
  fs.mkdirSync(profileDir,{recursive:true,mode:0o700});
  const file=path.join(profileDir,'.kith-browser-launch-pending'),id=randomUUID();
  fs.writeFileSync(file,id,{mode:0o600,flag:'wx'});
  return ()=>{if(fs.readFileSync(file,'utf8')!==id)throw Error('Browser launch marker changed');fs.unlinkSync(file);};
}

import {createHash} from 'node:crypto';
import type {GoalBrowserContext,GoalBrowserJournal,GoalBrowserResource,GoalReviewedBrowserProfile} from '../../contracts/goal-browser.js';
import type {GoalManagedAdapterTool} from '../../contracts/goal-execution-provider.js';
import {CdpSessionClient} from './cdp-session.js';
import {resolveBrowserWsUrl} from './cdp-profile.js';
import {evalCdpValue,readCdpMeta,sleep} from './cdp-browser-guards.js';
import {buildExtractScript} from './cdp-browser-scripts.js';
const digest=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
type Profile=GoalReviewedBrowserProfile;
type TargetInfo={targetId:string;type:string;url:string};
const isLocalEndpoint=(v:string)=>/^http:\/\/127\.0\.0\.1:\d+$/.test(v);
const TWO_PART_SUFFIXES=new Set([
  'com.cn','net.cn','org.cn','gov.cn','edu.cn',
  'co.uk','org.uk','ac.uk',
  'co.jp','ne.jp','or.jp',
  'com.hk','com.tw','com.au','com.sg',
]);
const PASSIVE_ASSET_TYPES=new Set(['Stylesheet','Font','Image','Media']);
function registrableDomain(host:string):string|null{
  const h=host.trim().toLowerCase().replace(/\.+$/,'');
  if(!h||h==='localhost'||h.endsWith('.localhost')||/^\d+\.\d+\.\d+\.\d+$/.test(h)||h.includes(':'))return null;
  const parts=h.split('.');
  if(parts.length<2)return null;
  if(parts.length>=3&&TWO_PART_SUFFIXES.has(parts.slice(-2).join('.')))return parts.slice(-3).join('.');
  return parts.slice(-2).join('.');
}
/** Return true when two non-local DNS hosts share the same registrable root domain. */
export function sameSiteHost(hostA:string,hostB:string):boolean{
  const rootA=registrableDomain(hostA),rootB=registrableDomain(hostB);
  return !!rootA&&rootA===rootB;
}
async function browserIdentity(endpoint:string){
  if(!isLocalEndpoint(endpoint))throw Error('Only an owned loopback browser is admissible');
  const r=await fetch(endpoint+'/json/version',{signal:AbortSignal.timeout(3000),redirect:'error'});
  const ws=r.ok?await resolveBrowserWsUrl(r):null;
  if(!ws||!/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(ws))throw Error('Browser identity unavailable');
  return ws;
}
async function targets(cdp:CdpSessionClient){
  const r=await cdp.send('Target.getTargets') as {targetInfos?:TargetInfo[]};
  if(!Array.isArray(r.targetInfos))throw Error('Browser target listing unavailable');
  return r.targetInfos;
}
function urlFor(raw:unknown,origin:string){
  if(typeof raw!=='string'||raw.length>2048)return null;
  try{const u=new URL(raw);return u.origin===origin&&!u.username&&!u.password&&['http:','https:'].includes(u.protocol)?u.href:null;}
  catch{return null;}
}
/** A managed owner-profile read: target identity is journaled before navigation. No model-provided CDP, JavaScript, clicks or file paths. */
export class GoalBrowserReader{
  constructor(private readonly journal:GoalBrowserJournal,private readonly now=Date.now){}
  tools(profile:Profile):GoalManagedAdapterTool[]{
    const version=digest(['goal-browser-reader-v1',profile.name,profile.origin,profile.subresourceOrigins]),binding={id:'browser:'+profile.name,version};
    const names=[{name:'browser_read_'+digest(profile.name).slice(0,8),capability:'browser.read',screenshot:false},{name:'browser_screenshot_'+digest(profile.name).slice(0,8),capability:'browser.screenshot',screenshot:true}];
    return names.map(s=>({name:s.name,description:(s.screenshot?'Capture an owned-page screenshot from ':'Read visible page text and links from ')+profile.origin,inputSchema:{type:'object',properties:{url:{type:'string',maxLength:2048}},required:['url'],additionalProperties:false},binding,
      acceptsTarget:r=>r.capability===s.capability&&!!urlFor(r.target,profile.origin),
      classify:args=>{
        const url=urlFor(args.url,profile.origin);
        if(!url||Object.keys(args).some(k=>k!=='url'))return null;
        const argumentDigest=digest([url,s.screenshot,profile.name]);
        return {logicalActionKey:s.capability+':'+argumentDigest,operation:{adapterId:binding.id,capability:s.capability,target:url,argumentDigest,risk:'low',effect:'read',verified:true,systemBoundary:'permitted',reviewPreview:(s.screenshot?'截图 ':'读取 ')+url}};
      },
      call:async(args,signal,confirm,context)=>{
        const url=urlFor(args.url,profile.origin);
        if(!url||!context||!confirm())throw Error('Scoped browser read denied');
        return this.read(profile,url,s.screenshot,context,signal,confirm);
      }}));
  }
  groupTools(profileKey:string,profiles:readonly Profile[]):GoalManagedAdapterTool[]{
    const key=profileKey.trim()||'default';
    const byOrigin=new Map<string,Profile>();
    for(const p of profiles){
      if(!byOrigin.has(p.origin))byOrigin.set(p.origin,p);
    }
    const sorted=[...byOrigin.values()].sort((a,b)=>a.origin.localeCompare(b.origin));
    if(!sorted.length)return [];
    const version=digest(['goal-browser-reader-group-v1',key,sorted.map(p=>[p.name,p.origin,p.subresourceOrigins])]);
    const binding={id:'browser-profile:'+key,version};
    const matchProfile=(raw:unknown)=>{
      for(const p of sorted){
        const url=urlFor(raw,p.origin);
        if(url)return {profile:p,url};
      }
      return null;
    };
    const originList=sorted.map(p=>p.origin).join(', ');
    const names=[
      {name:'browser_read_'+digest(key).slice(0,8),capability:'browser.read',screenshot:false},
      {name:'browser_screenshot_'+digest(key).slice(0,8),capability:'browser.screenshot',screenshot:true},
    ];
    return names.map(s=>({
      name:s.name,
      description:(s.screenshot?'Capture an owned-page screenshot from reviewed origins (':'Read visible page text and links from reviewed origins (')+originList+')',
      inputSchema:{type:'object',properties:{url:{type:'string',maxLength:2048}},required:['url'],additionalProperties:false},
      binding,
      acceptsTarget:r=>r.capability===s.capability&&sorted.some(p=>!!urlFor(r.target,p.origin)),
      classify:args=>{
        if(Object.keys(args).some(k=>k!=='url'))return null;
        const matched=matchProfile(args.url);
        if(!matched)return null;
        const argumentDigest=digest([matched.url,s.screenshot,key]);
        return {
          logicalActionKey:s.capability+':'+argumentDigest,
          operation:{
            adapterId:binding.id,
            capability:s.capability,
            target:matched.url,
            argumentDigest,
            risk:'low',
            effect:'read',
            verified:true,
            systemBoundary:'permitted',
            reviewPreview:(s.screenshot?'截图 ':'读取 ')+matched.url,
          },
        };
      },
      call:async(args,signal,confirm,context)=>{
        if(Object.keys(args).some(k=>k!=='url'))throw Error('Scoped browser read denied');
        const matched=matchProfile(args.url);
        if(!matched||!context||!confirm())throw Error('Scoped browser read denied');
        return this.read(matched.profile,matched.url,s.screenshot,context,signal,confirm);
      },
    }));
  }
  private async read(profile:Profile,url:string,screenshot:boolean,context:GoalBrowserContext,signal:AbortSignal,confirm:()=>boolean){
    const {endpoint,verifiedWs:daemon}=await profile.connect();
    if(daemon!==await browserIdentity(endpoint))throw Error('Browser identity changed since route review');
    signal.throwIfAborted();
    if(!confirm())throw Error('Browser scope ended');
    const r=this.journal.reserve(context,daemon,endpoint,this.now());
    if(!r)throw Error('Browser resource admission denied');
    let browser:CdpSessionClient|undefined;
    try{
      browser=await CdpSessionClient.connect(daemon);
      const created=await browser.send('Target.createTarget',{url:r.marker,background:true},5000) as {targetId:string};
      const id=created.targetId;
      if(!this.journal.bind(r.id,id))throw Error('Owned browser target not bound');
      const target=(await targets(browser)).find(t=>t.targetId===id);
      if(!target||target.url!==r.marker)throw Error('Owned browser target unavailable');
      const attached=await browser.send('Target.attachToTarget',{targetId:id,flatten:true}) as {sessionId:string};
      const cdp=browser.session(attached.sessionId);
      const permitted=(target:string)=>urlFor(target,profile.origin)!==null&&(target===url||context.canReadTarget?.(target)===true)&&confirm()&&!signal.aborted;
      let filterFailed=false;
      const profileHost=new URL(profile.origin).hostname;
      const resources=new Set([profile.origin,...profile.subresourceOrigins]);
      const inFlight=new Set<string>();
      let lastActivityAt=Date.now();
      const markDone=(event:Record<string,unknown>)=>{
        if(typeof event.requestId==='string'&&inFlight.delete(event.requestId)){
          lastActivityAt=Date.now();
        }
      };
      cdp.onEvent('Network.requestWillBeSent',event=>{
        const req=event.request as {url?:string}|undefined;
        const kind=typeof event.type==='string'?event.type:'';
        if(kind==='WebSocket'||kind==='EventSource')return;
        if(typeof event.requestId!=='string'||!req?.url)return;
        try{
          const u=new URL(req.url);
          if(resources.has(u.origin)||sameSiteHost(u.hostname,profileHost)){
            inFlight.add(event.requestId);
            lastActivityAt=Date.now();
          }
        }catch{}
      });
      cdp.onEvent('Network.loadingFinished',markDone);
      cdp.onEvent('Network.loadingFailed',markDone);
      cdp.onEvent('Fetch.requestPaused',event=>{
        const req=event.request as {url:string;method:string},requestId=event.requestId;
        let allowed=false;
        try{
          const u=new URL(req.url),method=['GET','HEAD','OPTIONS'].includes(req.method);
          const subOk=resources.has(u.origin)||sameSiteHost(u.hostname,profileHost)||(u.protocol==='https:'&&PASSIVE_ASSET_TYPES.has(String(event.resourceType??'')));
          allowed=method&&!signal.aborted&&confirm()&&(!u.username&&!u.password)&&(event.resourceType==='Document'?permitted(req.url):subOk);
        }catch{}
        void cdp.send(allowed?'Fetch.continueRequest':'Fetch.failRequest',allowed?{requestId}:{requestId,errorReason:'BlockedByClient'}).catch(()=>{filterFailed=true;});
      });
      await cdp.send('Network.enable');
      await cdp.send('Network.setBypassServiceWorker',{bypass:true});
      await cdp.send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
      signal.throwIfAborted();
      if(!confirm()||!this.journal.admitNavigation(r.id,context,this.now()))throw Error('Browser navigation fenced');
      const nav=await cdp.send('Page.navigate',{url},15000) as {errorText?:string};
      if(nav.errorText)throw Error('Scoped navigation blocked or unavailable');
      const navDeadline=Date.now()+8000;
      while(Date.now()<navDeadline&&!signal.aborted&&confirm()&&!filterFailed){
        try{
          const ready=await evalCdpValue<boolean>(cdp,`location.href!==${JSON.stringify(r.marker)}&&document.readyState==='complete'`,2000);
          if(ready)break;
        }catch{}
        await sleep(120);
      }
      const navDoneAt=Date.now();
      const hydrateDeadline=navDoneAt+8000;
      let prevSig='';
      let stableCount=0;
      while(Date.now()<hydrateDeadline&&!signal.aborted&&confirm()&&!filterFailed){
        try{
          const sample=await evalCdpValue<{len:number;links:number;title:string}>(cdp,'({len:(document.body?.innerText||"").trim().length,links:document.querySelectorAll("a[href]").length,title:document.title||""})',2000);
          const sig=`${sample?.len??0}:${sample?.links??0}:${sample?.title??''}`;
          if(sig===prevSig){
            stableCount++;
          }else{
            prevSig=sig;
            stableCount=0;
          }
          const idleMs=Date.now()-lastActivityAt;
          const elapsed=Date.now()-navDoneAt;
          const textLen=sample?.len??0;
          const networkSettled=inFlight.size===0&&idleMs>=350&&stableCount>=2&&(textLen>=40||elapsed>=2500);
          const contentReady=textLen>=300&&stableCount>=2&&elapsed>=1200;
          if(networkSettled||contentReady){
            break;
          }
        }catch{
          stableCount=0;
        }
        await sleep(150);
      }
      const meta=await readCdpMeta(cdp,id);
      if(filterFailed||!permitted(meta.url))throw Error('Browser redirected outside the goal scope');
      const extracted=await evalCdpValue<Record<string,unknown>>(cdp,buildExtractScript(undefined,true,16000,60));
      if(!permitted(String(extracted.url))||filterFailed)throw Error('Browser scope changed during observation');
      if(!screenshot)return {url:meta.url,title:meta.title,text:extracted.text,links:extracted.links};
      const raw=await cdp.send('Page.captureScreenshot',{format:'jpeg',quality:75,captureBeyondViewport:false},10000) as {data?:string};
      const after=await readCdpMeta(cdp,id);
      if(!raw.data||raw.data.length>2800000||!permitted(after.url)||after.url!==meta.url)throw Error('Screenshot unavailable or target changed');
      const artifact=this.journal.saveScreenshot(context,after.url,Buffer.from(raw.data,'base64'),this.now());
      if(!artifact)throw Error('Screenshot artifact admission denied');
      return {url:after.url,title:after.title,artifactId:artifact,mimeType:'image/jpeg'};
    }finally{
      try{if(!await this.stop(r.id))throw Error('Browser target stop unverified');}
      finally{browser?.close();}
    }
  }
  async stop(id:string){
    const r=this.journal.get(id);
    if(!r)return false;
    if(r.cleaned)return true;
    if(await browserIdentity(r.endpoint)!==r.daemon)return false;
    const cdp=await CdpSessionClient.connect(r.daemon);
    try{
      const present=await targets(cdp),target=r.targetId?present.find(t=>t.targetId===r.targetId):present.find(t=>t.type==='page'&&t.url===r.marker);
      if(target){
        if(target.type!=='page')return false;
        await cdp.send('Target.closeTarget',{targetId:target.targetId}).catch(()=>{});
        const deadline=Date.now()+3000;
        while((await targets(cdp)).some(t=>t.targetId===target.targetId)){if(Date.now()>=deadline)return false;await sleep(100);}
        if(await browserIdentity(r.endpoint)!==r.daemon)return false;
        return this.journal.markStopped(id,'verified_browser_tab_absent:'+target.targetId,true);
      }
      return this.journal.markStopped(id,r.targetId?'verified_browser_tab_absent:'+r.targetId:'browser_navigation_never_admitted',!!r.targetId);
    }finally{cdp.close();}
  }
}

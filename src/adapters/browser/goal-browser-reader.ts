import {createHash} from 'node:crypto';
import type {
  BrowserReadResult,BrowserReadStatus,BrowserReadyWhen,BrowserTabSwitchResult,
  GoalBrowserContext,GoalBrowserJournal,GoalReviewedBrowserProfile,
} from '../../contracts/goal-browser.js';
import type {GoalManagedAdapterTool} from '../../contracts/goal-execution-provider.js';
import {CdpSessionClient} from './cdp-session.js';
import {resolveBrowserWsUrl} from './cdp-profile.js';
import {evalCdpValue,readCdpMeta,sleep} from './cdp-browser-guards.js';
import {buildExtractScript} from './cdp-browser-scripts.js';

const digest=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
type Profile=GoalReviewedBrowserProfile;
type TargetInfo={targetId:string;type:string;url:string};
interface ParsedReadArgs{rawUrl:unknown;clickText?:string;readyWhen?:BrowserReadyWhen;timeoutMs:number;captureScreenshot:boolean}
interface PageProbe{
  url:string;title:string;len:number;mainLen:number;articles:number;links:number;matchingLinks:number;
  activeTab:string;bodyHash:string;loginSignal:string|null;emptySignal:string|null;
  readyMatched:boolean;partialReady:boolean;tabPresent:boolean;
}
interface WaitOutcome{probe:PageProbe|null;timedOut:boolean;settledForEmpty:boolean}

const DEFAULT_TIMEOUT_MS=10_000,DEFAULT_HYDRATION_MS=8_000;
const MIN_TIMEOUT_MS=1_000,MAX_TIMEOUT_MS=20_000;
const MAX_LINK_PATTERN_LEN=120,MAX_REQUIRED_TEXT_ITEMS=8,MAX_REQUIRED_TEXT_LEN=120;
const isLocalEndpoint=(v:string)=>/^http:\/\/127\.0\.0\.1:\d+$/.test(v);
const TWO_PART_SUFFIXES=new Set([
  'com.cn','net.cn','org.cn','gov.cn','edu.cn','co.uk','org.uk','ac.uk',
  'co.jp','ne.jp','or.jp','com.hk','com.tw','com.au','com.sg',
]);
const PASSIVE_ASSET_TYPES=new Set(['Stylesheet','Font','Image','Media']);
const FORBIDDEN_CLICK_RE=/删除|移除|清空|发布|提交|发送|确认|退出|注销|登录|支付|付款|购买|下单|保存|创建|新建|delete|remove|publish|submit|send|confirm|logout|sign\s*out|pay|purchase|save|create/i;
const ALLOWED_READ_KEYS=new Set(['url','clickText','readyWhen','timeoutMs','captureScreenshot']);
const ALLOWED_READY_KEYS=new Set(['minArticles','minLinks','requiredText','linkPattern']);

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

/** Reject regex patterns that exceed length, fail compilation, use backreferences, or nest quantifiers/alternations under repetition. */
function isSafeLinkPattern(pattern:string):boolean{
  if(!pattern||pattern.length>MAX_LINK_PATTERN_LEN)return false;
  try{new RegExp(pattern);}catch{return false;}
  const stack:Array<{hasQuant:boolean;hasAlt:boolean}>=[{hasQuant:false,hasAlt:false}];
  let inClass=false,lastWasQuant=false;
  let closedGroup:{hasQuant:boolean;hasAlt:boolean}|null=null;
  const reset=()=>{lastWasQuant=false;closedGroup=null;};
  const applyQuant=(repeating:boolean,idx:number)=>{
    if(lastWasQuant||(closedGroup&&repeating&&(closedGroup.hasQuant||closedGroup.hasAlt)))return -1;
    stack[stack.length-1].hasQuant=true;
    lastWasQuant=true;
    closedGroup=null;
    return pattern[idx+1]==='?'?idx+1:idx;
  };
  for(let i=0;i<pattern.length;i++){
    const ch=pattern[i];
    if(ch==='\\'){
      if(i+1>=pattern.length||(!inClass&&/[1-9]/.test(pattern[++i])))return false;
      reset();continue;
    }
    if(inClass){if(ch===']')inClass=false;continue;}
    if(ch==='['){
      inClass=true;
      reset();continue;
    }
    if(ch==='('){
      stack.push({hasQuant:false,hasAlt:false});
      if(pattern[i+1]==='?'){
        const p2=pattern[i+2];
        if(p2===':'||p2==='='||p2==='!')i+=2;
        else if(p2==='<'&&(pattern[i+3]==='='||pattern[i+3]==='!'))i+=3;
        else if(p2==='<'){
          const close=pattern.indexOf('>',i+3);
          if(close<0)return false;
          i=close;
        }
      }
      reset();continue;
    }
    if(ch===')'){
      if(stack.length<=1)return false;
      const popped=stack.pop()!;
      if(popped.hasQuant)stack[stack.length-1].hasQuant=true;
      closedGroup=popped;
      lastWasQuant=false;continue;
    }
    if(ch==='|'){
      stack[stack.length-1].hasAlt=true;
      reset();continue;
    }
    if(ch==='*'||ch==='+'||ch==='?'){
      const nextIdx=applyQuant(ch!=='?',i);
      if(nextIdx<0)return false;
      i=nextIdx;continue;
    }
    if(ch==='{'){
      const m=/^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if(m){
        const min=Number(m[1]),max=m[2]===undefined?min:(m[2]===''?Infinity:Number(m[2]));
        if(max<min)return false;
        const nextIdx=applyQuant(max>1||m[2]==='',i+m[0].length-1);
        if(nextIdx<0)return false;
        i=nextIdx;continue;
      }
    }
    reset();
  }
  return !inClass&&stack.length===1;
}

function parseReadyWhen(raw:unknown):BrowserReadyWhen|null|undefined{
  if(raw===undefined)return undefined;
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const obj=raw as Record<string,unknown>;
  for(const k of Object.keys(obj)){if(!ALLOWED_READY_KEYS.has(k))return null;}
  const out:BrowserReadyWhen={};
  const validInt=(v:unknown)=>typeof v==='number'&&Number.isInteger(v)&&v>=0&&v<=500;
  if(obj.minArticles!==undefined){if(!validInt(obj.minArticles))return null;out.minArticles=obj.minArticles as number;}
  if(obj.minLinks!==undefined){if(!validInt(obj.minLinks))return null;out.minLinks=obj.minLinks as number;}
  if(obj.requiredText!==undefined){
    if(!Array.isArray(obj.requiredText)||obj.requiredText.length>MAX_REQUIRED_TEXT_ITEMS)return null;
    const items:string[]=[];
    for(const item of obj.requiredText){
      if(typeof item!=='string')return null;
      const trimmed=item.trim();
      if(!trimmed||trimmed.length>MAX_REQUIRED_TEXT_LEN)return null;
      items.push(trimmed);
    }
    out.requiredText=items;
  }
  if(obj.linkPattern!==undefined){
    if(typeof obj.linkPattern!=='string'||!isSafeLinkPattern(obj.linkPattern))return null;
    out.linkPattern=obj.linkPattern;
  }
  return out;
}

function hasActiveReadyWhen(rw:BrowserReadyWhen|undefined):boolean{
  return !!rw&&((rw.minArticles??0)>0||(rw.minLinks??0)>0||Boolean(rw.requiredText?.length)||Boolean(rw.linkPattern));
}

function parseReadArgs(args:Readonly<Record<string,unknown>>,allowOptions:boolean):ParsedReadArgs|null{
  for(const k of Object.keys(args)){
    if(allowOptions?!ALLOWED_READ_KEYS.has(k):k!=='url')return null;
  }
  let clickText:string|undefined;
  if(args.clickText!==undefined){
    if(!allowOptions||typeof args.clickText!=='string')return null;
    clickText=args.clickText.trim();
    if(!clickText||clickText.length>40||FORBIDDEN_CLICK_RE.test(clickText))return null;
  }
  const readyWhen=allowOptions?parseReadyWhen(args.readyWhen):undefined;
  if(readyWhen===null)return null;
  let timeoutMs=DEFAULT_TIMEOUT_MS;
  if(args.timeoutMs!==undefined){
    if(!allowOptions||typeof args.timeoutMs!=='number'||!Number.isFinite(args.timeoutMs))return null;
    timeoutMs=Math.max(MIN_TIMEOUT_MS,Math.min(MAX_TIMEOUT_MS,Math.round(args.timeoutMs)));
  }
  let captureScreenshot=false;
  if(args.captureScreenshot!==undefined){
    if(!allowOptions||typeof args.captureScreenshot!=='boolean')return null;
    captureScreenshot=args.captureScreenshot;
  }
  return {rawUrl:args.url,clickText,readyWhen,timeoutMs,captureScreenshot};
}

function buildInputSchema(screenshot:boolean):Record<string,unknown>{
  if(screenshot)return {type:'object',properties:{url:{type:'string',maxLength:2048}},required:['url'],additionalProperties:false};
  return {
    type:'object',
    properties:{
      url:{type:'string',maxLength:2048},
      clickText:{type:'string',maxLength:40},
      readyWhen:{
        type:'object',
        properties:{
          minArticles:{type:'integer',minimum:0,maximum:500},
          minLinks:{type:'integer',minimum:0,maximum:500},
          requiredText:{type:'array',items:{type:'string',maxLength:MAX_REQUIRED_TEXT_LEN},maxItems:MAX_REQUIRED_TEXT_ITEMS},
          linkPattern:{type:'string',maxLength:MAX_LINK_PATTERN_LEN},
        },
        additionalProperties:false,
      },
      timeoutMs:{type:'integer',minimum:MIN_TIMEOUT_MS,maximum:MAX_TIMEOUT_MS},
      captureScreenshot:{type:'boolean'},
    },
    required:['url'],
    additionalProperties:false,
  };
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
  try{
    const u=new URL(raw);
    return u.origin===origin&&!u.username&&!u.password&&['http:','https:'].includes(u.protocol)?u.href:null;
  }catch{return null;}
}

function buildSafeTabClickScript(label:string):string{
  return `(() => {
    const forbidden=${FORBIDDEN_CLICK_RE.toString()},norm=(s)=>String(s||'').replace(/\\s+/g,'').trim(),want=norm(${JSON.stringify(label)});
    if(!want||forbidden.test(want))return {applied:false};
    const usable=[];
    for(const el of document.querySelectorAll('[role="tab"],button,a,[role="button"],li,span')){
      if(el.disabled||el.getAttribute('aria-disabled')==='true'||(el.getAttribute('type')||'').toLowerCase()==='submit')continue;
      const rect=el.getBoundingClientRect(),style=window.getComputedStyle(el);
      if(rect.width<=0||rect.height<=0||style.display==='none'||style.visibility==='hidden'||style.opacity==='0')continue;
      const rawTxt=String(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim(),txt=norm(rawTxt);
      if(!txt||txt.length>40||forbidden.test(txt))continue;
      const tag=el.tagName.toLowerCase(),role=(el.getAttribute('role')||'').toLowerCase();
      const sem=(role==='tab'||tag==='button'||tag==='a'||role==='button')?0:1;
      if(txt===want)usable.push({el,rank:0,sem,rawTxt});
      else if(txt.startsWith(want)&&/^[\\s(（\\d)）+]*$/.test(txt.slice(want.length)))usable.push({el,rank:1,sem,rawTxt});
      else if(txt.includes(want)&&txt.length<=want.length+8)usable.push({el,rank:2,sem,rawTxt});
    }
    usable.sort((a,b)=>a.rank-b.rank||a.sem-b.sem);
    if(!usable.length)return {applied:false};
    usable[0].el.click();
    return {applied:true,matchedText:usable[0].rawTxt.slice(0,40)};
  })()`;
}

function buildProbeScript(readyWhen:BrowserReadyWhen|undefined,clickText:string|undefined):string{
  return `(() => {
    const rw=${JSON.stringify(readyWhen??null)},want=String(${JSON.stringify(clickText??'')}).replace(/\\s+/g,'').trim();
    const forbidden=${FORBIDDEN_CLICK_RE.toString()},norm=(s)=>String(s||'').replace(/\\s+/g,'').trim();
    const isVis=(el)=>{const r=el.getBoundingClientRect(),s=window.getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.opacity!=='0';};
    const rawText=(document.body?.innerText||'').trim();
    const mainEl=document.querySelector('main,[role="main"],article');
    const mainLen=mainEl?(mainEl.innerText||'').trim().length:0;
    const articles=document.querySelectorAll('article').length;
    const anchors=Array.from(document.querySelectorAll('a[href]')),links=anchors.length;
    let matchingLinks=0;
    if(rw&&rw.linkPattern){
      const re=new RegExp(rw.linkPattern),seen=new Set();
      for(let i=0;i<anchors.length&&i<500;i++){
        const href=String(anchors[i].href||'').trim().slice(0,300),rawHref=String(anchors[i].getAttribute('href')||'').trim().slice(0,300),k=href||rawHref;
        if(!k||seen.has(k))continue;
        if((href&&re.test(href))||(rawHref&&re.test(rawHref))){seen.add(k);matchingLinks++;}
      }
    }
    let h=2166136261,sample=rawText.slice(0,4000);
    for(let i=0;i<sample.length;i++){h^=sample.charCodeAt(i);h=Math.imul(h,16777619);}
    const bodyHash=(h>>>0).toString(16);
    const activeEl=document.querySelector('[role="tab"][aria-selected="true"],.tab.active,.is-active[role="tab"],[aria-current="page"]');
    const activeTab=activeEl?String(activeEl.innerText||activeEl.textContent||'').replace(/\\s+/g,' ').trim().slice(0,40):'';
    const hasPassword=Array.from(document.querySelectorAll('input[type="password"]')).some(isVis);
    const pathname=(location.pathname||'').toLowerCase();
    const authPath=/^\\/(?:i\\/flow\\/login|login|signin|sign-in|account\\/login|auth\\/login|sso\\/login|user\\/login|passport\\/login)(?:\\/|$)/.test(pathname);
    const authPrompt=/\\b(sign\\s*in|log\\s*in|enter\\s+your\\s+password|forgot\\s+password|continue\\s+with|verification\\s+code|two[- ]factor)\\b|密码|手机号登录|验证码|账号登录|扫码登录|立即登录/i;
    const loginSignal=articles===0?(hasPassword?'password_input':(authPath&&authPrompt.test(rawText.slice(0,2000))?'auth_redirect_path:'+pathname:null)):null;
    const emptySelectors=['[data-testid="emptyState"]','.el-empty','.ant-empty','[class*="empty-state"]','[data-empty="true"]'];
    const emptyRe=/暂无数据|暂无草稿|暂无内容|暂无文章|暂无记录|暂无动态|暂无消息|没有相关结果|没有找到|无匹配结果|no results for|no results found|nothing to see here|no items found|no drafts|this list is empty/i;
    let emptySignal=null;
    if(articles===0){
      for(const sel of emptySelectors){if(Array.from(document.querySelectorAll(sel)).some(isVis)){emptySignal='selector:'+sel;break;}}
      if(!emptySignal){
        const scopeEl=document.querySelector('main,[role="main"]'),scopeText=scopeEl?String(scopeEl.innerText||scopeEl.textContent||'').trim():rawText;
        if(scopeText.length<=(scopeEl?400:800)){const m=scopeText.match(emptyRe);if(m)emptySignal='text:'+m[0];}
      }
    }
    let readyMatched=false,partialReady=false;
    if(rw){
      const checks=[];
      if(typeof rw.minArticles==='number'&&rw.minArticles>0)checks.push(articles>=rw.minArticles);
      if(typeof rw.minLinks==='number'&&rw.minLinks>0)checks.push(rw.linkPattern?matchingLinks>=rw.minLinks:links>=rw.minLinks);
      else if(rw.linkPattern)checks.push(matchingLinks>=1);
      if(Array.isArray(rw.requiredText)&&rw.requiredText.length>0){for(const needle of rw.requiredText)checks.push(rawText.includes(needle));}
      readyMatched=checks.length>0&&checks.every(Boolean);
      partialReady=checks.some(Boolean);
    }
    let tabPresent=false;
    if(want&&!forbidden.test(want)){
      for(const el of document.querySelectorAll('[role="tab"],button,a,[role="button"],li,span')){
        if(el.disabled||el.getAttribute('aria-disabled')==='true'||(el.getAttribute('type')||'').toLowerCase()==='submit'||!isVis(el))continue;
        const txt=norm(el.innerText||el.textContent||'');
        if(!txt||txt.length>40||forbidden.test(txt))continue;
        if(txt===want||(txt.startsWith(want)&&/^[\\s(（\\d)）+]*$/.test(txt.slice(want.length)))||(txt.includes(want)&&txt.length<=want.length+8)){tabPresent=true;break;}
      }
    }
    return {url:location.href,title:document.title||'',len:rawText.length,mainLen,articles,links,matchingLinks,activeTab,bodyHash,loginSignal,emptySignal,readyMatched,partialReady,tabPresent};
  })()`;
}

const isMeaningful=(p:PageProbe)=>p.articles>0||p.mainLen>=250||p.len>=800;

function classifyStatus(
  probe:PageProbe|null,hasReadyWhen:boolean,settledForEmpty:boolean,clickResult:BrowserTabSwitchResult|undefined,
):BrowserReadStatus{
  if(clickResult&&!clickResult.applied)return 'TAB_NOT_FOUND';
  if(!probe)return 'LOAD_TIMEOUT';
  if(probe.loginSignal)return 'LOGIN_REQUIRED';
  if(probe.emptySignal&&probe.articles===0&&settledForEmpty)return 'EMPTY_CONFIRMED';
  if(hasReadyWhen&&probe.readyMatched)return 'CONTENT_READY';
  if(!hasReadyWhen&&isMeaningful(probe))return 'CONTENT_READY';
  if(hasReadyWhen)return (probe.partialReady||probe.len>=20||probe.links>0||probe.articles>0)?'PARTIAL_CONTENT':'LOAD_TIMEOUT';
  return (probe.len>=20||probe.links>0)?'PARTIAL_CONTENT':'LOAD_TIMEOUT';
}

/** A managed owner-profile read: target identity is journaled before navigation. No model-provided CDP, JavaScript, arbitrary clicks or file paths. */
export class GoalBrowserReader{
  constructor(private readonly journal:GoalBrowserJournal,private readonly now=Date.now){}

  private buildScopedTools(
    scopeKey:string,versionTag:string,bindingId:string,profiles:readonly Profile[],descSuffix:string,
  ):GoalManagedAdapterTool[]{
    const version=digest([versionTag,scopeKey,profiles.map(p=>[p.name,p.origin,p.subresourceOrigins])]);
    const binding={id:bindingId,version};
    const matchProfile=(raw:unknown)=>{
      for(const p of profiles){const url=urlFor(raw,p.origin);if(url)return {profile:p,url};}
      return null;
    };
    const specs=[
      {name:'browser_read_'+digest(scopeKey).slice(0,8),capability:'browser.read',screenshot:false},
      {name:'browser_screenshot_'+digest(scopeKey).slice(0,8),capability:'browser.screenshot',screenshot:true},
    ];
    return specs.map(s=>({
      name:s.name,
      description:s.screenshot
        ?'Capture an owned-page screenshot from '+descSuffix
        :'Read visible page text and links from '+descSuffix+' (optional clickText, readyWhen, timeoutMs, captureScreenshot)',
      inputSchema:buildInputSchema(s.screenshot),
      binding,
      acceptsTarget:r=>r.capability===s.capability&&profiles.some(p=>!!urlFor(r.target,p.origin)),
      classify:args=>{
        const parsed=parseReadArgs(args,!s.screenshot);
        const matched=parsed?matchProfile(parsed.rawUrl):null;
        if(!parsed||!matched)return null;
        const argumentDigest=digest([matched.url,s.screenshot,scopeKey,parsed.clickText??null,parsed.readyWhen??null,parsed.timeoutMs,parsed.captureScreenshot]);
        const preview=(s.screenshot?'截图 ':'读取 ')+matched.url+(parsed.clickText?' [标签: '+parsed.clickText+']':'')+(parsed.captureScreenshot?' [+截图]':'');
        return {
          logicalActionKey:s.capability+':'+argumentDigest,
          operation:{adapterId:binding.id,capability:s.capability,target:matched.url,argumentDigest,risk:'low',effect:'read',verified:true,systemBoundary:'permitted',reviewPreview:preview},
        };
      },
      call:async(args,signal,confirm,context)=>{
        const parsed=parseReadArgs(args,!s.screenshot);
        const matched=parsed?matchProfile(parsed.rawUrl):null;
        if(!parsed||!matched||!context||!confirm())throw Error('Scoped browser read denied');
        return this.read(matched.profile,matched.url,s.screenshot,context,signal,confirm,parsed);
      },
    }));
  }

  tools(profile:Profile):GoalManagedAdapterTool[]{
    return this.buildScopedTools(profile.name,'goal-browser-reader-v3','browser:'+profile.name,[profile],profile.origin);
  }

  groupTools(profileKey:string,profiles:readonly Profile[]):GoalManagedAdapterTool[]{
    const key=profileKey.trim()||'default';
    const byOrigin=new Map<string,Profile>();
    for(const p of profiles){if(!byOrigin.has(p.origin))byOrigin.set(p.origin,p);}
    const sorted=[...byOrigin.values()].sort((a,b)=>a.origin.localeCompare(b.origin));
    if(!sorted.length)return [];
    return this.buildScopedTools(key,'goal-browser-reader-group-v3','browser-profile:'+key,sorted,'reviewed origins ('+sorted.map(p=>p.origin).join(', ')+')');
  }

  private async read(
    profile:Profile,url:string,screenshot:boolean,context:GoalBrowserContext,
    signal:AbortSignal,confirm:()=>boolean,parsed:ParsedReadArgs,
  ){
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
      const permitted=(t:string)=>urlFor(t,profile.origin)!==null&&(t===url||context.canReadTarget?.(t)===true)&&confirm()&&!signal.aborted;
      let filterFailed=false;
      const profileHost=new URL(profile.origin).hostname;
      const resources=new Set([profile.origin,...profile.subresourceOrigins]);
      const inFlight=new Set<string>();
      let lastActivityAt=Date.now();
      const markDone=(ev:Record<string,unknown>)=>{if(typeof ev.requestId==='string'&&inFlight.delete(ev.requestId))lastActivityAt=Date.now();};
      cdp.onEvent('Network.requestWillBeSent',event=>{
        const req=event.request as {url?:string}|undefined,kind=typeof event.type==='string'?event.type:'';
        if(kind==='WebSocket'||kind==='EventSource'||typeof event.requestId!=='string'||!req?.url)return;
        try{const u=new URL(req.url);if(resources.has(u.origin)||sameSiteHost(u.hostname,profileHost)){inFlight.add(event.requestId);lastActivityAt=Date.now();}}catch{}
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

      const hasReady=hasActiveReadyWhen(parsed.readyWhen);
      const waitBudgetMs=hasReady?parsed.timeoutMs:Math.min(parsed.timeoutMs,DEFAULT_HYDRATION_MS);
      const waitStartMs=Date.now(),overallDeadline=waitStartMs+waitBudgetMs;
      const navDeadline=Math.min(overallDeadline,waitStartMs+8000);
      while(Date.now()<navDeadline&&!signal.aborted&&confirm()&&!filterFailed){
        try{if(await evalCdpValue<boolean>(cdp,`location.href!==${JSON.stringify(r.marker)}&&document.readyState==='complete'`,2000))break;}catch{}
        await sleep(100);
      }

      const probeExpr=buildProbeScript(parsed.readyWhen,parsed.clickText);
      const waitLoop=async(deadline:number,mode:'pre_click'|'content',preClick?:{url:string;mainLen:number;bodyHash:string;activeTab:string}):Promise<WaitOutcome>=>{
        const loopStart=Date.now();
        let prevSig='',stableCount=0,settledForEmpty=false;
        let lastProbe:PageProbe|null=null;
        while(Date.now()<deadline&&!signal.aborted&&confirm()&&!filterFailed){
          try{
            const p=await evalCdpValue<PageProbe>(cdp,probeExpr,2000);
            lastProbe=p;
            const sig=`${p.url}:${p.len}:${p.mainLen}:${p.articles}:${p.links}:${p.matchingLinks}:${p.activeTab}:${p.bodyHash}:${p.title}:${p.loginSignal??''}:${p.emptySignal??''}`;
            stableCount=sig===prevSig?stableCount+1:0;
            prevSig=sig;
            const idleMs=Date.now()-lastActivityAt,elapsed=Date.now()-loopStart;
            const netIdle=inFlight.size===0&&idleMs>=350;
            settledForEmpty=netIdle&&stableCount>=2;
            if(mode==='pre_click'){
              if((p.tabPresent&&inFlight.size===0&&idleMs>=250&&stableCount>=1)||(p.loginSignal&&netIdle&&stableCount>=2)||(!p.tabPresent&&elapsed>=2500&&netIdle&&stableCount>=2)){
                return {probe:p,timedOut:false,settledForEmpty};
              }
            }else{
              const changed=!preClick||p.url!==preClick.url||p.mainLen!==preClick.mainLen||p.bodyHash!==preClick.bodyHash||p.activeTab!==preClick.activeTab;
              const canAccept=!preClick||changed||elapsed>=1500;
              if(p.loginSignal&&netIdle&&stableCount>=2)return {probe:p,timedOut:false,settledForEmpty};
              const emptyElapsed=hasReady?1200:600,emptyIdle=hasReady?500:450;
              if(p.emptySignal&&p.articles===0&&inFlight.size===0&&idleMs>=emptyIdle&&stableCount>=2&&elapsed>=emptyElapsed&&canAccept){
                return {probe:p,timedOut:false,settledForEmpty:true};
              }
              if(hasReady?(p.readyMatched&&stableCount>=2&&canAccept):(isMeaningful(p)&&stableCount>=2&&canAccept)){
                return {probe:p,timedOut:false,settledForEmpty};
              }
            }
          }catch{stableCount=0;settledForEmpty=false;}
          await sleep(150);
        }
        if(!lastProbe&&!signal.aborted&&confirm()&&!filterFailed)lastProbe=await evalCdpValue<PageProbe>(cdp,probeExpr,2000).catch(()=>null);
        return {probe:lastProbe,timedOut:true,settledForEmpty:settledForEmpty&&inFlight.size===0&&(Date.now()-lastActivityAt)>=350};
      };

      let outcome:WaitOutcome;
      let clickResult:BrowserTabSwitchResult|undefined;
      if(parsed.clickText){
        const preOutcome=await waitLoop(overallDeadline,'pre_click');
        const pre=preOutcome.probe;
        const preSig=pre?{url:pre.url,mainLen:pre.mainLen,bodyHash:pre.bodyHash,activeTab:pre.activeTab}:undefined;
        const clickRes:{applied:boolean;matchedText?:string}=(!signal.aborted&&confirm()&&!filterFailed)
          ?await evalCdpValue<{applied:boolean;matchedText?:string}>(cdp,buildSafeTabClickScript(parsed.clickText),3000).catch(()=>({applied:false}))
          :{applied:false};
        if(!clickRes.applied){
          clickResult={requested:parsed.clickText,applied:false,urlChanged:false,domChanged:false};
          outcome=preOutcome;
        }else{
          lastActivityAt=Date.now();
          outcome=await waitLoop(Math.max(Date.now()+500,overallDeadline),'content',preSig);
          const post=outcome.probe;
          clickResult={
            requested:parsed.clickText,applied:true,
            ...(clickRes.matchedText?{matchedText:clickRes.matchedText}:{}),
            urlChanged:Boolean(preSig&&post&&post.url!==preSig.url),
            domChanged:Boolean(preSig&&post&&(post.mainLen!==preSig.mainLen||post.bodyHash!==preSig.bodyHash||post.activeTab!==preSig.activeTab)),
          };
        }
      }else{
        outcome=await waitLoop(overallDeadline,'content');
      }

      const meta=await readCdpMeta(cdp,id);
      if(filterFailed||!permitted(meta.url))throw Error('Browser redirected outside the goal scope');
      const extracted=await evalCdpValue<Record<string,unknown>>(cdp,buildExtractScript(undefined,true,16000,60));
      if(!permitted(String(extracted.url))||filterFailed)throw Error('Browser scope changed during observation');
      const waitedMs=Date.now()-waitStartMs,observedAt=this.now();
      const status=classifyStatus(outcome.probe,hasReady,outcome.settledForEmpty,clickResult);
      const emptySignal=status==='EMPTY_CONFIRMED'?(outcome.probe?.emptySignal??null):null;

      const captureJpeg=async(checkIndependentAuth:boolean)=>{
        if(checkIndependentAuth&&(context.canCaptureScreenshot?.(meta.url)!==true||!confirm()||signal.aborted))return {denied:true as const};
        const raw=await cdp.send('Page.captureScreenshot',{format:'jpeg',quality:75,captureBeyondViewport:false},10000) as {data?:string};
        const after=await readCdpMeta(cdp,id);
        if(checkIndependentAuth&&(context.canCaptureScreenshot?.(after.url)!==true||!confirm()||signal.aborted))return {denied:true as const};
        if(!raw.data||raw.data.length>2800000||filterFailed||!permitted(after.url)||after.url!==meta.url)throw Error('Screenshot unavailable or target changed');
        const shotAt=this.now();
        const artifactId=this.journal.saveScreenshot(context,after.url,Buffer.from(raw.data,'base64'),shotAt);
        if(!artifactId)throw Error('Screenshot artifact admission denied');
        return {denied:false as const,artifactId,after,shotAt};
      };

      if(screenshot){
        const cap=await captureJpeg(false);
        if(cap.denied)throw Error('Screenshot unavailable or denied');
        return {status,url:cap.after.url,title:cap.after.title,artifactId:cap.artifactId,mimeType:'image/jpeg',observedAt,waitedMs,timedOut:outcome.timedOut};
      }
      const result:BrowserReadResult={
        status,url:meta.url,title:meta.title,
        text:typeof extracted.text==='string'?extracted.text:'',
        links:Array.isArray(extracted.links)?extracted.links:[],
        observedAt,waitedMs,timedOut:outcome.timedOut,
        ...(clickResult?{clickResult}:{}),emptySignal,
      };
      if(!parsed.captureScreenshot)return result;
      const cap=await captureJpeg(true);
      if(cap.denied)return {...result,screenshot:null,screenshotDenied:true};
      if(context.onScreenshotCaptured){
        const receipt=context.onScreenshotCaptured({target:cap.after.url,artifactId:cap.artifactId,mimeType:'image/jpeg',at:cap.shotAt});
        if(!receipt)return {...result,screenshot:null,screenshotDenied:true};
      }
      return {...result,screenshot:{artifactId:cap.artifactId,mimeType:'image/jpeg',target:cap.after.url}};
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
      const present=await targets(cdp);
      const target=r.targetId?present.find(t=>t.targetId===r.targetId):present.find(t=>t.type==='page'&&t.url===r.marker);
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

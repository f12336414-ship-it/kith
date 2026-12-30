import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ProxyAgent,fetch as undiciFetch} from 'undici';
import {proxyDriverOptions} from '../../contracts/configured-proxy.js';
import type {GoalBrowserContext,GoalBrowserJournal,GoalCsdnWriteProfile} from '../../contracts/goal-browser.js';
import {CdpSessionClient} from './cdp-session.js';
import {resolveBrowserWsUrl} from './cdp-profile.js';
import {evalCdpValue,readCdpMeta,sleep,waitForCdpReady} from './cdp-browser-guards.js';

export interface CsdnArticleInput{
  articleKey:string;title:string;markdownContent?:string;summary?:string;
  tags:string[];column?:string;articleId?:string;
}
export interface CsdnReplyInput{articleId:string;commentId:string;content:string}
export interface CsdnEndpoints{editorOrigin?:string;blogOrigin?:string;apiPathHint?:string}
export interface CsdnBodyProof{length:number;segments:readonly string[];sha256:string}

/** Deterministic failure strictly before clicking the final CSDN save/publish/reply submit button. */
export class CsdnPreSubmitError extends Error{
  constructor(message:string){
    super(message);
    this.name='CsdnPreSubmitError';
  }
}

export interface CsdnWriteTransport{
  saveDraft(input:CsdnArticleInput,signal:AbortSignal,confirm:()=>boolean,ctx:GoalBrowserContext):Promise<{articleId:string;url:string}>;
  publishArticle(input:CsdnArticleInput,signal:AbortSignal,confirm:()=>boolean,ctx:GoalBrowserContext):Promise<{articleId:string;url:string}>;
  replyComment(input:CsdnReplyInput,signal:AbortSignal,confirm:()=>boolean,ctx:GoalBrowserContext):Promise<{articleId:string;commentId:string}>;
  verifyArticle(account:string,articleId:string,expectedTitle:string,expectPublished:boolean,signal:AbortSignal,expectedBody?:string|CsdnBodyProof):Promise<{confirmed:boolean;url?:string}>;
  findPublishedArticle?(account:string,expectedTitle:string,signal:AbortSignal,expectedBody?:string|CsdnBodyProof):Promise<{confirmed:boolean;articleId?:string;url?:string}>;
  verifyCommentReply(account:string,articleId:string,parentCommentId:string,expectedSnippet:string,signal:AbortSignal):Promise<{confirmed:boolean;replyId?:string}>;
}

const SET_VAL_HELPER=`const setNativeVal=(el,val)=>{const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const d=Object.getOwnPropertyDescriptor(proto,'value');if(d?.set)d.set.call(el,val);else el.value=val;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));};`;
const ID_ONLY_RE=/^\d{4,20}$/;
const MIN_VERIFIED_BODY_CHARS=10;
const CSDN_UA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
type TargetInfo={targetId:string;type:string;url:string};
type CdpTab=Pick<CdpSessionClient,'send'|'onEvent'>;

async function browserIdentity(endpoint:string):Promise<string>{
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint))throw Error('Only an owned loopback browser is admissible');
  const res=await fetch(endpoint+'/json/version',{signal:AbortSignal.timeout(3000),redirect:'error'});
  const ws=res.ok?await resolveBrowserWsUrl(res):null;
  if(!ws||!/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(ws))throw Error('Browser identity unavailable');
  return ws;
}

async function listTargets(cdp:CdpSessionClient):Promise<TargetInfo[]>{
  const r=await cdp.send('Target.getTargets') as {targetInfos?:TargetInfo[]};
  if(!Array.isArray(r.targetInfos))throw Error('Browser target listing unavailable');
  return r.targetInfos;
}

function isLoopbackUrl(url:string):boolean{
  try{
    const h=new URL(url).hostname;
    return h==='127.0.0.1'||h==='localhost'||h==='[::1]';
  }catch{return false;}
}

async function fetchText(url:string,origin:string,referer:string,signal:AbortSignal,proxyUrl?:string):Promise<{ok:boolean;status:number;text:string}>{
  const useProxy=Boolean(proxyUrl?.trim())&&!isLoopbackUrl(url);
  const dispatcher=useProxy?new ProxyAgent(proxyDriverOptions(proxyUrl!)):undefined;
  try{
    const init={signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),headers:{'User-Agent':CSDN_UA,Accept:'application/json, text/html;q=0.9,*/*;q=0.8',Origin:origin,Referer:referer},...(dispatcher?{dispatcher}:{})};
    const res=await undiciFetch(url,init);
    return {ok:res.ok,status:res.status,text:await res.text()};
  }finally{await dispatcher?.destroy().catch(()=>undefined);}
}

function extractArticleIdFromUrl(url:string):string|null{
  try{
    const u=new URL(url),q=u.searchParams.get('articleId');
    if(q&&ID_ONLY_RE.test(q))return q;
    const m=/\/(?:article\/details|success)\/(\d{4,20})/.exec(u.pathname);
    return m?m[1]:null;
  }catch{return null;}
}

function parseSaveResponseBody(raw:string,base64Encoded?:boolean):{articleId:string|null;error?:string}{
  try{
    const text=base64Encoded?Buffer.from(raw,'base64').toString('utf8'):raw;
    const body=JSON.parse(text) as {code?:unknown;success?:unknown;message?:unknown;msg?:unknown;id?:unknown;articleId?:unknown;url?:unknown;data?:{id?:unknown;articleId?:unknown;url?:unknown}};
    if(body?.success===false)return {articleId:null,error:String(body.message??body.msg??'api_success_false')};
    if(typeof body?.code==='number'&&body.code!==200&&body.code!==0)return {articleId:null,error:`api_code_${body.code}`};
    const candidate=body?.data?.id??body?.data?.articleId??body?.id??body?.articleId;
    const str=candidate===undefined||candidate===null?'':String(candidate);
    if(ID_ONLY_RE.test(str))return {articleId:str};
    const urlCand=typeof body?.data?.url==='string'?body.data.url:typeof body?.url==='string'?body.url:'';
    return {articleId:urlCand?extractArticleIdFromUrl(urlCand):null};
  }catch{return {articleId:null};}
}

function decodeHtmlEntities(raw:string):string{
  return raw
    .replace(/&nbsp;/gi,' ')
    .replace(/&amp;/gi,'&')
    .replace(/&lt;/gi,'<')
    .replace(/&gt;/gi,'>')
    .replace(/&quot;/gi,'"')
    .replace(/&#39;|&#x27;/gi,"'");
}

function stripHtmlTags(raw:string):string{
  return decodeHtmlEntities(
    raw
      .replace(/<!--[\s\S]*?-->/g,' ')
      .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi,' ')
      .replace(/<[^>]+>/g,' '),
  );
}

function normalizeForBodyMatch(raw:string):string{
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g,'')
    .replace(/```[a-zA-Z0-9_-]*/g,'')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g,'$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g,'$1')
    .replace(/[#*_`>~|[\]]/g,'')
    .replace(/\s+/g,'')
    .toLowerCase();
}

function normalizeBodySource(rawBody:string):string{
  const lines=rawBody.replace(/\r\n?/g,'\n').split('\n');
  const nonHeading=lines.filter(l=>l.trim()&&!/^\s{0,3}#+\s+/.test(l));
  const source=(nonHeading.length>0?nonHeading:lines).join('\n');
  return normalizeForBodyMatch(stripHtmlTags(source));
}

/** Extract a normalized non-heading snippet from Markdown/HTML body for read-back verification. */
export function extractCsdnBodySnippet(rawBody:string):string{
  return normalizeBodySource(rawBody).slice(0,32);
}

/** Build ordered multi-anchor body proof covering head, midpoint, interior (~250 chars), tail, length and SHA-256. */
export function buildCsdnBodyProof(rawBody:string):CsdnBodyProof{
  const normalized=normalizeBodySource(rawBody);
  const length=normalized.length;
  const sha256=createHash('sha256').update(normalized).digest('hex');
  const positions=new Set<number>();
  if(length>0)positions.add(0);
  if(length>32){
    const maxStart=length-32;
    positions.add(maxStart);
    if(length>96){
      const mid=Math.floor(maxStart/2);
      positions.add(mid);
      const rawCount=Math.ceil(maxStart/250)+1;
      const total=Math.min(11,Math.max(3,rawCount%2===0?rawCount+1:rawCount));
      const intervals=total-1;
      for(let i=1;i<intervals;i++){
        positions.add(Math.round((maxStart*i)/intervals));
      }
    }
  }
  const ordered=[...positions].sort((a,b)=>a-b);
  const segments:string[]=[];
  for(const pos of ordered){
    const seg=normalized.slice(pos,pos+32);
    if(seg&&!segments.includes(seg))segments.push(seg);
  }
  return {length,segments,sha256};
}

async function closeTabConfirmed(browser:CdpSessionClient,targetId:string):Promise<void>{
  await browser.send('Target.closeTarget',{targetId}).catch(()=>undefined);
  const deadline=Date.now()+1500;
  while(Date.now()<deadline){
    try{
      const still=(await listTargets(browser)).some(t=>t.targetId===targetId);
      if(!still)return;
    }catch{return;}
    await sleep(100);
  }
}

function extractBalancedInnerHtml(html:string,tag:string,openEndIndex:number):string{
  const re=new RegExp(`<(\\/?)${tag}\\b[^>]*>`,'gi');
  re.lastIndex=openEndIndex;
  let depth=1;
  let m:RegExpExecArray|null;
  while((m=re.exec(html))){
    if(m[0].endsWith('/>'))continue;
    if(m[1]==='/'){
      depth--;
      if(depth===0)return html.slice(openEndIndex,m.index);
    }else{
      depth++;
    }
  }
  return html.slice(openEndIndex);
}

function extractPublishedBodyText(html:string):string{
  const containerPatterns:Array<[RegExp,string]>=[
    [/<div\b[^>]*\bid=["']content_views["'][^>]*>/i,'div'],
    [/<div\b[^>]*\bid=["']article_content["'][^>]*>/i,'div'],
    [/<div\b[^>]*\bclass=["'][^"']*\b(?:markdown_views|htmledit_views)\b[^"']*["'][^>]*>/i,'div'],
    [/<article\b[^>]*>/i,'article'],
    [/<main\b[^>]*>/i,'main'],
  ];
  for(const [re,tag] of containerPatterns){
    const m=re.exec(html);
    if(m){
      const inner=extractBalancedInnerHtml(html,tag,m.index+m[0].length);
      return stripHtmlTags(inner);
    }
  }
  const bodyMatch=/<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const base=(bodyMatch?bodyMatch[1]:html)
    .replace(/<(script|style|noscript|header|nav|footer|form|button|textarea|input|select|h1)\b[^>]*>[\s\S]*?<\/\1>/gi,' ')
    .replace(/<(input|br|hr)\b[^>]*\/?>/gi,' ');
  return stripHtmlTags(base);
}

function verifyBodyMatches(actualBodyText:string,expectedBody?:string|CsdnBodyProof):boolean{
  const normalizedActual=normalizeForBodyMatch(stripHtmlTags(actualBodyText));
  if(normalizedActual.length<MIN_VERIFIED_BODY_CHARS)return false;
  if(!expectedBody)return true;
  if(typeof expectedBody==='string'&&!expectedBody.trim())return true;
  const proof=typeof expectedBody==='string'?buildCsdnBodyProof(expectedBody):expectedBody;
  if(proof.length>0&&normalizedActual.length<Math.max(MIN_VERIFIED_BODY_CHARS,Math.floor(proof.length*0.85)))return false;
  let cursor=0;
  for(const seg of proof.segments){
    if(!seg)continue;
    const idx=normalizedActual.indexOf(seg,cursor);
    if(idx<0)return false;
    cursor=idx;
  }
  return true;
}

export function createCsdnCdpTransport(profile:GoalCsdnWriteProfile,journal:GoalBrowserJournal,now=Date.now,endpoints?:CsdnEndpoints):CsdnWriteTransport{
  const editorOrigin=(endpoints?.editorOrigin??'https://editor.csdn.net').replace(/\/+$/,'');
  const blogOrigin=(endpoints?.blogOrigin??'https://blog.csdn.net').replace(/\/+$/,'');
  const apiPathHint=endpoints?.apiPathHint??'bizapi.csdn.net';

  async function withTab<T>(url:string,ctx:GoalBrowserContext,signal:AbortSignal,confirm:()=>boolean,fn:(cdp:CdpTab,targetId:string)=>Promise<T>):Promise<T>{
    const {endpoint,verifiedWs}=await profile.connect();
    if(verifiedWs!==await browserIdentity(endpoint))throw new CsdnPreSubmitError('Browser identity changed since route review');
    signal.throwIfAborted();
    if(!confirm())throw Error('CSDN write scope ended');
    const res=journal.reserve(ctx,verifiedWs,endpoint,now());
    if(!res)throw new CsdnPreSubmitError('Browser resource admission denied');
    let browser:CdpSessionClient|undefined;
    try{
      browser=await CdpSessionClient.connect(verifiedWs);
      const created=await browser.send('Target.createTarget',{url:res.marker,background:true},5000) as {targetId:string};
      const id=created.targetId;
      if(!journal.bind(res.id,id))throw Error('Owned browser target not bound');
      const attached=await browser.send('Target.attachToTarget',{targetId:id,flatten:true}) as {sessionId:string};
      const cdp=browser.session(attached.sessionId);
      await cdp.send('Page.enable');
      await cdp.send('Network.enable');
      await cdp.send('DOM.enable');
      if(!confirm()||!journal.admitNavigation(res.id,ctx,now()))throw Error('Browser navigation fenced');
      const nav=await cdp.send('Page.navigate',{url},15000) as {errorText?:string};
      if(nav.errorText)throw new CsdnPreSubmitError('CSDN navigation failed');
      await waitForCdpReady(cdp,1200);
      const meta=await readCdpMeta(cdp,id);
      if(meta.url.includes('passport.csdn.net'))throw new CsdnPreSubmitError('CSDN login expired; please sign in again');
      return await fn(cdp,id);
    }finally{
      try{
        const target=browser?(await listTargets(browser)).find(t=>t.targetId===journal.get(res.id)?.targetId||t.url===res.marker):undefined;
        if(target&&browser){
          await closeTabConfirmed(browser,target.targetId);
          journal.markStopped(res.id,'verified_browser_tab_absent:'+target.targetId,true);
        }else journal.markStopped(res.id,'browser_tab_not_present',true);
      }catch{}
      browser?.close();
    }
  }

  async function importMarkdown(cdp:CdpTab,markdownContent:string,title:string):Promise<void>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-csdn-'));
    const safeName=title.replace(/[\/\\:*?"<>|\x00-\x1f]/g,' ').replace(/\s+/g,' ').trim().slice(0,80)||'article';
    const filePath=path.join(dir,safeName+'.md');
    fs.writeFileSync(filePath,markdownContent,{mode:0o600,flag:'wx'});
    try{
      const doc=await cdp.send('DOM.getDocument',{depth:1}) as {root:{nodeId:number}};
      const node=await cdp.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'#import-markdown-file-input'}) as {nodeId:number};
      if(!node.nodeId)throw new CsdnPreSubmitError('CSDN markdown import input not found');
      await cdp.send('DOM.setFileInputFiles',{nodeId:node.nodeId,files:[filePath]});
      // CSDN asynchronously imports .md and overwrites the title with the filename. Wait for it to settle.
      const prefix=safeName.slice(0,12);
      for(let i=0;i<10;i++){
        await sleep(300);
        const ready=await evalCdpValue<boolean>(cdp,`(()=>{const el=document.querySelector('input.article-bar__title--input, input.article-bar__title');return !!el&&(el.value||'').includes(${JSON.stringify(prefix)});})()`);
        if(ready)break;
      }
      await sleep(600);
    }finally{fs.rmSync(dir,{recursive:true,force:true});}
  }

  async function fillPublishModal(cdp:CdpTab,input:CsdnArticleInput):Promise<void>{
    const column=input.column??profile.defaultColumn??'';
    await evalCdpValue(cdp,`(()=>{const b=[...document.querySelectorAll('button.tag__btn-tag, button')].find(x=>(x.textContent||'').includes('添加文章标签'));if(b)b.click();return !!b;})()`);
    const tagSel='input[placeholder*="Enter键入"], input[placeholder*="标签"], input[placeholder*="Enter"], .mark_selection input, .tag__input input';
    let hasTagInput=false;
    for(let i=0;i<10;i++){
      if(await evalCdpValue<boolean>(cdp,`!!document.querySelector(${JSON.stringify(tagSel)})`)){hasTagInput=true;break;}
      await sleep(250);
    }
    if(input.tags.length>0&&!hasTagInput)throw new CsdnPreSubmitError('CSDN publish modal incomplete: tag_input_missing');
    for(const tag of input.tags){
      await evalCdpValue(cdp,`(()=>{${SET_VAL_HELPER}const el=document.querySelector(${JSON.stringify(tagSel)});if(!el)return false;el.focus();setNativeVal(el,${JSON.stringify(tag)});return true;})()`);
      await sleep(300);
      await evalCdpValue(cdp,`(()=>{const target=${JSON.stringify(tag)};const item=[...document.querySelectorAll('.el-autocomplete-suggestion li, .el-select-dropdown__item, .mark_selection_box_body span, .tag__item-box span')].find(x=>x.offsetParent!==null&&(x.textContent||'').trim()===target);if(item){item.click();return true;}const el=document.querySelector(${JSON.stringify(tagSel)});if(!el)return false;el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));el.dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));return true;})()`);
      await sleep(200);
    }
    const restScript=`(()=>{
      ${SET_VAL_HELPER}
      const ta=document.querySelector('textarea.el-textarea__inner, textarea[placeholder*="摘要"]');
      if(ta)setNativeVal(ta,${JSON.stringify(input.summary??'')});
      const col=${JSON.stringify(column)};
      if(col){
        const labels=[...document.querySelectorAll('label.tag__option-label, label, span')].filter(e=>(e.textContent||'').trim()===col);
        for(const l of labels){
          const cb=l.closest('label')?.querySelector('input[type=checkbox]');
          if(cb&&!cb.checked)cb.click();
        }
      }
      return {ok:true};
    })()`;
    const filled=await evalCdpValue<{ok:boolean}>(cdp,restScript);
    if(!filled?.ok)throw new CsdnPreSubmitError('CSDN publish modal incomplete: summary_or_column');
  }

  async function runEditor(input:CsdnArticleInput,publish:boolean,signal:AbortSignal,confirm:()=>boolean,ctx:GoalBrowserContext){
    const targetUrl=input.articleId?`${editorOrigin}/md/?articleId=${encodeURIComponent(input.articleId)}`:`${editorOrigin}/md/`;
    return withTab(targetUrl,ctx,signal,confirm,async(cdp,targetId)=>{
      const reqMethods=new Map<string,string>();
      const reqUrls=new Map<string,string>();
      const preSubmitReqs=new Set<string>();
      const writeReqs=new Map<string,{url:string;status:number;ok:boolean;error?:string;articleId:string|null}>();
      const pendingBodyReqIds=new Set<string>(),bodyReads:Promise<void>[]=[];
      let submitStarted=false;
      const isExplicitSaveUrl=(url:string)=>/saveArticle|save_draft|publish/i.test(url);
      const isWriteCandidateUrl=(url:string)=>isExplicitSaveUrl(url)||url.includes(apiPathHint);
      const isReadMethod=(method?:string)=>method==='OPTIONS'||method==='GET'||method==='HEAD';
      cdp.onEvent('Network.requestWillBeSent',ev=>{
        const reqId=typeof ev.requestId==='string'?ev.requestId:'';
        const req=ev.request as {url?:string;method?:string}|undefined;
        if(!reqId||!req)return;
        if(typeof req.method==='string')reqMethods.set(reqId,req.method.toUpperCase());
        if(typeof req.url==='string')reqUrls.set(reqId,req.url);
        if(!submitStarted)preSubmitReqs.add(reqId);
      });
      cdp.onEvent('Network.responseReceived',ev=>{
        const resp=ev.response as {url?:string;status?:number}|undefined,reqId=typeof ev.requestId==='string'?ev.requestId:'';
        if(!submitStarted||!resp?.url)return;
        if(reqId&&preSubmitReqs.has(reqId))return;
        if(!isWriteCandidateUrl(resp.url))return;
        const method=reqId?reqMethods.get(reqId):undefined;
        if(isReadMethod(method))return;
        const status=typeof resp.status==='number'?resp.status:0;
        const key=reqId||`url:${writeReqs.size}:${resp.url}`;
        if(status<200||status>=300){
          writeReqs.set(key,{url:resp.url,status,ok:false,error:`HTTP ${status}`,articleId:null});
          return;
        }
        writeReqs.set(key,{url:resp.url,status,ok:true,articleId:extractArticleIdFromUrl(resp.url)});
        if(reqId)pendingBodyReqIds.add(reqId);
      });
      cdp.onEvent('Network.loadingFinished',ev=>{
        const reqId=typeof ev.requestId==='string'?ev.requestId:'';
        if(!reqId||!pendingBodyReqIds.has(reqId))return;
        pendingBodyReqIds.delete(reqId);
        const entry=writeReqs.get(reqId);
        if(!entry)return;
        const work=cdp.send('Network.getResponseBody',{requestId:reqId},5000).then(raw=>{
          const r=raw as {body?:string;base64Encoded?:boolean};
          if(typeof r.body!=='string')return;
          const parsed=parseSaveResponseBody(r.body,r.base64Encoded);
          if(parsed.error){
            entry.ok=false;
            entry.error=parsed.error;
            entry.articleId=null;
          }else if(parsed.articleId){
            entry.articleId=parsed.articleId;
          }
        }).catch(()=>undefined);
        bodyReads.push(work);
      });
      cdp.onEvent('Network.loadingFailed',ev=>{
        const reqId=typeof ev.requestId==='string'?ev.requestId:'';
        if(!submitStarted||!reqId||preSubmitReqs.has(reqId))return;
        pendingBodyReqIds.delete(reqId);
        const errText=typeof ev.errorText==='string'&&ev.errorText?ev.errorText:'network_failed';
        const entry=writeReqs.get(reqId);
        if(entry){
          entry.ok=false;
          entry.error=errText;
          entry.articleId=null;
          return;
        }
        const url=reqUrls.get(reqId),method=reqMethods.get(reqId);
        if(url&&isWriteCandidateUrl(url)&&!isReadMethod(method)){
          writeReqs.set(reqId,{url,status:0,ok:false,error:errText,articleId:null});
        }
      });
      if(input.markdownContent){
        await importMarkdown(cdp,input.markdownContent,input.title);
      }else if(publish&&input.articleId){
        let draftReady=false;
        for(let i=0;i<20;i++){
          draftReady=await evalCdpValue<boolean>(cdp,`(()=>{const t=document.querySelector('input.article-bar__title--input, input.article-bar__title, input[placeholder*="标题"]');const ed=document.querySelector('.editor__inner, .cledit-section, pre.editor__inner, textarea');const bodyLen=ed?String(ed.innerText||ed.textContent||ed.value||'').trim().length:0;return !!t&&String(t.value||'').trim().length>=2&&bodyLen>=50;})()`).catch(()=>false);
          if(draftReady)break;
          await sleep(300);
        }
        if(!draftReady)throw new CsdnPreSubmitError('CSDN saved draft content did not load in editor');
      }else{
        throw new CsdnPreSubmitError('CSDN markdownContent is required');
      }
      if(!confirm()||signal.aborted)throw new CsdnPreSubmitError('CSDN write cancelled before submit');
      const setTitle=`(()=>{${SET_VAL_HELPER}const el=document.querySelector('input.article-bar__title--input, input.article-bar__title, input[placeholder*="标题"]');if(!el)return false;setNativeVal(el,${JSON.stringify(input.title)});return true;})()`;
      if(!await evalCdpValue<boolean>(cdp,setTitle))throw new CsdnPreSubmitError('CSDN title input not found');
      await sleep(300);
      const btnCls=publish?'button.btn-publish':'button.btn-save';
      const btnLabel=publish?'发布文章':'保存草稿';
      if(!publish)submitStarted=true;
      const clicked=await evalCdpValue<boolean>(cdp,`(()=>{const b=document.querySelector(${JSON.stringify(btnCls)})||[...document.querySelectorAll('button')].find(x=>(x.textContent||'').includes(${JSON.stringify(btnLabel)}));if(!b)return false;b.click();return true;})()`);
      if(!clicked)throw new CsdnPreSubmitError('CSDN '+btnLabel+' button not found');
      await sleep(800);
      if(publish){
        await fillPublishModal(cdp,input);
        if(!confirm()||signal.aborted)throw new CsdnPreSubmitError('CSDN publish cancelled before final click');
        submitStarted=true;
        const submitted=await evalCdpValue<boolean>(cdp,`(()=>{const primary=document.querySelector('.publish-article-modal__footer button.btn-b-red');if(primary&&(primary.textContent||'').trim()==='发布文章'){primary.click();return true;}const scoped=document.querySelector('.modal__button-bar button[data-csdn-modal-submit], .modal__button-bar button, .el-dialog__footer button');const candidates=scoped?[...document.querySelectorAll('.modal__button-bar button, .el-dialog__footer button, [data-csdn-modal-submit]')]:[...document.querySelectorAll('button')];const b=candidates.filter(x=>(x.textContent||'').trim()==='发布文章').at(-1);if(!b)return false;b.click();return true;})()`);
        if(!submitted)throw new CsdnPreSubmitError('CSDN final publish button not found');
      }
      const waitStart=Date.now();
      while(Date.now()-waitStart<8000&&!signal.aborted){
        await sleep(200);
        const vals=[...writeReqs.values()];
        const hasArticleId=vals.some(x=>x.ok&&!!x.articleId);
        const hasExplicitFailure=vals.some(x=>!x.ok&&isExplicitSaveUrl(x.url));
        if((hasArticleId||hasExplicitFailure)&&pendingBodyReqIds.size===0&&Date.now()-waitStart>=400)break;
      }
      await Promise.allSettled(bodyReads);
      const attempts=[...writeReqs.values()];
      const failed=attempts.find(x=>!x.ok);
      if(failed)throw Error(`CSDN ${publish?'publish':'save'} failed: ${failed.error??`HTTP ${failed.status}`}`);
      const succeeded=attempts.filter(x=>x.ok);
      if(succeeded.length===0)throw Error(`CSDN ${publish?'publish':'save'} response not confirmed (no 2xx response)`);
      const after=await readCdpMeta(cdp,targetId);
      const bodyArticleId=[...succeeded].reverse().find(x=>x.articleId)?.articleId??null;
      const domArticleId=publish&&!bodyArticleId?await evalCdpValue<string|null>(cdp,`(()=>{const a=[...document.querySelectorAll('a[href*="/article/details/"]')].map(x=>x.getAttribute('href')||'').find(h=>h.includes(${JSON.stringify(profile.account)}));const m=a&&/\\/article\\/details\\/(\\d{4,20})/.exec(a);return m?m[1]:null;})()`).catch(()=>null):null;
      const articleId=bodyArticleId||extractArticleIdFromUrl(after.url)||domArticleId||input.articleId||null;
      if(!articleId)throw Error('CSDN articleId not observed after submit');
      return {articleId,url:`${blogOrigin}/${profile.account}/article/details/${articleId}`};
    });
  }

  return {
    saveDraft:(input,signal,confirm,ctx)=>runEditor(input,false,signal,confirm,ctx),
    publishArticle:(input,signal,confirm,ctx)=>runEditor(input,true,signal,confirm,ctx),
    replyComment:(input,signal,confirm,ctx)=>withTab(`${blogOrigin}/${encodeURIComponent(profile.account)}/article/details/${encodeURIComponent(input.articleId)}`,ctx,signal,confirm,async cdp=>{
      if(!confirm()||signal.aborted)throw new CsdnPreSubmitError('CSDN reply cancelled');
      const ok=await evalCdpValue<boolean>(cdp,`(()=>{${SET_VAL_HELPER}const row=document.querySelector('[data-commentid="${input.commentId}"], #comment_${input.commentId}');const btn=row?.querySelector('button.reply-btn, a.btn-reply');if(btn)btn.click();const ta=document.querySelector('textarea.comment-content, textarea#comment_content');if(!ta)return false;setNativeVal(ta,${JSON.stringify(input.content)});const submit=document.querySelector('input.btn-comment, button.btn-comment');if(!submit)return false;submit.click();return true;})()`);
      if(!ok)throw new CsdnPreSubmitError('CSDN comment reply controls not found');
      await sleep(1000);
      return {articleId:input.articleId,commentId:input.commentId};
    }),
    async verifyArticle(account,articleId,expectedTitle,expectPublished,signal,expectedBody){
      const titleHead=expectedTitle.trim().slice(0,24);
      if(expectPublished){
        const listUrl=`${blogOrigin}/community/home-api/v1/get-business-list?page=1&size=20&businessType=blog&username=${encodeURIComponent(account)}`;
        const list=await fetchText(listUrl,blogOrigin,`${blogOrigin}/${encodeURIComponent(account)}`,signal,profile.proxyUrl?.());
        let detailUrl=`${blogOrigin}/${encodeURIComponent(account)}/article/details/${encodeURIComponent(articleId)}`;
        let listTitleOk=false;
        if(list.ok){
          try{
            const body=JSON.parse(list.text) as {data?:{list?:Array<{articleId?:string|number;title?:string;url?:string}>}};
            const hit=body.data?.list?.find(x=>String(x.articleId)===articleId);
            if(hit){
              if(hit.url)detailUrl=hit.url;
              if(!titleHead||String(hit.title??'').includes(titleHead))listTitleOk=true;
            }
          }catch{}
        }
        const page=await fetchText(detailUrl,blogOrigin,`${blogOrigin}/${encodeURIComponent(account)}`,signal,profile.proxyUrl?.());
        if(!page.ok)return {confirmed:false};
        const titleOk=listTitleOk||(!titleHead||page.text.includes(titleHead));
        if(!titleOk)return {confirmed:false};
        const bodyText=extractPublishedBodyText(page.text);
        return verifyBodyMatches(bodyText,expectedBody)?{confirmed:true,url:detailUrl}:{confirmed:false};
      }
      try{
        const {endpoint,verifiedWs}=await profile.connect();
        if(verifiedWs!==await browserIdentity(endpoint))return {confirmed:false};
        const browser=await CdpSessionClient.connect(verifiedWs);
        let targetId='';
        try{
          const created=await browser.send('Target.createTarget',{url:`${editorOrigin}/md/?articleId=${encodeURIComponent(articleId)}`,background:true},5000) as {targetId:string};
          targetId=created.targetId;
          const attached=await browser.send('Target.attachToTarget',{targetId,flatten:true}) as {sessionId:string};
          const cdp=browser.session(attached.sessionId);
          await cdp.send('Page.enable');
          const deadline=Date.now()+8000;
          let found=false;
          while(Date.now()<deadline&&!signal.aborted){
            await sleep(400);
            const meta=await readCdpMeta(cdp,targetId);
            if(meta.url.includes('passport.csdn.net'))return {confirmed:false};
            const snap=await evalCdpValue<{hasTitleEl:boolean;title:string;body:string}>(cdp,`(()=>{
              const titleEl=document.querySelector('input.article-bar__title--input, input.article-bar__title, input[placeholder*="标题"]');
              const sels=['pre.editor__inner','div.editor__inner','textarea.editor__inner','.editor__inner','.CodeMirror-code','.CodeMirror','.markdown-body','#content-input','textarea#md-editor','.article-editor__content','[data-editor-body]'];
              let body='';
              for(const sel of sels){
                const el=document.querySelector(sel);
                if(!el)continue;
                const txt=('value' in el&&typeof el.value==='string'?el.value:(el.textContent||''))||'';
                if(txt.trim().length>body.trim().length)body=txt;
              }
              if(!body.trim()){
                for(const el of document.querySelectorAll('[contenteditable="true"]')){
                  if(el.closest('.modal, .el-dialog, .publish-article-modal'))continue;
                  const txt=el.textContent||'';
                  if(txt.trim().length>body.trim().length)body=txt;
                }
              }
              return {hasTitleEl:!!titleEl,title:titleEl?(titleEl.value||''):'',body:body.slice(0,200000)};
            })()`);
            if(snap&&snap.hasTitleEl&&(!titleHead||snap.title.includes(titleHead))&&verifyBodyMatches(snap.body,expectedBody)){
              found=true;break;
            }
          }
          return found?{confirmed:true,url:`${editorOrigin}/md/?articleId=${articleId}`}:{confirmed:false};
        }finally{
          if(targetId)await closeTabConfirmed(browser,targetId);
          browser.close();
        }
      }catch{return {confirmed:false};}
    },
    async findPublishedArticle(account,expectedTitle,signal,expectedBody){
      const titleHead=expectedTitle.trim().slice(0,24);
      if(!titleHead)return {confirmed:false};
      const listUrl=`${blogOrigin}/community/home-api/v1/get-business-list?page=1&size=20&businessType=blog&username=${encodeURIComponent(account)}`;
      const list=await fetchText(listUrl,blogOrigin,`${blogOrigin}/${encodeURIComponent(account)}`,signal,profile.proxyUrl?.());
      if(!list.ok)return {confirmed:false};
      let items:Array<{articleId?:string|number;title?:string;url?:string}>=[];
      try{
        const body=JSON.parse(list.text) as {data?:{list?:Array<{articleId?:string|number;title?:string;url?:string}>}};
        items=Array.isArray(body.data?.list)?body.data.list:[];
      }catch{return {confirmed:false};}
      const candidates=items.filter(x=>String(x.title??'').includes(titleHead)&&ID_ONLY_RE.test(String(x.articleId??''))).slice(0,3);
      for(const hit of candidates){
        const articleId=String(hit.articleId);
        const detailUrl=hit.url||`${blogOrigin}/${encodeURIComponent(account)}/article/details/${encodeURIComponent(articleId)}`;
        const page=await fetchText(detailUrl,blogOrigin,`${blogOrigin}/${encodeURIComponent(account)}`,signal,profile.proxyUrl?.());
        if(!page.ok)continue;
        if(verifyBodyMatches(extractPublishedBodyText(page.text),expectedBody))return {confirmed:true,articleId,url:detailUrl};
      }
      return {confirmed:false};
    },
    async verifyCommentReply(account,articleId,parentCommentId,expectedSnippet,signal){
      const url=`${blogOrigin}/phoenix/web/v1/comment/list/${encodeURIComponent(articleId)}?page=1&size=20`;
      const res=await fetchText(url,blogOrigin,`${blogOrigin}/${encodeURIComponent(account)}/article/details/${encodeURIComponent(articleId)}`,signal,profile.proxyUrl?.());
      if(!res.ok)return {confirmed:false};
      try{
        const body=JSON.parse(res.text) as {data?:{list?:Array<{info?:{commentId?:string|number};sub?:Array<{commentId?:string|number;userName?:string;content?:string}>}>}};
        const expectedNorm=normalizeForBodyMatch(expectedSnippet);
        if(!expectedNorm)return {confirmed:false};
        const parent=body.data?.list?.find(x=>String(x.info?.commentId)===parentCommentId);
        const hit=parent?.sub?.find(s=>String(s.userName??'').toLowerCase()===account.toLowerCase()&&normalizeForBodyMatch(String(s.content??'')).includes(expectedNorm));
        return hit?{confirmed:true,replyId:String(hit.commentId??parentCommentId)}:{confirmed:false};
      }catch{return {confirmed:false};}
    },
  };
}

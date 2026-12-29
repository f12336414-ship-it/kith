import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ProxyAgent,fetch as undiciFetch} from 'undici';
import {proxyDriverOptions} from '../../contracts/configured-proxy.js';
import type {GoalBrowserContext,GoalBrowserJournal,GoalCsdnWriteProfile} from '../../contracts/goal-browser.js';
import {CdpSessionClient} from './cdp-session.js';
import {resolveBrowserWsUrl} from './cdp-profile.js';
import {evalCdpValue,readCdpMeta,sleep,waitForCdpReady} from './cdp-browser-guards.js';

export interface CsdnArticleInput{
  articleKey:string;title:string;markdownContent:string;summary?:string;
  tags:string[];column?:string;articleId?:string;
}
export interface CsdnReplyInput{articleId:string;commentId:string;content:string}
export interface CsdnEndpoints{editorOrigin?:string;blogOrigin?:string;apiPathHint?:string}
export interface CsdnWriteTransport{
  saveDraft(input:CsdnArticleInput,signal:AbortSignal,confirm:()=>boolean,ctx:GoalBrowserContext):Promise<{articleId:string;url:string}>;
  publishArticle(input:CsdnArticleInput,signal:AbortSignal,confirm:()=>boolean,ctx:GoalBrowserContext):Promise<{articleId:string;url:string}>;
  replyComment(input:CsdnReplyInput,signal:AbortSignal,confirm:()=>boolean,ctx:GoalBrowserContext):Promise<{articleId:string;commentId:string}>;
  verifyArticle(account:string,articleId:string,expectedTitle:string,expectPublished:boolean,signal:AbortSignal):Promise<{confirmed:boolean;url?:string}>;
  verifyCommentReply(account:string,articleId:string,parentCommentId:string,expectedSnippet:string,signal:AbortSignal):Promise<{confirmed:boolean;replyId?:string}>;
}

const SET_VAL_HELPER=`const setNativeVal=(el,val)=>{const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const d=Object.getOwnPropertyDescriptor(proto,'value');if(d?.set)d.set.call(el,val);else el.value=val;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));};`;
const ARTICLE_ID_RE=/\b(\d{4,20})\b/;
const ID_ONLY_RE=/^\d{4,20}$/;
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
    const m=/\/article\/details\/(\d{4,20})/.exec(u.pathname);
    return m?m[1]:null;
  }catch{return null;}
}

function extractArticleIdFromBody(raw:string,base64Encoded?:boolean):string|null{
  try{
    const text=base64Encoded?Buffer.from(raw,'base64').toString('utf8'):raw;
    const body=JSON.parse(text) as {id?:unknown;articleId?:unknown;data?:{id?:unknown;articleId?:unknown}};
    const candidate=body?.data?.id??body?.data?.articleId??body?.id??body?.articleId;
    const str=candidate===undefined||candidate===null?'':String(candidate);
    return ID_ONLY_RE.test(str)?str:null;
  }catch{return null;}
}

export function createCsdnCdpTransport(profile:GoalCsdnWriteProfile,journal:GoalBrowserJournal,now=Date.now,endpoints?:CsdnEndpoints):CsdnWriteTransport{
  const editorOrigin=(endpoints?.editorOrigin??'https://editor.csdn.net').replace(/\/+$/,'');
  const blogOrigin=(endpoints?.blogOrigin??'https://blog.csdn.net').replace(/\/+$/,'');
  const apiPathHint=endpoints?.apiPathHint??'bizapi.csdn.net';

  async function withTab<T>(url:string,ctx:GoalBrowserContext,signal:AbortSignal,confirm:()=>boolean,fn:(cdp:CdpTab,targetId:string)=>Promise<T>):Promise<T>{
    const {endpoint,verifiedWs}=await profile.connect();
    if(verifiedWs!==await browserIdentity(endpoint))throw Error('Browser identity changed since route review');
    signal.throwIfAborted();
    if(!confirm())throw Error('CSDN write scope ended');
    const res=journal.reserve(ctx,verifiedWs,endpoint,now());
    if(!res)throw Error('Browser resource admission denied');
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
      if(nav.errorText)throw Error('CSDN navigation failed');
      await waitForCdpReady(cdp,1200);
      const meta=await readCdpMeta(cdp,id);
      if(meta.url.includes('passport.csdn.net'))throw Error('CSDN login expired; please sign in again');
      return await fn(cdp,id);
    }finally{
      try{
        const target=(await listTargets(browser!)).find(t=>t.targetId===journal.get(res.id)?.targetId||t.url===res.marker);
        if(target){
          await browser?.send('Target.closeTarget',{targetId:target.targetId}).catch(()=>undefined);
          await sleep(100);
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
      if(!node.nodeId)throw Error('CSDN markdown import input not found');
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
    if(input.tags.length>0&&!hasTagInput)throw Error('CSDN publish modal incomplete: tag_input_missing');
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
    if(!filled?.ok)throw Error('CSDN publish modal incomplete: summary_or_column');
  }

  async function runEditor(input:CsdnArticleInput,publish:boolean,signal:AbortSignal,confirm:()=>boolean,ctx:GoalBrowserContext){
    const targetUrl=input.articleId?`${editorOrigin}/md/?articleId=${encodeURIComponent(input.articleId)}`:`${editorOrigin}/md/`;
    return withTab(targetUrl,ctx,signal,confirm,async(cdp,targetId)=>{
      let capturedId=input.articleId??'';
      const saveReqIds=new Set<string>(),bodyReads:Promise<void>[]=[];
      cdp.onEvent('Network.responseReceived',ev=>{
        const resp=ev.response as {url?:string;status?:number}|undefined,reqId=typeof ev.requestId==='string'?ev.requestId:'';
        if(!resp?.url||resp.status!==200)return;
        if(resp.url.includes(apiPathHint)||/saveArticle|save_draft|publish/i.test(resp.url)){
          if(reqId)saveReqIds.add(reqId);
          const m=ARTICLE_ID_RE.exec(resp.url);
          if(m&&!capturedId&&!reqId)capturedId=m[1];
        }
      });
      cdp.onEvent('Network.loadingFinished',ev=>{
        const reqId=typeof ev.requestId==='string'?ev.requestId:'';
        if(!reqId||!saveReqIds.has(reqId))return;
        saveReqIds.delete(reqId);
        const work=cdp.send('Network.getResponseBody',{requestId:reqId},5000).then(raw=>{
          const r=raw as {body?:string;base64Encoded?:boolean};
          const parsed=typeof r.body==='string'?extractArticleIdFromBody(r.body,r.base64Encoded):null;
          if(parsed)capturedId=parsed;
        }).catch(()=>undefined);
        bodyReads.push(work);
      });
      await importMarkdown(cdp,input.markdownContent,input.title);
      if(!confirm()||signal.aborted)throw Error('CSDN write cancelled before submit');
      const setTitle=`(()=>{${SET_VAL_HELPER}const el=document.querySelector('input.article-bar__title--input, input.article-bar__title, input[placeholder*="标题"]');if(!el)return false;setNativeVal(el,${JSON.stringify(input.title)});return true;})()`;
      if(!await evalCdpValue<boolean>(cdp,setTitle))throw Error('CSDN title input not found');
      await sleep(300);
      const btnCls=publish?'button.btn-publish':'button.btn-save';
      const btnLabel=publish?'发布文章':'保存草稿';
      const clicked=await evalCdpValue<boolean>(cdp,`(()=>{const b=document.querySelector(${JSON.stringify(btnCls)})||[...document.querySelectorAll('button')].find(x=>(x.textContent||'').includes(${JSON.stringify(btnLabel)}));if(!b)return false;b.click();return true;})()`);
      if(!clicked)throw Error('CSDN '+btnLabel+' button not found');
      await sleep(800);
      if(publish){
        await fillPublishModal(cdp,input);
        if(!confirm()||signal.aborted)throw Error('CSDN publish cancelled before final click');
        const submitted=await evalCdpValue<boolean>(cdp,`(()=>{const primary=document.querySelector('.publish-article-modal__footer button.btn-b-red');if(primary&&(primary.textContent||'').trim()==='发布文章'){primary.click();return true;}const scoped=document.querySelector('.modal__button-bar button[data-csdn-modal-submit], .modal__button-bar button, .el-dialog__footer button');const candidates=scoped?[...document.querySelectorAll('.modal__button-bar button, .el-dialog__footer button, [data-csdn-modal-submit]')]:[...document.querySelectorAll('button')];const b=candidates.filter(x=>(x.textContent||'').trim()==='发布文章').at(-1);if(!b)return false;b.click();return true;})()`);
        if(!submitted)throw Error('CSDN final publish button not found');
      }
      await sleep(1500);
      await Promise.allSettled(bodyReads);
      const after=await readCdpMeta(cdp,targetId);
      const articleId=capturedId||extractArticleIdFromUrl(after.url);
      if(!articleId)throw Error('CSDN articleId not observed after submit');
      return {articleId,url:`${blogOrigin}/${profile.account}/article/details/${articleId}`};
    });
  }

  return {
    saveDraft:(input,signal,confirm,ctx)=>runEditor(input,false,signal,confirm,ctx),
    publishArticle:(input,signal,confirm,ctx)=>runEditor(input,true,signal,confirm,ctx),
    replyComment:(input,signal,confirm,ctx)=>withTab(`${blogOrigin}/${encodeURIComponent(profile.account)}/article/details/${encodeURIComponent(input.articleId)}`,ctx,signal,confirm,async cdp=>{
      if(!confirm()||signal.aborted)throw Error('CSDN reply cancelled');
      const ok=await evalCdpValue<boolean>(cdp,`(()=>{${SET_VAL_HELPER}const row=document.querySelector('[data-commentid="${input.commentId}"], #comment_${input.commentId}');const btn=row?.querySelector('button.reply-btn, a.btn-reply');if(btn)btn.click();const ta=document.querySelector('textarea.comment-content, textarea#comment_content');if(!ta)return false;setNativeVal(ta,${JSON.stringify(input.content)});const submit=document.querySelector('input.btn-comment, button.btn-comment');if(!submit)return false;submit.click();return true;})()`);
      if(!ok)throw Error('CSDN comment reply controls not found');
      await sleep(1000);
      return {articleId:input.articleId,commentId:input.commentId};
    }),
    async verifyArticle(account,articleId,expectedTitle,expectPublished,signal){
      const titleHead=expectedTitle.trim().slice(0,24);
      if(expectPublished){
        const listUrl=`${blogOrigin}/community/home-api/v1/get-business-list?page=1&size=20&businessType=blog&username=${encodeURIComponent(account)}`;
        const list=await fetchText(listUrl,blogOrigin,`${blogOrigin}/${encodeURIComponent(account)}`,signal,profile.proxyUrl?.());
        if(list.ok){
          try{
            const body=JSON.parse(list.text) as {data?:{list?:Array<{articleId?:string|number;title?:string;url?:string}>}};
            const hit=body.data?.list?.find(x=>String(x.articleId)===articleId);
            if(hit&&(!titleHead||String(hit.title??'').includes(titleHead)))return {confirmed:true,url:hit.url||`${blogOrigin}/${account}/article/details/${articleId}`};
          }catch{}
        }
        const detailUrl=`${blogOrigin}/${encodeURIComponent(account)}/article/details/${encodeURIComponent(articleId)}`;
        const page=await fetchText(detailUrl,blogOrigin,`${blogOrigin}/${encodeURIComponent(account)}`,signal,profile.proxyUrl?.());
        return page.ok&&(!titleHead||page.text.includes(titleHead))?{confirmed:true,url:detailUrl}:{confirmed:false};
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
            found=await evalCdpValue<boolean>(cdp,`(()=>{const el=document.querySelector('input.article-bar__title--input, input.article-bar__title, input[placeholder*="标题"]');return !!el&&(el.value||'').includes(${JSON.stringify(titleHead)});})()`);
            if(found)break;
          }
          return found?{confirmed:true,url:`${editorOrigin}/md/?articleId=${articleId}`}:{confirmed:false};
        }finally{
          if(targetId)await browser.send('Target.closeTarget',{targetId}).catch(()=>undefined);
          browser.close();
        }
      }catch{return {confirmed:false};}
    },
    async verifyCommentReply(account,articleId,parentCommentId,expectedSnippet,signal){
      const url=`${blogOrigin}/phoenix/web/v1/comment/list/${encodeURIComponent(articleId)}?page=1&size=20`;
      const res=await fetchText(url,blogOrigin,`${blogOrigin}/${encodeURIComponent(account)}/article/details/${encodeURIComponent(articleId)}`,signal,profile.proxyUrl?.());
      if(!res.ok)return {confirmed:false};
      try{
        const body=JSON.parse(res.text) as {data?:{list?:Array<{info?:{commentId?:string|number};sub?:Array<{commentId?:string|number;userName?:string;content?:string}>}>}};
        const snippet=expectedSnippet.trim().slice(0,24);
        const parent=body.data?.list?.find(x=>String(x.info?.commentId)===parentCommentId);
        const hit=parent?.sub?.find(s=>String(s.userName??'').toLowerCase()===account.toLowerCase()&&String(s.content??'').includes(snippet));
        return hit?{confirmed:true,replyId:String(hit.commentId??parentCommentId)}:{confirmed:false};
      }catch{return {confirmed:false};}
    },
  };
}

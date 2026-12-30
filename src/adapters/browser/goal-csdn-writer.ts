import {createHash} from 'node:crypto';
import type {GoalBrowserJournal,GoalCsdnWriteLedger,GoalCsdnWriteProfile} from '../../contracts/goal-browser.js';
import type {GoalManagedAdapterTool} from '../../contracts/goal-execution-provider.js';
import type {GoalEffectProof,VerifiedGoalOperation} from '../../contracts/goal-authority-types.js';
import {buildCsdnBodyProof,createCsdnCdpTransport,CsdnPreSubmitError,extractCsdnBodySnippet,type CsdnArticleInput,type CsdnBodyProof,type CsdnReplyInput,type CsdnWriteTransport} from './goal-csdn-cdp-transport.js';

const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const ACCOUNT_RE=/^[a-zA-Z0-9_-]{2,64}$/;
const ARTICLE_KEY_RE=/^[a-z0-9][a-z0-9._:-]{1,96}$/i;
const ARTICLE_ID_RE=/^\d{4,20}$/;
const COMMENT_ID_RE=/^\d{1,24}$/;
const BAD_TITLE_RE=/无标题|\[TODO\]/i;
const BAD_BODY_RE=/\[配图位|\[TODO\]|\[审阅备注\]/i;
const DAY_MS=86_400_000;
const UTC8_OFFSET_MS=8*3_600_000;

/** Deterministic UTC+8 (Beijing midnight) day start for daily autonomous write caps. */
export function utc8DayStartMs(now:number):number{
  const shifted=now+UTC8_OFFSET_MS;
  return shifted-(((shifted%DAY_MS)+DAY_MS)%DAY_MS)-UTC8_OFFSET_MS;
}

function clampCap(raw:number|undefined,fallback:number,max:number):number{
  if(raw===undefined||!Number.isSafeInteger(raw)||raw<1)return fallback;
  return Math.min(raw,max);
}

function parseArticle(args:Readonly<Record<string,unknown>>,requireSummary:boolean,allowArticleId:boolean,allowOmitBodyWithArticleId=false):CsdnArticleInput|null{
  const allowed=new Set(['articleKey','title','markdownContent','summary','tags','column',...(allowArticleId?['articleId']:[])]);
  if(Object.keys(args).some(k=>!allowed.has(k)))return null;
  if(typeof args.articleKey!=='string'||!ARTICLE_KEY_RE.test(args.articleKey))return null;
  if(typeof args.title!=='string')return null;
  const title=args.title.trim();
  if(title.length<2||title.length>100||BAD_TITLE_RE.test(title))return null;
  let articleId:string|undefined;
  if(args.articleId!==undefined){
    if(!allowArticleId||typeof args.articleId!=='string'||!ARTICLE_ID_RE.test(args.articleId))return null;
    articleId=args.articleId;
  }
  let body:string|undefined;
  if(args.markdownContent!==undefined){
    if(typeof args.markdownContent!=='string')return null;
    body=args.markdownContent.trim();
    if(body.length<50||body.length>120_000||BAD_BODY_RE.test(body))return null;
  }else if(!(allowOmitBodyWithArticleId&&articleId)){
    return null;
  }
  let summary:string|undefined;
  if(args.summary!==undefined){
    if(typeof args.summary!=='string')return null;
    summary=args.summary.trim();
    if(summary.length<1||summary.length>256)return null;
  }else if(requireSummary)return null;
  if(!Array.isArray(args.tags)||args.tags.length<1||args.tags.length>5)return null;
  const tags=args.tags.map(t=>typeof t==='string'?t.trim():'');
  if(tags.some(t=>t.length<1||t.length>30))return null;
  let column:string|undefined;
  if(args.column!==undefined){
    if(typeof args.column!=='string')return null;
    column=args.column.trim();
    if(column.length<1||column.length>80)return null;
  }
  return {articleKey:args.articleKey,title,...(body!==undefined?{markdownContent:body}:{}),summary,tags,column,articleId};
}

function parseReply(args:Readonly<Record<string,unknown>>):CsdnReplyInput|null{
  if(Object.keys(args).some(k=>!['articleId','commentId','content'].includes(k)))return null;
  if(typeof args.articleId!=='string'||!ARTICLE_ID_RE.test(args.articleId))return null;
  if(typeof args.commentId!=='string'||!COMMENT_ID_RE.test(args.commentId))return null;
  if(typeof args.content!=='string')return null;
  const content=args.content.trim();
  if(content.length<1||content.length>500)return null;
  return {articleId:args.articleId,commentId:args.commentId,content};
}

/**
 * Controlled CSDN write adapter exposing ONLY save_draft, publish, and reply_comment.
 * Deliberately exposes zero delete-article or account-settings tools.
 * Every write enforces QA gates, cross-run idempotency, UTC+8 daily caps, and read-back proof.
 */
export class GoalCsdnWriter{
  constructor(
    private readonly journal:GoalBrowserJournal&GoalCsdnWriteLedger,
    private readonly now=Date.now,
    private readonly transportFactory:(profile:GoalCsdnWriteProfile)=>CsdnWriteTransport=(p)=>createCsdnCdpTransport(p,this.journal,this.now),
  ){}

  tools(profile:GoalCsdnWriteProfile):GoalManagedAdapterTool[]{
    if(!ACCOUNT_RE.test(profile.account))throw Error('Invalid CSDN account identifier');
    const account=profile.account,target='csdn:'+account;
    const binding={id:'csdn-writer:'+account,version:digest(['goal-csdn-writer-v1',account,profile.defaultColumn??'',profile.dailyLimits??{}])};
    const draftCap=clampCap(profile.dailyLimits?.draft,10,30);
    const publishCap=clampCap(profile.dailyLimits?.publish,3,10);
    const replyCap=clampCap(profile.dailyLimits?.reply,20,50);
    const transport=this.transportFactory(profile);
    const acceptsTarget=(cap:string)=>(r:{capability:string;target:string;targetMatch?:string})=>r.capability===cap&&r.targetMatch!=='origin'&&r.target===target;
    const dayStart=()=>utc8DayStartMs(this.now());

    const saveDraftTool:GoalManagedAdapterTool={
      name:'csdn_save_draft',
      description:'Save a QA-validated Markdown draft to CSDN Creator Center (daily cap '+draftCap+') · '+account,
      inputSchema:{type:'object',properties:{articleKey:{type:'string',maxLength:97},title:{type:'string',maxLength:100},markdownContent:{type:'string',maxLength:120000},summary:{type:'string',maxLength:256},tags:{type:'array',items:{type:'string',maxLength:30},minItems:1,maxItems:5},column:{type:'string',maxLength:80},articleId:{type:'string',maxLength:20}},required:['articleKey','title','markdownContent','tags'],additionalProperties:false},
      binding,acceptsTarget:acceptsTarget('csdn.save_draft'),
      classify:args=>{
        const v=parseArticle(args,false,true);if(!v)return null;
        const argumentDigest=digest(v);
        return {logicalActionKey:'csdn:draft:'+v.articleKey+':'+argumentDigest.slice(0,12),operation:{adapterId:binding.id,capability:'csdn.save_draft',target,argumentDigest,risk:'medium',effect:'write',verified:true,systemBoundary:'permitted',reviewPreview:'CSDN 草稿 '+v.title+' ('+v.tags.join(',')+')'}};
      },
      call:async(args,signal,confirm,ctx)=>{
        const v=parseArticle(args,false,true);
        if(!v||!ctx||!confirm())throw Error('CSDN draft scope denied');
        const key='csdn:draft:'+v.articleKey+':'+digest(v).slice(0,12),prior=this.journal.findCsdnWrite(key);
        if(prior&&prior.state!=='failed_safe')throw Error('CSDN draft already recorded for this articleKey');
        if(this.journal.countCsdnWritesSince('csdn.save_draft',account,dayStart())>=draftCap)throw Error('CSDN daily draft cap reached');
        const meta=JSON.stringify({title:v.title,bodySnippet:extractCsdnBodySnippet(v.markdownContent!),bodyProof:buildCsdnBodyProof(v.markdownContent!)});
        this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.save_draft',account,state:'reserved',externalId:v.articleId??null,actionId:ctx.actionId??null,meta,at:this.now()});
        let saved:{articleId:string;url:string};
        try{
          saved=await transport.saveDraft(v,signal,confirm,ctx);
        }catch(err){
          if(err instanceof CsdnPreSubmitError){
            this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.save_draft',account,state:'failed_safe',externalId:v.articleId??null,actionId:ctx.actionId??null,meta,at:this.now()});
          }
          throw err;
        }
        this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.save_draft',account,state:'unknown',externalId:saved.articleId,actionId:ctx.actionId??null,meta,at:this.now()});
        return {...saved,logicalKey:key};
      },
      verifyEffect:async(args,result,signal):Promise<GoalEffectProof>=>{
        const v=parseArticle(args,false,true),r=result as {articleId?:string;logicalKey?:string};
        if(!v||!r?.articleId||!ARTICLE_ID_RE.test(r.articleId))return {state:'unknown',evidenceRef:'csdn_draft_id_missing'};
        const proof=await transport.verifyArticle(account,r.articleId,v.title,false,signal,buildCsdnBodyProof(v.markdownContent!));
        if(r.logicalKey)this.journal.recordCsdnWrite({logicalKey:r.logicalKey,capability:'csdn.save_draft',account,state:proof.confirmed?'confirmed':'unknown',externalId:r.articleId,at:this.now()});
        return proof.confirmed?{state:'confirmed',evidenceRef:'csdn_draft:'+r.articleId}:{state:'unknown',evidenceRef:'csdn_draft_unverified'};
      },
      matchesEffect:(op:VerifiedGoalOperation)=>op.adapterId===binding.id&&op.capability==='csdn.save_draft'&&op.target===target,
      reconcileEffect:async(_op,actionId,signal,confirm)=>{
        if(!confirm())return {state:'unknown',evidenceRef:'csdn_reconcile_scope_ended'};
        const rec=this.journal.findCsdnWriteByActionId?.(actionId);
        if(rec?.state==='failed_safe')return {state:'failed_safe',evidenceRef:'csdn_pre_submit_failed_safe'};
        if(!rec?.externalId)return {state:'unknown',evidenceRef:'csdn_draft_id_missing'};
        const meta=rec.meta?JSON.parse(rec.meta) as {title?:string;bodySnippet?:string;bodyProof?:CsdnBodyProof}:{};
        const proof=await transport.verifyArticle(account,rec.externalId,meta.title??'',false,signal,meta.bodyProof??meta.bodySnippet);
        if(proof.confirmed)this.journal.recordCsdnWrite({...rec,state:'confirmed',at:this.now()});
        return proof.confirmed?{state:'confirmed',evidenceRef:'csdn_draft:'+rec.externalId}:{state:'unknown',evidenceRef:'csdn_draft_unverified'};
      },
    };

    const publishTool:GoalManagedAdapterTool={
      name:'csdn_publish',
      description:'Publish a QA-validated article to CSDN with cross-run idempotency and daily cap '+publishCap+' · '+account+' (pass articleId of a Kith-saved confirmed draft to publish directly without re-sending markdownContent, or supply markdownContent)',
      inputSchema:{type:'object',properties:{articleKey:{type:'string',maxLength:97},title:{type:'string',maxLength:100},markdownContent:{type:'string',maxLength:120000},summary:{type:'string',maxLength:256},tags:{type:'array',items:{type:'string',maxLength:30},minItems:1,maxItems:5},column:{type:'string',maxLength:80},articleId:{type:'string',maxLength:20}},required:['articleKey','title','summary','tags'],additionalProperties:false},
      binding,acceptsTarget:acceptsTarget('csdn.publish'),
      classify:args=>{
        const v=parseArticle(args,true,true,true);if(!v)return null;
        const draftRef=v.articleId?` (草稿 ${v.articleId})`:'';
        return {logicalActionKey:'csdn:publish:'+v.articleKey,operation:{adapterId:binding.id,capability:'csdn.publish',target,argumentDigest:digest(v),risk:'high',effect:'write',verified:true,systemBoundary:'permitted',reviewPreview:'CSDN 发布 '+v.title+draftRef+' | 摘要 '+v.summary+' | 标签 '+v.tags.join(',')}};
      },
      call:async(args,signal,confirm,ctx)=>{
        const v=parseArticle(args,true,true,true);
        if(!v||!ctx||!confirm())throw Error('CSDN publish scope denied');
        const key='csdn:publish:'+v.articleKey,prior=this.journal.findCsdnWrite(key);
        if(prior&&prior.state!=='failed_safe')throw Error('CSDN publish already recorded for this articleKey');
        if(this.journal.countCsdnWritesSince('csdn.publish',account,dayStart())>=publishCap)throw Error('CSDN daily publish cap reached');
        let bodySnippet:string|undefined,bodyProof:CsdnBodyProof|undefined;
        if(v.markdownContent){
          bodySnippet=extractCsdnBodySnippet(v.markdownContent);
          bodyProof=buildCsdnBodyProof(v.markdownContent);
        }else{
          const draftRec=v.articleId?this.journal.findCsdnDraftByExternalId?.(account,v.articleId)??null:null;
          if(!draftRec)throw new CsdnPreSubmitError('CSDN publish without markdownContent requires a confirmed draft articleId saved by Kith');
          const dm=draftRec.meta?JSON.parse(draftRec.meta) as {bodySnippet?:string;bodyProof?:CsdnBodyProof}:{};
          bodySnippet=dm.bodySnippet;
          bodyProof=dm.bodyProof;
        }
        const meta=JSON.stringify({title:v.title,...(bodySnippet?{bodySnippet}:{}),...(bodyProof?{bodyProof}:{})});
        this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.publish',account,state:'reserved',externalId:v.articleId??null,actionId:ctx.actionId??null,meta,at:this.now()});
        let pub:{articleId:string;url:string};
        try{
          pub=await transport.publishArticle(v,signal,confirm,ctx);
        }catch(err){
          if(err instanceof CsdnPreSubmitError){
            this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.publish',account,state:'failed_safe',externalId:null,actionId:ctx.actionId??null,meta,at:this.now()});
          }
          throw err;
        }
        this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.publish',account,state:'unknown',externalId:pub.articleId,actionId:ctx.actionId??null,meta,at:this.now()});
        return {...pub,logicalKey:key};
      },
      verifyEffect:async(args,result,signal):Promise<GoalEffectProof>=>{
        const v=parseArticle(args,true,true,true),r=result as {articleId?:string;logicalKey?:string};
        if(!v||!r?.articleId||!ARTICLE_ID_RE.test(r.articleId))return {state:'unknown',evidenceRef:'csdn_publish_id_missing'};
        let expectedBody:string|CsdnBodyProof|undefined=v.markdownContent?buildCsdnBodyProof(v.markdownContent):undefined;
        if(!expectedBody&&r.logicalKey){
          const rec=this.journal.findCsdnWrite(r.logicalKey);
          const dm=rec?.meta?JSON.parse(rec.meta) as {bodySnippet?:string;bodyProof?:CsdnBodyProof}:{};
          expectedBody=dm.bodyProof??dm.bodySnippet;
        }
        const proof=await transport.verifyArticle(account,r.articleId,v.title,true,signal,expectedBody);
        if(r.logicalKey)this.journal.recordCsdnWrite({logicalKey:r.logicalKey,capability:'csdn.publish',account,state:proof.confirmed?'confirmed':'unknown',externalId:r.articleId,at:this.now()});
        return proof.confirmed?{state:'confirmed',evidenceRef:'csdn_published:'+r.articleId}:{state:'unknown',evidenceRef:'csdn_publish_unverified'};
      },
      matchesEffect:(op:VerifiedGoalOperation)=>op.adapterId===binding.id&&op.capability==='csdn.publish'&&op.target===target,
      reconcileEffect:async(_op,actionId,signal,confirm)=>{
        if(!confirm())return {state:'unknown',evidenceRef:'csdn_reconcile_scope_ended'};
        const rec=this.journal.findCsdnWriteByActionId?.(actionId);
        if(rec?.state==='failed_safe')return {state:'failed_safe',evidenceRef:'csdn_pre_submit_failed_safe'};
        const meta=rec?.meta?JSON.parse(rec.meta) as {title?:string;bodySnippet?:string;bodyProof?:CsdnBodyProof}:{};
        if(!rec?.externalId){
          if(!rec||!meta.title||!transport.findPublishedArticle)return {state:'unknown',evidenceRef:'csdn_publish_id_missing'};
          const found=await transport.findPublishedArticle(account,meta.title,signal,meta.bodyProof??meta.bodySnippet);
          if(found.confirmed&&found.articleId){
            this.journal.recordCsdnWrite({...rec,state:'confirmed',externalId:found.articleId,at:this.now()});
            return {state:'confirmed',evidenceRef:'csdn_published:'+found.articleId};
          }
          return {state:'unknown',evidenceRef:'csdn_publish_id_missing'};
        }
        const proof=await transport.verifyArticle(account,rec.externalId,meta.title??'',true,signal,meta.bodyProof??meta.bodySnippet);
        if(proof.confirmed)this.journal.recordCsdnWrite({...rec,state:'confirmed',at:this.now()});
        return proof.confirmed?{state:'confirmed',evidenceRef:'csdn_published:'+rec.externalId}:{state:'unknown',evidenceRef:'csdn_publish_unverified'};
      },
    };

    const replyTool:GoalManagedAdapterTool={
      name:'csdn_reply_comment',
      description:'Reply to a specific CSDN article comment with cross-run idempotency and daily cap '+replyCap+' · '+account,
      inputSchema:{type:'object',properties:{articleId:{type:'string',maxLength:20},commentId:{type:'string',maxLength:24},content:{type:'string',maxLength:500}},required:['articleId','commentId','content'],additionalProperties:false},
      binding,acceptsTarget:acceptsTarget('csdn.reply_comment'),
      classify:args=>{
        const v=parseReply(args);if(!v)return null;
        return {logicalActionKey:'csdn:reply:'+v.articleId+':'+v.commentId,operation:{adapterId:binding.id,capability:'csdn.reply_comment',target,argumentDigest:digest(v),risk:'high',effect:'write',verified:true,systemBoundary:'permitted',reviewPreview:'CSDN 回复文章 '+v.articleId+' 评论 '+v.commentId+': '+v.content}};
      },
      call:async(args,signal,confirm,ctx)=>{
        const v=parseReply(args);
        if(!v||!ctx||!confirm())throw Error('CSDN reply scope denied');
        const key='csdn:reply:'+v.articleId+':'+v.commentId,prior=this.journal.findCsdnWrite(key);
        if(prior&&prior.state!=='failed_safe')throw Error('CSDN reply already recorded for this comment');
        if(this.journal.countCsdnWritesSince('csdn.reply_comment',account,dayStart())>=replyCap)throw Error('CSDN daily reply cap reached');
        const replyMeta=JSON.stringify({articleId:v.articleId,commentId:v.commentId,snippet:v.content.slice(0,24),content:v.content});
        this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.reply_comment',account,state:'reserved',externalId:null,actionId:ctx.actionId??null,meta:replyMeta,at:this.now()});
        let rep:{articleId:string;commentId:string};
        try{
          rep=await transport.replyComment(v,signal,confirm,ctx);
        }catch(err){
          if(err instanceof CsdnPreSubmitError){
            this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.reply_comment',account,state:'failed_safe',externalId:null,actionId:ctx.actionId??null,meta:replyMeta,at:this.now()});
          }
          throw err;
        }
        this.journal.recordCsdnWrite({logicalKey:key,capability:'csdn.reply_comment',account,state:'unknown',externalId:rep.commentId,actionId:ctx.actionId??null,meta:replyMeta,at:this.now()});
        return {...rep,logicalKey:key};
      },
      verifyEffect:async(args,result,signal):Promise<GoalEffectProof>=>{
        const v=parseReply(args),r=result as {logicalKey?:string};
        if(!v)return {state:'unknown',evidenceRef:'csdn_reply_invalid'};
        const proof=await transport.verifyCommentReply(account,v.articleId,v.commentId,v.content,signal);
        if(r?.logicalKey)this.journal.recordCsdnWrite({logicalKey:r.logicalKey,capability:'csdn.reply_comment',account,state:proof.confirmed?'confirmed':'unknown',externalId:proof.replyId??null,at:this.now()});
        return proof.confirmed?{state:'confirmed',evidenceRef:'csdn_reply:'+(proof.replyId??v.commentId)}:{state:'unknown',evidenceRef:'csdn_reply_unverified'};
      },
      matchesEffect:(op:VerifiedGoalOperation)=>op.adapterId===binding.id&&op.capability==='csdn.reply_comment'&&op.target===target,
      reconcileEffect:async(_op,actionId,signal,confirm)=>{
        if(!confirm())return {state:'unknown',evidenceRef:'csdn_reconcile_scope_ended'};
        const rec=this.journal.findCsdnWriteByActionId?.(actionId);
        if(rec?.state==='failed_safe')return {state:'failed_safe',evidenceRef:'csdn_pre_submit_failed_safe'};
        if(!rec?.meta)return {state:'unknown',evidenceRef:'csdn_reply_meta_missing'};
        const meta=JSON.parse(rec.meta) as {articleId:string;commentId:string;snippet:string;content?:string};
        const proof=await transport.verifyCommentReply(account,meta.articleId,meta.commentId,meta.content??meta.snippet,signal);
        if(proof.confirmed)this.journal.recordCsdnWrite({...rec,state:'confirmed',externalId:proof.replyId??rec.externalId,at:this.now()});
        return proof.confirmed?{state:'confirmed',evidenceRef:'csdn_reply:'+(proof.replyId??meta.commentId)}:{state:'unknown',evidenceRef:'csdn_reply_unverified'};
      },
    };

    return [saveDraftTool,publishTool,replyTool];
  }
}

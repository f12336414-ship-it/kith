import {createHash} from 'node:crypto';
import type {EmailAccountConfig,EmailInboxCursor,EmailInboxPollResult,EmailPort} from '../../contracts/email-types.js';
import type {GoalManagedAdapterTool} from '../../contracts/goal-execution-provider.js';
import type {McpCapabilityManifest} from '../../contracts/goal-capability-types.js';
const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export interface GoalEmailEntry{sourceId:string;target:string;label:string;email:string;version:string;manifest:McpCapabilityManifest;tools:readonly GoalManagedAdapterTool[];poll(previous?:EmailInboxCursor):Promise<EmailInboxPollResult>}
/** Only configured mailbox identities with existing credentials; no model-selected account, folder or secret. */
export class GoalEmailPool{
  constructor(private readonly accounts:()=>readonly EmailAccountConfig[],private readonly secret:(key:string)=>string|undefined,private readonly service:Pick<EmailPort,'listMessages'|'readMessage'|'pollInbox'>){}
  snapshot():GoalEmailEntry[]{
    return this.accounts().filter(a=>a.imapSecure&&!!a.lastVerifiedAt&&!!this.secret(a.secretKey)).slice(0,50).map(a=>{
      const credential=hash(this.secret(a.secretKey)),version=hash([a.id,a.email,a.username,a.imapHost,a.imapPort,a.imapSecure,credential]),id='email:'+a.id,target='mailbox:'+a.id+':INBOX',binding={id,version};
      const live=()=>this.accounts().some(x=>x.id===a.id&&hash([x.id,x.email,x.username,x.imapHost,x.imapPort,x.imapSecure,hash(this.secret(x.secretKey))])===version);
      const make=(name:string,description:string,schema:Record<string,unknown>,validate:(args:Readonly<Record<string,unknown>>)=>boolean,call:(args:Readonly<Record<string,unknown>>)=>Promise<unknown>):GoalManagedAdapterTool=>({
        name:'email_'+name+'_'+hash(a.id).slice(0,8),description:description+' · '+a.email,inputSchema:schema,binding,
        classify:args=>{if(!validate(args))return null;
          const argumentDigest=hash(args);
          return {logicalActionKey:name+':'+argumentDigest,operation:{adapterId:id,capability:'email.read',target,argumentDigest,risk:'medium',effect:'read',verified:true,systemBoundary:'permitted',reviewPreview:description+' · '+a.email}};},
        call:async(args,signal,confirm)=>{signal.throwIfAborted();
          if(!live()||!confirm())throw Error('Mailbox scope changed');
          return call(args);}
      });
      const list=make('list','查找收件箱邮件',{type:'object',properties:{query:{type:'string',maxLength:160},unseenOnly:{type:'boolean'},limit:{type:'integer',minimum:1,maximum:20}},additionalProperties:false},
        x=>Object.keys(x).every(k=>['query','unseenOnly','limit'].includes(k))&&(x.query===undefined||typeof x.query==='string'&&x.query.length<=160)&&(x.unseenOnly===undefined||typeof x.unseenOnly==='boolean')&&(x.limit===undefined||Number.isSafeInteger(x.limit)&&Number(x.limit)>=1&&Number(x.limit)<=20),
        async x=>{const r=await this.service.listMessages({account:a.id,folder:'INBOX',query:typeof x.query==='string'?x.query:undefined,unseenOnly:x.unseenOnly===true,limit:Number(x.limit??10)});return {messages:r.messages,total:r.total};});
      const read=make('read','按 UID 读取收件箱邮件',{type:'object',properties:{uid:{type:'integer',minimum:1}},required:['uid'],additionalProperties:false},
        x=>Object.keys(x).length===1&&Number.isSafeInteger(x.uid)&&Number(x.uid)>0,
        async x=>{const r=await this.service.readMessage({account:a.id,folder:'INBOX',uid:Number(x.uid),maxChars:12000});return r.message;});
      return {sourceId:id,target,label:a.label,email:a.email,version,manifest:{id,version,health:'available' as const,tools:[{name:list.name,provides:['email.read']},{name:read.name,provides:['email.read']}]},tools:[list,read],
        poll:async previous=>{if(!live())throw Error('Mailbox identity changed');return this.service.pollInbox(a.id,previous);}};
    });
  }
}

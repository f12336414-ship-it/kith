import {mailAddress} from '../../contracts/mail-mandates.js';
import {createHash} from 'node:crypto';
import type {EmailAccountConfig,EmailInboxCursor,EmailInboxPollResult,EmailPort} from '../../contracts/email-types.js';
import type {GoalManagedAdapterTool} from '../../contracts/goal-execution-provider.js';
import type {McpCapabilityManifest} from '../../contracts/goal-capability-types.js';
const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export interface GoalEmailEntry{sourceId:string;target:string;label:string;email:string;version:string;manifest:McpCapabilityManifest;tools:readonly GoalManagedAdapterTool[];poll(previous?:EmailInboxCursor):Promise<EmailInboxPollResult>}
/** Only configured mailbox identities with existing credentials; no model-selected account, folder or secret. */
export class GoalEmailPool{
  constructor(private readonly accounts:()=>readonly EmailAccountConfig[],private readonly secret:(key:string)=>string|undefined,private readonly service:Pick<EmailPort,'listMessages'|'readMessage'|'pollInbox'|'sendEmail'|'findSentMessage'>){}
  snapshot():GoalEmailEntry[]{
    return this.accounts().filter(a=>a.imapSecure&&!!a.lastVerifiedAt&&!!this.secret(a.secretKey)).slice(0,50).map(a=>{
      const credential=hash(this.secret(a.secretKey)),version=hash([a.id,a.email,a.username,a.imapHost,a.imapPort,a.imapSecure,a.smtpHost,a.smtpPort,a.smtpSecure,credential]),id='email:'+a.id,target='mailbox:'+a.id+':INBOX',binding={id,version};
      const live=()=>this.accounts().some(x=>x.id===a.id&&hash([x.id,x.email,x.username,x.imapHost,x.imapPort,x.imapSecure,x.smtpHost,x.smtpPort,x.smtpSecure,hash(this.secret(x.secretKey))])===version);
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
      const tools=[list,read];
      if(a.smtpSecure&&typeof this.service.sendEmail==='function'){
        const normalize=(x:Readonly<Record<string,unknown>>)=>({to:mailAddress(x.to),subject:String(x.subject??'').replace(/[\r\n]+/g,' ').trim(),text:String(x.text??'').replace(/\r\n/g,'\n').trimEnd()});
        const messageId=(actionId:string)=>'<kith-goal-'+actionId+'@'+a.email.split('@').at(-1)+'>';
        const valid=(x:Readonly<Record<string,unknown>>)=>{try{mailAddress(x.to);return Object.keys(x).length===3&&typeof x.subject==='string'&&x.subject.trim().length>0&&x.subject.length<=300&&typeof x.text==='string'&&x.text.length<=16000&&!!x.text.trim();}catch{return false;}};
        tools.push({name:'email_send_'+hash(a.id).slice(0,8),description:'从已绑定邮箱发送一封纯文本邮件给明确收件人 · '+a.email,inputSchema:{type:'object',properties:{to:{type:'string'},subject:{type:'string',maxLength:300},text:{type:'string',maxLength:16000}},required:['to','subject','text'],additionalProperties:false},binding,
          classify:x=>{if(!valid(x))return null;
            const v=normalize(x),argumentDigest=hash(v);
            return {logicalActionKey:'send:'+argumentDigest,operation:{adapterId:id,capability:'email.send',target:id+':to:'+v.to,argumentDigest,risk:'high',effect:'write',verified:true,systemBoundary:'permitted',reviewPreview:'收件人 '+v.to+'\n主题 '+v.subject+'\n'+v.text.slice(0,10000)}};
          },
          call:async(x,signal,confirm,context)=>{
            if(!context?.actionId||!valid(x)||!live()||!confirm()||signal.aborted)throw Error('Email send scope ended');
            const v=normalize(x),expected=messageId(context.actionId),r=await this.service.sendEmail({account:a.id,to:[v.to],subject:v.subject,text:v.text,messageId:expected});
            return {messageId:r.messageId,expected,accepted:r.accepted,rejected:r.rejected,accountId:r.accountId,from:r.from};
          },
          verifyEffect:async(x,result)=>{
            const r=result as {messageId:string;expected:string;accepted:string[];rejected:string[];accountId:string;from:string},v=normalize(x);
            return r.messageId===r.expected&&r.accountId===a.id&&mailAddress(r.from)===mailAddress(a.email)&&r.accepted?.length===1&&mailAddress(r.accepted[0])===v.to&&r.rejected?.length===0?{state:'confirmed',evidenceRef:'smtp_accepted:'+r.messageId}:{state:'unknown',evidenceRef:'smtp_acceptance_unverified'};
          },
          matchesEffect:op=>op.adapterId===id&&op.capability==='email.send'&&op.target.startsWith(id+':to:'),
          reconcileEffect:async(op,actionId,signal)=>{
            if(!live()||signal.aborted||!this.service.findSentMessage)return {state:'unknown',evidenceRef:'sent_folder_unavailable'};
            const expected=messageId(actionId),sent=await this.service.findSentMessage(a.id,expected);
            if(!sent||signal.aborted||sent.messageId!==expected||sent.to.length!==1||mailAddress(sent.from.match(/^[^<>]*<([^<>]+)>$/)?.[1]??sent.from)!==mailAddress(a.email))return {state:'unknown',evidenceRef:'exact_sent_receipt_unavailable'};
            const v=normalize({to:sent.to[0],subject:sent.subject,text:sent.text});
            return op.target===id+':to:'+v.to&&op.argumentDigest===hash(v)?{state:'confirmed',evidenceRef:'imap_sent_verified:'+expected}:{state:'unknown',evidenceRef:'sent_receipt_mismatch'};
          }});
      }
      return {sourceId:id,target,label:a.label,email:a.email,version,manifest:{id,version,health:'available' as const,tools:tools.map(t=>({name:t.name,provides:[t.name.startsWith('email_send_')?'email.send':'email.read']}))},tools,
        poll:async previous=>{if(!live())throw Error('Mailbox identity changed');return this.service.pollInbox(a.id,previous);}};
    });
  }
}

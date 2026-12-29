import type {EmailProviderId,EmailReadGuard} from '../../contracts/email-types.js';
import type {ImapClientLike,ParsedRawEmail} from './email-client-factory.js';
import {guardImapRead} from './email-read-guard.js';
/** Positive evidence only. Absence in Sent never proves an SMTP action did not happen. */
export async function findExactSentMessage(client:ImapClientLike,provider:EmailProviderId,messageId:string,parse:(source:Buffer)=>Promise<ParsedRawEmail>,guard?:EmailReadGuard){
  if(!/^<kith-goal-[a-f0-9-]{36}@[a-zA-Z0-9.-]+>$/.test(messageId))throw Error('Invalid reconciliation Message-ID');
  const folders=provider==='gmail'?['[Gmail]/Sent Mail']:provider==='outlook'?['Sent Items','Sent']:['Sent','Sent Items','已发送'];
  const fence=guardImapRead(client,guard);
  try{
    fence.check();
    await client.connect();
    for(const folder of folders){
      fence.check();
      let lock;
      try{lock=await client.getMailboxLock(folder,{readOnly:true});}catch{continue;}
      try{
        fence.check();
        const found=await client.search({header:{'Message-ID':messageId}},{uid:true});
        if(!Array.isArray(found)||found.length!==1)continue;
        fence.check();
        const msg=await client.fetchOne(String(found[0]),{uid:true,source:true},{uid:true});
        fence.check();
        if(!msg||!msg.source)continue;
        const parsed=await parse(msg.source);
        fence.check();
        if(parsed.messageId===messageId)return {messageId,from:parsed.from,to:parsed.to,subject:parsed.subject,text:parsed.text};
      }finally{lock.release();}
    }
    return null;
  }finally{await fence.close();}
}

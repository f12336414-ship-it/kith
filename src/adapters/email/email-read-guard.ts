import type {EmailReadGuard} from '../../contracts/email-types.js';
import type {ImapClientLike,SmtpTransportLike} from './email-client-factory.js';
import {closeImapQuietly} from './email-helpers.js';
/** IMAP has no AbortSignal per command. Stop the socket on scope loss; recheck just before each actual read. */
export function guardImapRead(client:ImapClientLike,guard?:EmailReadGuard){
  let denied=false;
  const disconnect=()=>{denied=true;try{client.close();}catch{}};
  const check=()=>{
    let admitted=!denied&&!guard?.signal.aborted;
    try{if(admitted&&guard)admitted=guard.confirm();}catch{admitted=false;}
    if(!admitted){disconnect();throw Error('Mailbox read scope ended');}
  };
  const timer=guard?setInterval(()=>{try{check();}catch{}},100).unref():undefined;
  guard?.signal.addEventListener('abort',disconnect,{once:true});
  return {check,async close(){
    clearInterval(timer);
    guard?.signal.removeEventListener('abort',disconnect);
    if(denied||guard?.signal.aborted){disconnect();return;}
    await closeImapQuietly(client);
  }};
}

/** A dispatch may already be accepted remotely, so cancellation is best effort. */
export function guardSmtpDispatch(transport:SmtpTransportLike,guard?:EmailReadGuard){
  let ended=false;
  const disconnect=()=>{ended=true;try{transport.close();}catch{}};
  const check=()=>{
    if(ended||guard?.signal.aborted||guard&&!guard.confirm()){disconnect();throw Error('Mail send scope ended before dispatch');}
  };
  const timer=guard?setInterval(()=>{try{check();}catch{disconnect();}},100).unref():undefined;
  guard?.signal.addEventListener('abort',disconnect,{once:true});
  return {check,close(){clearInterval(timer);guard?.signal.removeEventListener('abort',disconnect);
    disconnect();}};
}

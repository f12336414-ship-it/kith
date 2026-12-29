import type {GoalTriggerSpec} from '../../contracts/goal-runtime-types.js';
/** Schedule only the cadence stated by the owner, with a documented default daily hour. */
export function ownerGoalTriggers(text:string,now:number,zone:string,sources:readonly {id:string;email:string}[]=[]):readonly GoalTriggerSpec[]{
  const manual:GoalTriggerSpec={id:'manual',kind:'manual',overlap:'skip'};
  const interval=/(?:每隔|每)\s*(\d{1,4})\s*(分钟|小时|天)/.exec(text);
  if(interval){
    const n=Number(interval[1]),unit=interval[2]==='分钟'?60000:interval[2]==='小时'?3600000:86400000,ms=n*unit;
    if(Number.isSafeInteger(ms)&&ms>=60000&&ms<=30*86400000)return [manual,{id:'schedule',kind:'interval',startAt:now+ms,intervalMs:ms,overlap:'skip'}];
  }
  if(/每天|每日|every\s+day|daily/i.test(text)){
    const explicit=/(?:每天|每日)\s*(\d{1,2})(?::|：|点)(\d{1,2})?/.exec(text);
    const h=explicit?Number(explicit[1]):9,m=explicit?.[2]?Number(explicit[2]):0;
    if(h>=0&&h<24&&m>=0&&m<60)return [manual,{id:'schedule',kind:'daily',startAt:now,scheduleLocalTime:String(h).padStart(2,'0')+':'+String(m).padStart(2,'0'),scheduleTimeZone:zone,overlap:'skip'}];
  }
  if(requestsEmailEvent(text)){
    const addresses=new Set((text.toLowerCase().match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/g)??[]).map(s=>s.replace(/\.+$/,'')));
    const named=sources.filter(s=>addresses.has(s.email.toLowerCase()));
    const source=named.length===1?named[0]:addresses.size===0&&sources.length===1?sources[0]:null;
    if(source)return [manual,{id:'incoming-email',kind:'event',eventType:'email.received',sourceId:source.id,overlap:'queue'}];
  }
  // Event sources need a separately verified connector, not an invented source ID.
  return [manual];
}

/** A missing/ambiguous mailbox is not a manual or immediate recurring task. */
export function requestsEmailEvent(text:string){
  return /(?:收到|新到|新来|有新).{0,8}(?:邮件|来信)|(?:new|incoming)\s+(?:email|mail)/i.test(text);
}

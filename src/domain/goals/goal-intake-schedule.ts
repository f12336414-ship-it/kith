import type {GoalTriggerSpec} from '../../contracts/goal-runtime-types.js';
function isNegatedInClause(text:string,index:number):boolean{
  const prefix=text.slice(0,index);
  const boundary=Math.max(prefix.lastIndexOf('，'),prefix.lastIndexOf(','),prefix.lastIndexOf('。'),prefix.lastIndexOf('.'),prefix.lastIndexOf(';'),prefix.lastIndexOf('；'),prefix.lastIndexOf('!'),prefix.lastIndexOf('！'),prefix.lastIndexOf('?'),prefix.lastIndexOf('？'),prefix.lastIndexOf('\n'));
  const clause=prefix.slice(boundary+1);
  return /(?:不要|不用|别再?|不再|不需要|取消|停止|暂停|并非|不是)[^，,。.;；!！?？\n]{0,8}$/.test(clause)
    ||/(?:\b(?:don't|do\s+not|not|no\s+longer|stop|never|without)\b[^,.;!?\n]{0,16})$/i.test(clause);
}
/** Schedule only the cadence stated by the owner, with a documented default daily hour. */
export function ownerGoalTriggers(text:string,now:number,zone:string,sources:readonly {id:string;email:string}[]=[]):readonly GoalTriggerSpec[]{
  const manual:GoalTriggerSpec={id:'manual',kind:'manual',overlap:'skip'};
  for(const interval of text.matchAll(/(?:每隔|每)\s*(\d{1,4})\s*(分钟|小时|天)/g)){
    if(isNegatedInClause(text,interval.index??0))continue;
    const n=Number(interval[1]),unit=interval[2]==='分钟'?60000:interval[2]==='小时'?3600000:86400000,ms=n*unit;
    if(Number.isSafeInteger(ms)&&ms>=60000&&ms<=30*86400000)return [manual,{id:'schedule',kind:'interval',startAt:now+ms,intervalMs:ms,overlap:'skip'}];
  }
  for(const daily of text.matchAll(/每天|每日|every\s+day|daily/gi)){
    const at=daily.index??0;
    if(isNegatedInClause(text,at))continue;
    const explicit=/^(?:每天|每日)\s*(\d{1,2})(?::|：|点)(\d{1,2})?/.exec(text.slice(at));
    const h=explicit?Number(explicit[1]):9,m=explicit?.[2]?Number(explicit[2]):0;
    if(h>=0&&h<24&&m>=0&&m<60)return [manual,{id:'schedule',kind:'daily',startAt:now,scheduleLocalTime:String(h).padStart(2,'0')+':'+String(m).padStart(2,'0'),scheduleTimeZone:zone,overlap:'skip'}];
  }
  if(/(?:收到|新到|新来|有新).{0,8}(?:邮件|来信)|(?:new|incoming)\s+(?:email|mail)/i.test(text)){
    const named=sources.filter(s=>text.toLowerCase().includes(s.email.toLowerCase()));
    const source=named.length===1?named[0]:sources.length===1?sources[0]:null;
    if(source)return [manual,{id:'incoming-email',kind:'event',eventType:'email.received',sourceId:source.id,overlap:'queue'}];
  }
  // Event sources need a separately verified connector, not an invented source ID.
  return [manual];
}

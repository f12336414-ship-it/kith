import type {GoalTriggerSpec} from '../../contracts/goal-runtime-types.js';
export type OwnerScheduleClarificationReason='invalid_time'|'unsupported_cadence'|'ambiguous_time_of_day';
export interface OwnerScheduleParseResult{
  triggers:readonly GoalTriggerSpec[];
  clarificationReason?:OwnerScheduleClarificationReason;
}
function getClauseRange(text:string,index:number,matchLen=0):{start:number;end:number}{
  const prefix=text.slice(0,index);
  const boundary=Math.max(prefix.lastIndexOf('，'),prefix.lastIndexOf(','),prefix.lastIndexOf('。'),prefix.lastIndexOf('.'),prefix.lastIndexOf(';'),prefix.lastIndexOf('；'),prefix.lastIndexOf('!'),prefix.lastIndexOf('！'),prefix.lastIndexOf('?'),prefix.lastIndexOf('？'),prefix.lastIndexOf('\n'));
  const suffix=text.slice(index+matchLen);
  const endMatch=/[，,。.;；!！?？\n]/.exec(suffix);
  return {start:boundary+1,end:endMatch?index+matchLen+endMatch.index:text.length};
}
const TRAILING_STRONG_NEG_RE=/(?:就算了|算了|不用了|不需要了|免了|别跑|不行|取消|停止|暂停)/;
const TRAILING_WEAK_NEG_RE=/^[^，,。.;；!！?？\n]{0,6}(?:不要|不用|不需要)(?:了|啦|吧|呢|跑)?(?=$|[，,。.;；!！?？\n])/;
const EXPLICIT_TIME_PREFIX_RE=/\d{1,2}\s*[:：点时]|[零一二两三四五六七八九十]{1,3}\s*[:：点时]/;
function isNegatedInClause(text:string,index:number,matchLen=0):boolean{
  const {start,end}=getClauseRange(text,index,matchLen);
  const clause=text.slice(start,index);
  if(/(?:不要|不用|别再?|不再|不需要|取消|停止|暂停|并非|不是)[^，,。.;；!！?？\n]{0,8}$/.test(clause))return true;
  if(/(?:\b(?:don't|do\s+not|not|no\s+longer|stop|never|without)\b[^,.;!?\n]{0,16})$/i.test(clause))return true;
  const afterClause=text.slice(index+matchLen,end);
  const strong=TRAILING_STRONG_NEG_RE.exec(afterClause);
  if(strong&&strong.index<=10&&!EXPLICIT_TIME_PREFIX_RE.test(afterClause.slice(0,strong.index)))return true;
  return TRAILING_WEAK_NEG_RE.test(afterClause)&&!EXPLICIT_TIME_PREFIX_RE.test(afterClause);
}
const CN_DIGIT:Record<string,number>={'零':0,'一':1,'二':2,'两':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9};
function parseCnNumber(raw:string):number{
  const s=raw.trim();
  if(!s)return NaN;
  if(/^\d+$/.test(s))return Number(s);
  if(s.startsWith('零')&&s.length>1)return parseCnNumber(s.slice(1));
  const tenIdx=s.indexOf('十');
  if(tenIdx!==-1){
    const tensPart=s.slice(0,tenIdx),onesPart=s.slice(tenIdx+1);
    const tens=tensPart===''?1:(CN_DIGIT[tensPart]??NaN);
    const ones=onesPart===''?0:(CN_DIGIT[onesPart]??NaN);
    return Number.isNaN(tens)||Number.isNaN(ones)?NaN:tens*10+ones;
  }
  return s.length===1?(CN_DIGIT[s]??NaN):NaN;
}
function parseChineseMinutes(raw:string|undefined):number{
  if(!raw)return 0;
  const s=raw.replace(/\s+/g,'');
  if(s==='整')return 0;
  if(s==='半')return 30;
  if(s==='一刻'||s==='1刻')return 15;
  if(s==='三刻'||s==='3刻')return 45;
  return parseCnNumber(s.replace(/分$/,''));
}
function applyTimeOfDayModifier(hour:number,modifier:string|undefined):number{
  if(!Number.isInteger(hour)||hour<0||hour>23)return NaN;
  if(!modifier)return hour;
  if(modifier==='凌晨')return hour===12?0:hour<12?hour:NaN;
  if(modifier==='半夜'||modifier==='午夜')return hour===12?0:hour<=5?hour:NaN;
  if(modifier==='早上'||modifier==='早晨'||modifier==='清晨'||modifier==='上午')return hour<=12?hour:NaN;
  if(modifier==='中午')return hour===12||hour===11?hour:(hour>=1&&hour<=10?hour+12:NaN);
  if(modifier==='下午'||modifier==='午后'||modifier==='傍晚')return hour>=1&&hour<=11?hour+12:(hour>=12&&hour<=23?hour:NaN);
  if(modifier==='晚上'||modifier==='晚间'||modifier==='夜里'||modifier==='夜晚')return hour===12?0:(hour>=5&&hour<=11?hour+12:(hour>=1&&hour<=4?hour:(hour>=13&&hour<=23?hour:NaN)));
  return NaN;
}
const TIME_OF_DAY_RE='(?:早上|早晨|清晨|上午|中午|午后|下午|傍晚|晚间|晚上|夜里|夜晚|半夜|午夜|凌晨)';
const MINUTE_RE='(?:半|三刻|3刻|一刻|1刻|零\\s*\\d(?:\\s*分(?!钟))?|零\\s*[一二三四五六七八九](?:\\s*分(?!钟))?|\\d{1,2}(?:\\s*分(?!钟))?|[零一二三四五六七八九十]{1,3}\\s*分(?!钟)|整)';
const STANDALONE_EXPLICIT_TIME_RE=new RegExp(`(${TIME_OF_DAY_RE})?\\s*(?:的)?\\s*(\\d{1,2}|[零一二两三四五六七八九十]{1,3})\\s*([:：点时])(?:\\s*(${MINUTE_RE}))?`,'g');
const STANDALONE_MODIFIER_RE=new RegExp(TIME_OF_DAY_RE);
const QUANTITY_AFTER_RE=/^\s*(?:时间|建议|问题|心得|意见|要求|原因|理由|思路|说明|总结|内容|事情|东西|变化|区别|不同|改进|不足|体会|感想|想法|工作|事)/;
const QUANTITY_BEFORE_RE=/(?:花|用|有|这|那|几|哪|提|给|列|整理|总结|梳理|说明|写|看|讲|说|分析|汇报)\s*$/;
const UNSUPPORTED_CADENCE_RE=/(?:每周|每星期|每礼拜|每月|每年|每个?工作日|每逢|\bevery\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(?:weekly|monthly)\b)/gi;
const UNSUPPORTED_DATA_NOUN_RE=/^\s*(?:的\s*(?!\s*(?:周[一二三四五六七日天]|星期|礼拜|早上|早晨|清晨|上午|中午|午后|下午|傍晚|晚间|晚上|夜里|夜晚|半夜|午夜|凌晨|\d|[零一二两三四五六七八九十]{1,3}\s*[:：点时]))(?:[\u4e00-\u9fa5A-Za-z0-9]{0,6})(?:数据|报告|周报|月报|年报|报表|统计|汇总|指标|记录|日志|账单|趋势|摘要|总结|结果|内容|情况|信息|列表|清单|新闻|动态|邮件|文章|帖子|视频|评论|订单|销售|业绩|开销|支出|收入|费用|成本|变化|对比|分析|表格|文件|资料|素材|汇报|复盘|工作)|(?:数据|报告|周报|月报|年报|报表|指标|日志|账单|趋势|摘要|总结|清单|订单|业绩|开销|支出|收入|费用|成本))/;
const ONE_TIME_INTENT_RE=/(?:只(?:整理|跑|做|执行)?这一次|仅这一次|这一次)/;
const RECURRING_CADENCE_VERB_RE=/(?:定时|定期|自动|循环|重复|按时|准时|固定)/;
const UNSUPPORTED_SPECIFIC_DAY_RE=/^\s*(?:[一二三四五六七日天末]|\d{1,2}\s*[号日])/;
function isQuantityIdiom(text:string,match:RegExpExecArray):boolean{
  if(match[1]||match[3]===':'||match[3]==='：'||match[4])return false;
  const idx=match.index??0;
  return QUANTITY_AFTER_RE.test(text.slice(idx+match[0].length))||QUANTITY_BEFORE_RE.test(text.slice(0,idx));
}
/** Parse owner-stated schedule cadence and flag invalid, ambiguous, or unsupported requests for clarification. */
export function parseOwnerGoalSchedule(text:string,now:number,zone:string,sources:readonly {id:string;email:string}[]=[]):OwnerScheduleParseResult{
  const manual:GoalTriggerSpec={id:'manual',kind:'manual',overlap:'skip'};
  const hasOneTimeWithoutRecurringVerb=ONE_TIME_INTENT_RE.test(text)&&!RECURRING_CADENCE_VERB_RE.test(text);
  for(const unsupported of text.matchAll(UNSUPPORTED_CADENCE_RE)){
    const idx=unsupported.index??0;
    const len=unsupported[0].length;
    if(isNegatedInClause(text,idx,len))continue;
    const after=text.slice(idx+len);
    if(UNSUPPORTED_DATA_NOUN_RE.test(after))continue;
    if(hasOneTimeWithoutRecurringVerb&&!UNSUPPORTED_SPECIFIC_DAY_RE.test(after))continue;
    return {triggers:[manual],clarificationReason:'unsupported_cadence'};
  }
  for(const interval of text.matchAll(/(?:每隔|每)\s*(\d{1,4})\s*(分钟|小时|天)/g)){
    if(isNegatedInClause(text,interval.index??0,interval[0].length))continue;
    const n=Number(interval[1]),unit=interval[2]==='分钟'?60000:interval[2]==='小时'?3600000:86400000,ms=n*unit;
    if(Number.isSafeInteger(ms)&&ms>=60000&&ms<=30*86400000)return {triggers:[manual,{id:'schedule',kind:'interval',startAt:now+ms,intervalMs:ms,overlap:'skip'}]};
  }
  for(const daily of text.matchAll(/每天|每日|every\s+day|daily/gi)){
    const at=daily.index??0;
    if(isNegatedInClause(text,at,daily[0].length))continue;
    let lastValidTime:string|null=null;
    let hasInvalidTime=false;
    for(const match of text.matchAll(STANDALONE_EXPLICIT_TIME_RE)){
      const idx=match.index??0;
      if(isNegatedInClause(text,idx,match[0].length))continue;
      if(isQuantityIdiom(text,match))continue;
      const rawH=parseCnNumber(match[2]);
      const h=applyTimeOfDayModifier(rawH,match[1]);
      const m=parseChineseMinutes(match[4]);
      if(Number.isInteger(h)&&h>=0&&h<24&&Number.isInteger(m)&&m>=0&&m<60){
        lastValidTime=String(h).padStart(2,'0')+':'+String(m).padStart(2,'0');
      }else{
        hasInvalidTime=true;
      }
    }
    if(hasInvalidTime)return {triggers:[manual],clarificationReason:'invalid_time'};
    if(lastValidTime)return {triggers:[manual,{id:'schedule',kind:'daily',startAt:now,scheduleLocalTime:lastValidTime,scheduleTimeZone:zone,overlap:'skip'}]};
    for(const mod of text.matchAll(new RegExp(STANDALONE_MODIFIER_RE.source,'g'))){
      if(!isNegatedInClause(text,mod.index??0,mod[0].length))return {triggers:[manual],clarificationReason:'ambiguous_time_of_day'};
    }
    return {triggers:[manual,{id:'schedule',kind:'daily',startAt:now,scheduleLocalTime:'09:00',scheduleTimeZone:zone,overlap:'skip'}]};
  }
  if(/(?:收到|新到|新来|有新).{0,8}(?:邮件|来信)|(?:new|incoming)\s+(?:email|mail)/i.test(text)){
    const named=sources.filter(s=>text.toLowerCase().includes(s.email.toLowerCase()));
    const source=named.length===1?named[0]:sources.length===1?sources[0]:null;
    if(source)return {triggers:[manual,{id:'incoming-email',kind:'event',eventType:'email.received',sourceId:source.id,overlap:'queue'}]};
  }
  return {triggers:[manual]};
}
/** Schedule only the cadence stated by the owner, with a documented default daily hour. */
export function ownerGoalTriggers(text:string,now:number,zone:string,sources:readonly {id:string;email:string}[]=[]):readonly GoalTriggerSpec[]{
  return parseOwnerGoalSchedule(text,now,zone,sources).triggers;
}

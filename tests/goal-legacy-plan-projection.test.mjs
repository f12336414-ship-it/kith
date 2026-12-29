import test from 'node:test';
import assert from 'node:assert/strict';
import {legacyPlanMarkup,legacyReviewBlock} from '../web/goal-legacy-plans.js';
import {scheduleText} from '../web/goal-user-panels.js';

test('old trigger records distinguish mapped, inactive, untranslated and unknown without certifying execution',()=>{
  const data={sourceTable:'workstreams',unmappedTriggerCount:1,metadata:{triggerCoverage:[
    {id:'daily',disposition:'mapped',reason:'daily',details:{name:'Daily',schedule_local_time:'10:00',schedule_time_zone:'Asia/Shanghai'}},
    {id:'paused',disposition:'inactive',reason:'originally_disabled',details:{event_type:'old.event'}},
    {id:'raw-event',disposition:'untranslated',reason:'event_source_filter_and_cursor_unverified',details:{event_type:'<script>unsafe name</script>'}}]}};
  const html=legacyPlanMarkup(data);
  assert.match(html,/10:00（Asia\/Shanghai）/);assert.match(html,/原已停用，未启用/);assert.match(html,/未转换：事件来源、筛选条件和读取位置尚未核实/);
  assert.ok(html.includes('&lt;script&gt;'));assert.doesNotMatch(html,/<script>/);assert.match(html,/当前授权或执行回执/);
  assert.match(legacyReviewBlock(data),/1 条/);assert.equal(legacyReviewBlock({...data,unmappedTriggerCount:0}),'');
  for(const unknown of [null,undefined]){assert.match(legacyReviewBlock({...data,unmappedTriggerCount:unknown}),/没有完整/);assert.match(legacyPlanMarkup({...data,unmappedTriggerCount:unknown}),/没有完整/);}
  assert.equal(legacyReviewBlock({sourceTable:'missions',unmappedTriggerCount:null}),'');
  assert.equal(legacyReviewBlock(undefined),'');assert.equal(legacyPlanMarkup({metadata:null}),'');
});
test('a migrated fallback manual trigger does not misdescribe the original schedule; reviewed non-legacy manual Goals stay manual',()=>{
  const g={kind:'recurring',legacy:true,state:'paused',requiredCapabilities:['capability.unresolved'],triggerSpec:[{kind:'manual'}]};
  assert.match(scheduleText(g),/暂无已核实的自动触发/);assert.doesNotMatch(scheduleText(g),/手动触发/);
  assert.match(scheduleText({...g,triggerSpec:[{kind:'daily',scheduleLocalTime:'09:00',scheduleTimeZone:'Asia/Shanghai'}]}),/原计划：每天 09:00.*目标暂停/);
  assert.equal(scheduleText({...g,legacy:false}),'手动触发');
});

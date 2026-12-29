import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {parseOwnerGoalSchedule} from '../dist/domain/goals/goal-intake-schedule.js';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalMainChat} from '../dist/runtime/goal-main-chat.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';

test('P1-1 excludes non-clock Chinese quantity idioms when no modifier or colon is present',()=>{
  const r1=parseOwnerGoalSchedule('每天花一点时间整理周报',1000,'Asia/Shanghai');
  assert.equal(r1.clarificationReason,undefined);
  assert.equal(r1.triggers[1].scheduleLocalTime,'09:00');

  const r2=parseOwnerGoalSchedule('每天给我三点建议并总结两点心得',1000,'Asia/Shanghai');
  assert.equal(r2.clarificationReason,undefined);
  assert.equal(r2.triggers[1].scheduleLocalTime,'09:00');

  const r3=parseOwnerGoalSchedule('每天整理周报，写一点内容，晚上八点发我',1000,'Asia/Shanghai');
  assert.equal(r3.clarificationReason,undefined);
  assert.equal(r3.triggers[1].scheduleLocalTime,'20:00');

  const r4=parseOwnerGoalSchedule('每天20:00整理几点问题',1000,'Asia/Shanghai');
  assert.equal(r4.clarificationReason,undefined);
  assert.equal(r4.triggers[1].scheduleLocalTime,'20:00');
});

test('P1-1 skips negated times, picks last valid non-negated time, and flags only non-negated invalid time',()=>{
  const revised=parseOwnerGoalSchedule('每天整理周报，不要在8点跑，改到20:00',1000,'Asia/Shanghai');
  assert.equal(revised.clarificationReason,undefined);
  assert.equal(revised.triggers[1].scheduleLocalTime,'20:00');

  const negatedInvalid=parseOwnerGoalSchedule('不要在25:70跑，每天20:00整理周报',1000,'Asia/Shanghai');
  assert.equal(negatedInvalid.clarificationReason,undefined);
  assert.equal(negatedInvalid.triggers[1].scheduleLocalTime,'20:00');

  const invalid=parseOwnerGoalSchedule('每天25:70整理周报',1000,'Asia/Shanghai');
  assert.equal(invalid.clarificationReason,'invalid_time');
  assert.deepEqual(invalid.triggers.map(t=>t.kind),['manual']);

  const laterInvalid=parseOwnerGoalSchedule('每天8点跑，改到25:70',1000,'Asia/Shanghai');
  assert.equal(laterInvalid.clarificationReason,'invalid_time');
  assert.deepEqual(laterInvalid.triggers.map(t=>t.kind),['manual']);
});

test('P1-1 scopes ambiguous_time_of_day to the same clause as the non-negated daily match',()=>{
  const r1=parseOwnerGoalSchedule('每天检查状态，不要每天晚上跑',1000,'Asia/Shanghai');
  assert.equal(r1.clarificationReason,undefined);
  assert.equal(r1.triggers[1].scheduleLocalTime,'09:00');

  const r2=parseOwnerGoalSchedule('每天晚上检查状态',1000,'Asia/Shanghai');
  assert.equal(r2.clarificationReason,'ambiguous_time_of_day');
  assert.deepEqual(r2.triggers.map(t=>t.kind),['manual']);

  const r3=parseOwnerGoalSchedule('每天整理三点问题，早上提醒',1000,'Asia/Shanghai');
  assert.equal(r3.clarificationReason,'ambiguous_time_of_day');
  assert.deepEqual(r3.triggers.map(t=>t.kind),['manual']);

  const postNeg1=parseOwnerGoalSchedule('每天不要9点，改到20:00',1000,'Asia/Shanghai');
  assert.equal(postNeg1.clarificationReason,undefined);
  assert.equal(postNeg1.triggers[1].scheduleLocalTime,'20:00');

  const postNeg2=parseOwnerGoalSchedule('每天8点不要，改为晚上9点',1000,'Asia/Shanghai');
  assert.equal(postNeg2.clarificationReason,undefined);
  assert.equal(postNeg2.triggers[1].scheduleLocalTime,'21:00');

  const postNeg3=parseOwnerGoalSchedule('每天不要三点意见，20:00发',1000,'Asia/Shanghai');
  assert.equal(postNeg3.clarificationReason,undefined);
  assert.equal(postNeg3.triggers[1].scheduleLocalTime,'20:00');
});

test('P1-1 does not reject weekly/monthly data nouns or explicit one-time intent, still rejects genuine recurring',()=>{
  const dataNoun=parseOwnerGoalSchedule('整理每周的销售数据',1000,'Asia/Shanghai');
  assert.equal(dataNoun.clarificationReason,undefined);
  assert.deepEqual(dataNoun.triggers.map(t=>t.kind),['manual']);

  const dailyWithWeeklyData=parseOwnerGoalSchedule('每天晚上8点整理每周的销售数据',1000,'Asia/Shanghai');
  assert.equal(dailyWithWeeklyData.clarificationReason,undefined);
  assert.equal(dailyWithWeeklyData.triggers[1].scheduleLocalTime,'20:00');

  const directWeeklyData=parseOwnerGoalSchedule('每天自动整理每周数据',1000,'Asia/Shanghai');
  assert.equal(directWeeklyData.clarificationReason,undefined);
  assert.equal(directWeeklyData.triggers[1].scheduleLocalTime,'09:00');

  const weeklyAction=parseOwnerGoalSchedule('每周整理数据',1000,'Asia/Shanghai');
  assert.equal(weeklyAction.clarificationReason,'unsupported_cadence');

  const oneTime=parseOwnerGoalSchedule('每周汇总报表，只整理这一次',1000,'Asia/Shanghai');
  assert.equal(oneTime.clarificationReason,undefined);
  assert.deepEqual(oneTime.triggers.map(t=>t.kind),['manual']);

  const oneTimeOnly=parseOwnerGoalSchedule('每月统计账单，仅这一次',1000,'Asia/Shanghai');
  assert.equal(oneTimeOnly.clarificationReason,undefined);
  assert.deepEqual(oneTimeOnly.triggers.map(t=>t.kind),['manual']);

  for(const recurring of ['每年跑一次','每月跑一次','每周跑一次','每月统计账单，执行一次']){
    assert.equal(parseOwnerGoalSchedule(recurring,1000,'Asia/Shanghai').clarificationReason,'unsupported_cadence',recurring);
  }

  const genuineRecurring=parseOwnerGoalSchedule('每周一早上8点整理周报',1000,'Asia/Shanghai');
  assert.equal(genuineRecurring.clarificationReason,'unsupported_cadence');

  const weeklyTimeOfDay=parseOwnerGoalSchedule('每周的早上8点整理周报',1000,'Asia/Shanghai');
  assert.equal(weeklyTimeOfDay.clarificationReason,'unsupported_cadence');

  const weeklyTimedRunOnce=parseOwnerGoalSchedule('每周一早上8点跑一次',1000,'Asia/Shanghai');
  assert.equal(weeklyTimedRunOnce.clarificationReason,'unsupported_cadence');

  const weeklyWithRecurringVerb=parseOwnerGoalSchedule('每周定时跑一次报表',1000,'Asia/Shanghai');
  assert.equal(weeklyWithRecurringVerb.clarificationReason,'unsupported_cadence');
});

test('P1-1 maps 晚上1-4点 to 01:00-04:00 instead of afternoon 13:00-16:00',()=>{
  assert.equal(parseOwnerGoalSchedule('每天晚上两点总结',1000,'Asia/Shanghai').triggers[1].scheduleLocalTime,'02:00');
  assert.equal(parseOwnerGoalSchedule('每天晚上八点总结',1000,'Asia/Shanghai').triggers[1].scheduleLocalTime,'20:00');
});

test('P2-1 SqliteGoalChat.getRequestState reports lifecycle states and GoalMainChat.ask fast-fails when cancelled',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask);
  const kernel=new GoalKernel(port);
  const chat=new SqliteGoalChat(db);

  assert.equal(chat.getRequestState('missing'),null);
  assert.ok(chat.submit('cancel-before','你好',1000));
  assert.equal(chat.getRequestState('cancel-before'),'queued');
  assert.equal(chat.cancelQueued('cancel-before'),true);
  assert.equal(chat.getRequestState('cancel-before'),'cancelled');

  const main=new GoalMainChat({
    chat,port,createGoal:g=>kernel.createGoal(g),
    canModel:()=>false,
    knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>1000,
    model:()=>{throw Error('model should not be called');},
  });
  t.after(()=>main.dispose());

  // Already cancelled before ask() starts -> immediate failure.
  const t0=Date.now();
  await assert.rejects(()=>main.ask('cancel-before','你好',60_000),/request cancelled/);
  assert.ok(Date.now()-t0<500,`expected <500ms, got ${Date.now()-t0}ms`);

  // Cancelled while ask() is polling -> fast-fails in <500ms instead of waiting 60s.
  const t1=Date.now();
  const askPromise=main.ask('cancel-during','你好',60_000);
  setTimeout(()=>{assert.equal(chat.cancelQueued('cancel-during'),true);},50);
  await assert.rejects(()=>askPromise,/request cancelled/);
  assert.ok(Date.now()-t1<500,`expected <500ms, got ${Date.now()-t1}ms`);
});

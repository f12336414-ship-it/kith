import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ownerGoalTriggers} from '../dist/domain/goals/goal-intake-schedule.js';
test('natural recurring cadence is determined by owner words; never invent an event source',()=>{
  const interval=ownerGoalTriggers('每隔30分钟监控一次',1000,'Asia/Shanghai');
  assert.equal(interval[1].intervalMs,1800000);assert.equal(interval[1].startAt,1801000);
  const daily=ownerGoalTriggers('每天8:30检查',1000,'Asia/Shanghai');
  assert.equal(daily[1].scheduleLocalTime,'08:30');assert.equal(daily[1].scheduleTimeZone,'Asia/Shanghai');
  assert.equal(ownerGoalTriggers('每日查看',1000,'Asia/Shanghai')[1].scheduleLocalTime,'09:00');
  assert.equal(ownerGoalTriggers('收到邮件时通知我',1000,'Asia/Shanghai').length,1);
});

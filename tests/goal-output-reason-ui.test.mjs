import test from 'node:test';
import assert from 'node:assert/strict';
import {goalReasonText} from '../web/goal-user-panels.js';
test('Goal result blockers distinguish missing artifacts, invalid return format, connectivity and budget',()=>{
  assert.match(goalReasonText('declared_output_uncommitted'),/成果没有完整保存.+不会重复执行/);
  assert.match(goalReasonText('goal_verifier_output_invalid'),/验收模型已回复.+返回格式无效/);
  assert.match(goalReasonText('goal_plan_output_invalid'),/规划模型已回复.+没有开始执行/);
  assert.match(goalReasonText('goal_worker_output_invalid'),/成果格式无效/);
  assert.equal(goalReasonText('goal_provider_unavailable'),'等待模型执行环境恢复');
  assert.equal(goalReasonText('goal_budget_exhausted'),'目标预算已达上限');
  assert.equal(goalReasonText(undefined),'');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {groupGoals,goalProgressText,canRetryPlanStep} from '../web/goal-overview.js';

test('goal overview nests finite plans only under their real workstream parent, never a duplicate goal',()=>{
  const rows=[{id:'w1',kind:'workstream',status:'active'},{id:'w2',kind:'workstream',status:'archived'},
    {id:'m1',kind:'mission',parentGoalId:'w1',status:'active'},{id:'m2',kind:'mission',parentGoalId:'w2',status:'active'},
    {id:'m3',kind:'mission',parentGoalId:'no-longer-exists',status:'done'},
    {id:'m4',kind:'mission',status:'failed'}];
  const grouped=groupGoals(rows);
  assert.deepEqual(grouped.active.map(x=>x.id),['w1','w2','m4']);
  assert.deepEqual(grouped.ended.map(x=>x.id),['m3']);
  assert.deepEqual(grouped.children.get('w1').map(x=>x.id),['m1']);
  assert.deepEqual(grouped.children.get('w2').map(x=>x.id),['m2']);
});

test('goal progress cannot invent a completion denominator or claim business acceptance from receipts',()=>{
  assert.match(goalProgressText({kind:'workstream',progress:{completed:3,total:100}}),/3 条完成回执/);
  assert.doesNotMatch(goalProgressText({kind:'workstream',progress:{completed:3,total:100}}),/3\/100|百分比/);
  assert.match(goalProgressText({kind:'mission',progress:{completed:1,total:3}}),/1\/3 步.*不代表业务结果已验收/);
  assert.match(goalProgressText({kind:'mission',progress:{completed:0,total:0}}),/尚无完成回执/);
  assert.match(goalProgressText({kind:'workstream'}),/尚无可核对/);
});

test('manual retry never unlocks a node whose prerequisites remain unverified',()=>{
  const mission={status:'active'};
  const node={status:'failed',dependsOn:['input']};
  assert.equal(canRetryPlanStep(mission,node,[{nodeKey:'input',status:'needs_review'}]),false);
  assert.equal(canRetryPlanStep(mission,node,[{nodeKey:'input',status:'done'}]),true);
  assert.equal(canRetryPlanStep({status:'cancelled'},node,[{nodeKey:'input',status:'done'}]),false);
});

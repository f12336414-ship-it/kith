import assert from 'node:assert/strict';
import test from 'node:test';
import { auditGoalPolicy } from '../dist/runtime/permissions/permission-audit.js';

test('Goal policy audit reports actual restrictions and supported capability, not expansion suggestions', () => {
  const audit=auditGoalPolicy([]);
  assert.equal(audit.mode,'goal');
  assert.equal(audit.oneOffOnly,true);
  assert.equal(audit.activeRestrictions,0);
  assert.deepEqual(audit.goalCapabilities,['mail.send']);
  assert.equal(audit.observedDecisions,0);
  assert.ok(!Object.hasOwn(audit,'allowAll')&&!Object.hasOwn(audit,'persistentAllowRules'));
});
test('Prior audit records do not become persistent authorizations',()=>{
  const rows=[{rule:'publish',decision:'allow',source:'全部放行'},{rule:'sandbox',decision:'allow',source:'本任务授权'}];
  const rules=[{id:'owner-stop',scopeKey:'global',actionKey:'publish',effect:'forbid',sourceText:'verified owner'}];
  const audit=auditGoalPolicy(rules,{recent:()=>rows});
  assert.equal(audit.activeRestrictions,1);
  assert.equal(audit.observedDecisions,2);
  assert.ok(!Object.hasOwn(audit,'suggestions')&&!Object.hasOwn(audit,'persistentAllowRules'));
});

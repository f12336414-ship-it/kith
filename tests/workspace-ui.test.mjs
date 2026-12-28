import test from 'node:test';
import assert from 'node:assert/strict';
import {workerPortrait} from '../web/worker-avatar.js';
import {timelineStatus,verificationText} from '../web/task-timeline.js';

test('AI portrait is a local stable illustration keyed to profile ID, never injected identity text',()=>{
  const a=workerPortrait('worker-a','lg'),b=workerPortrait('worker-a','sm');
  assert.equal(a.match(/<svg[\s\S]*<\/svg>/)[0],b.match(/<svg[\s\S]*<\/svg>/)[0]);
  assert.match(a,/aria-hidden="true"/);
  assert.match(a,/<svg/);
  assert.doesNotMatch(workerPortrait('<img src=https://outside.example onerror=alert(1)>'),/outside\.example|onerror|<img/);
  assert.notEqual(a,workerPortrait('worker-b','lg'));
});

test('timeline status and verification never imply business completion from a receipt or unknown code',()=>{
  assert.equal(timelineStatus('done'),'已结束');
  assert.equal(timelineStatus('unknown-legacy-status'),'状态待核实');
  assert.match(verificationText.receipt_only,/不代表外部业务结果已经验收/);
  assert.match(verificationText.needs_review,/不会把未知结果当作成功/);
});

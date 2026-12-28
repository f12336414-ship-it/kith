import test from 'node:test';
import assert from 'node:assert/strict';
import {workerPortrait} from '../web/worker-avatar.js';
import {timelineStatus,verificationText} from '../web/task-timeline.js';
import {officeState,officeStation} from '../web/worker-office.js';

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


test('office stations distinguish capacity, active assignments, unavailable and unknown using only real data',()=>{
  const w={id:'worker-x',name:'Mira',role:'资料整理',state:'available',maxConcurrency:3,activeCount:2,runs:[{title:'实际任务 <确认>'},{title:'另一个实际任务'}]};
  assert.deepEqual(officeState(w),{status:'可分配',active:true,count:2,state:'available'});
  const html=officeStation(w,0,true);
  assert.match(html,/aria-pressed="true"/);assert.match(html,/实际任务 &lt;确认&gt;/);assert.match(html,/\+ 1 项/);
  assert.doesNotMatch(html,/<确认>/);assert.match(html,/class="office-desk-art"/);
  assert.match(officeStation({...w,activeCount:0,runs:[]},0,false),/aria-pressed="false"/);
  assert.doesNotMatch(officeStation({...w,activeCount:0,runs:[]},0,false),/office-active-caption/);
  assert.equal(officeState({...w,state:'disabled',activeCount:2}).active,true,'disabled profiles can still drain assigned tasks');
  assert.deepEqual(officeState({state:'unexpected'}),{status:'状态待确认',active:false,count:null,state:'unknown'});
});

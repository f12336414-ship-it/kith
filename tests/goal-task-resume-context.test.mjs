import {test} from 'node:test';
import assert from 'node:assert/strict';
import {visibleTaskReceipts} from '../dist/runtime/goal-task-resume-context.js';
test('prior verified reads remain historical, exact-scope and risk filtered after authorization changes',()=>{
  const base={id:'r1',attempt:1,capability:'browser.read',bindingId:'browser',bindingVersion:'v1',target:'https://x.com/home',argumentDigest:'a'.repeat(64),risk:'low',observedAt:1,content:'actual previous read'};
  const root={id:'root',goalId:'g',goalRevision:1,revision:2,validFrom:0,validUntil:1000,revokedAt:null,rules:[{id:'r',capability:'browser.read',target:'https://x.com/home',maxRisk:'low',mode:'automatic'}]};
  const result=visibleTaskReceipts([base,{...base,id:'r2',target:'https://x.com/other'},{...base,id:'r3',risk:'high'}],['browser.read'],root,20);
  assert.deepEqual(result.map(r=>r.id),['r1']);assert.equal(result[0].observedAt,1);assert.equal(result[0].content,'actual previous read');
  assert.deepEqual(visibleTaskReceipts([base],['browser.read'],{...root,revokedAt:10},20),[]);
  assert.deepEqual(visibleTaskReceipts([base],['browser.read'],{...root,rules:[...root.rules,{...root.rules[0],id:'deny',mode:'deny'}]},20),[]);
  assert.deepEqual(visibleTaskReceipts([base],['email.read'],root,20),[]);
});

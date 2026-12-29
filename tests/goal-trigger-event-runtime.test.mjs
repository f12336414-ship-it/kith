import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createGoalRuntimeHost} from '../dist/wiring/goal-runtime-host.js';
test('a scoped event trigger cannot poll another mailbox merely because its Goal root also authorizes that mailbox', {timeout:5000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'kith-trigger-event-scope-'));
  const now=Date.now(),pin={connectionId:'fixture',version:1,name:'fixture',model:'fixed',source:'worker'},polled=[];
  const box=id=>({sourceId:'email:'+id,target:'mailbox:'+id+':INBOX',label:id,email:id+'@example.test',version:'v1',manifest:{id:'email:'+id,version:'v1',health:'available',tools:[]},tools:[],poll:async(_p,guard)=>{
    assert.ok(guard.confirm());polled.push(id);return {baseline:true,cursor:{mailboxId:id,uidValidity:'1',throughUid:1},messages:[]};
  }});
  const boxes=[box('a'),box('b')],scope={objective:'only inbox a',acceptance:['read a'],requiredCapabilities:['email.read'],authorizationTargets:[{capability:'email.read',target:boxes[0].target}]};
  const host=createGoalRuntimeHost({workspace:root,now:()=>now,model:()=>({pin,catalogRevision:1,capacity:2}),openModel:()=>{throw Error('unexpected model use');},emailPool:()=>boxes});
  t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true});});
  host.kernel.createGoal({id:'g',kind:'recurring',title:'two inbox fixture',objective:'watch reviewed inboxes',acceptance:['proof'],constraints:[],authorizationRef:'r',requiredCapabilities:['email.read'],triggerSpec:boxes.map((b,i)=>({id:'event'+i,kind:'event',eventType:'email.received',sourceId:b.sourceId,overlap:'queue',scope}))});
  assert.ok(host.authority.installOwnerAuthorization({id:'r',goalId:'g',goalRevision:1,revision:1,validFrom:0,validUntil:now+60000,revokedAt:null,rules:boxes.map((b,i)=>({id:'mail'+i,capability:'email.read',target:b.target,maxRisk:'medium',mode:'automatic'}))}));
  host.start();
  await new Promise(r=>setTimeout(r,180));
  assert.deepEqual(polled,['a']);assert.equal(host.port.listOccurrences(10).length,0);
});

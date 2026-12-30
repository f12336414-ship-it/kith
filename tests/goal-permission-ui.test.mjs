import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {draftMailGoal,mailMandateSummary} from '../web/mail-mandates.js';
import {approvalCards} from '../web/approval-cards.js';

test('goal intake only proposes explicitly mentioned email addresses, never invents a supported capability',()=>{
  assert.deepEqual(draftMailGoal('帮我看招聘信息'),{goal:'帮我看招聘信息',explicitSend:false,recipients:[]});
  assert.equal(draftMailGoal('分析招聘信息 a@example.test').explicitSend,false);
  assert.deepEqual(draftMailGoal('给 first@example.test 发邮件').recipients,['first@example.test']);
  assert.equal(draftMailGoal('给 first@example.test 发邮件').explicitSend,true);
  assert.equal(draftMailGoal('以后先别给 first@example.test 发邮件').explicitSend,false);
  assert.equal(draftMailGoal('停止发送邮件').stopHint,true);
});
test('review card exposes all boundaries, safely escapes free-text goal, and once-only approvals have no rule selectors',()=>{
  const card=mailMandateSummary({goal:'<img src=x>',sender:'sender@example.test',recipients:['to@example.test'],
    weekdays:[1],startMinute:480,endMinute:600,timeZone:'UTC',dailyLimit:2,expiresAt:'2030-01-01T08:00:00Z',scopeId:'main',softCriteria:['检查内容']});
  assert.doesNotMatch(card,/<img/);assert.match(card,/每封先给我确认/);assert.match(card,/抄送、密送和回复地址/);
  const approval=approvalCards([{id:'a',taskId:'t',title:'<img src=x>',toolName:'send',explanation:{reusable:true,rule:'mail'}}]);
  assert.doesNotMatch(approval,/data-grant|data-rule-link|<img/);assert.match(approval,/仅同意本次/);
  for(const file of ['approval-settings.js','permission-editor.js'])assert.equal(fs.existsSync(new URL('../web/'+file,import.meta.url)),false);
});

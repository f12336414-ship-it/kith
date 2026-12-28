import test from 'node:test';
import assert from 'node:assert/strict';
import {buildTaskBoardViews} from '../web/goal-overview.js';

test('task board keeps independently real plans once and execution rows separately, prioritizes review over stale execution',()=>{
  const fixture=[
    {id:'ws:long',scopeId:'ws:long',kind:'workstream',title:'Long term',status:'active',updatedAt:'2026-01-01',progress:{completed:0,total:1}},
    {id:'mission',scopeId:'ws:long',parentGoalId:'ws:long',kind:'mission',title:'Review plan',status:'paused',
      current:{taskId:'step',status:'needs_review'},pendingDecision:'Review required',updatedAt:'2026-01-02'},
    {id:'ws:pending',scopeId:'ws:pending',kind:'workstream',title:'Pending decision',status:'active',current:{taskId:'doing',status:'running'},pendingDecision:'Check prior evidence'},
  ];
  const runs=[
    {id:'step',kind:'temp-worker',scopeId:'temp:step',status:'done',capabilityCeiling:{missionId:'mission'},updatedAt:'2026-01-02'},
    {id:'doing',kind:'workstream-step',scopeId:'ws:pending',status:'running',workerAssignment:{workerId:'w',workerName:'Worker'}},
    {id:'single',kind:'agent-job',scopeId:'main',title:'Independent',status:'queued'},
  ];
  const {temporary,recurring,runs:executions}=buildTaskBoardViews(fixture,runs);
  const rows=[...temporary,...recurring];
  assert.equal(rows.length,4);
  assert.deepEqual(temporary.map(r=>r.id),['mission','run:single']);
  assert.deepEqual(recurring.map(r=>r.id),['ws:pending','ws:long']);
  assert.equal(rows.find(r=>r.id==='mission').group,'review');
  assert.equal(rows.find(r=>r.id==='ws:long').group,'recurring');
  assert.equal(rows.find(r=>r.id==='ws:pending').group,'decision');
  assert.equal(rows.find(r=>r.id==='ws:pending').state,'running');
  assert.equal(rows.find(r=>r.id==='ws:pending').worker.id,'w');
  assert.equal(rows.find(r=>r.id==='run:single').group,'queued');
  assert.equal(executions.length,3);
  assert.equal(executions.find(r=>r.id==='run:doing').trigger,'长期任务');
  assert.equal(executions.find(r=>r.id==='run:step').trigger,'临时任务');
  assert.equal(executions.find(r=>r.id==='run:single').trigger,'独立任务');
});


test('existing X and CSDN workstreams remain discoverable as recurring tasks, not duplicated by each run',()=>{
  const goals=[
    {id:'ws:x',scopeId:'ws:x',kind:'workstream',title:'刷 X',status:'active',triggers:[{kind:'schedule',label:'每天 09:00',status:'active',nextAt:'2026-12-29T01:00:00Z'}]},
    {id:'ws:csdn',scopeId:'ws:csdn',kind:'workstream',title:'CSDN 发布',status:'paused',triggers:[{kind:'event',label:'comment.notification',status:'registered'}]},
    {id:'finite',kind:'mission',scopeId:'ws:csdn',parentGoalId:'ws:csdn',title:'单次文章整理',status:'active',progress:{completed:1,total:2}},
  ];
  const runs=[{id:'x1',kind:'workstream-step',scopeId:'ws:x',status:'done'},
    {id:'x2',kind:'workstream-step',scopeId:'ws:x',status:'queued'},
    {id:'s',kind:'sandbox',scopeId:'main',status:'done'},
    {id:'x-child',kind:'temp-worker',scopeId:'temp:x-child',parentTaskId:'x1',status:'done'},
    {id:'monitor',kind:'system-sandbox',scopeId:'ws:csdn',status:'done'}];
  const board=buildTaskBoardViews(goals,runs);
  assert.deepEqual(board.recurring.map(r=>r.id),['ws:x','ws:csdn']);
  assert.deepEqual(board.temporary.map(r=>r.id),['finite']);
  assert.equal(board.temporary[0].trigger,'1/2 步完成');
  assert.match(board.recurring[0].search,/09:00/);
  assert.equal(board.recurring[0].trigger,'定时');
  assert.equal(board.recurring[1].trigger,'事件');
  assert.equal(board.recurring[1].schedule,'');
  assert.equal(board.runs.length,4);
  assert.equal(board.runs.find(r=>r.id==='run:x-child').trigger,'子任务执行');
  assert.equal(board.runs.find(r=>r.id==='run:monitor').trigger,'沙箱执行');
  assert.equal(buildTaskBoardViews(goals,runs,true).runs.length,5);
  assert.equal(buildTaskBoardViews(goals,runs,true).temporary.length,1);
});

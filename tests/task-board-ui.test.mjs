import test from 'node:test';
import assert from 'node:assert/strict';
import {buildTaskBoard} from '../web/goal-overview.js';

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
  const rows=buildTaskBoard(fixture,runs);
  assert.equal(rows.length,4);
  assert.equal(rows.find(r=>r.id==='mission').group,'review');
  assert.equal(rows.find(r=>r.id==='ws:long').group,'recurring');
  assert.equal(rows.find(r=>r.id==='ws:pending').group,'decision');
  assert.equal(rows.find(r=>r.id==='ws:pending').state,'running');
  assert.equal(rows.find(r=>r.id==='ws:pending').worker.id,'w');
  assert.equal(rows.find(r=>r.id==='run:single').group,'queued');
  assert.equal(buildTaskBoard(fixture,runs,'runs').length,3);
});

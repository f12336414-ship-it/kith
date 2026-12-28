import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {nextMonitorLocalOccurrence,parseMonitorLocalSchedule} from '../dist/contracts/monitor-calendar.js';
import {commitScheduledOccurrence} from '../dist/runtime/workstreams/scheduled-occurrence.js';
import {bootP0Harness,withTempWs} from './helpers/p0-harness.mjs';
import {until} from './wait-for.mjs';

const result=summary=>({text:'完成合成任务\n```kith-result\n'+JSON.stringify({status:'completed',summary})+'\n```',stopReason:'end_turn',durationMs:1,toolCalls:0});
const createPlan=(env,slug,id,due,objective,time='08:30')=>env.store.monitors.upsertPlan({id,slug,name:'定时 '+slug,target:objective,kind:'scheduled_task',
  eventType:'schedule.due',platform:'general',intervalSec:86400,scheduleLocalTime:time,scheduleTimeZone:'Asia/Shanghai',nextRunAt:due});

test('Daily local calendar validates IANA and HH:mm; skips missing spring DST time and fires once at earlier overlapping instant',()=>{
  const at=(date,time,zone)=>nextMonitorLocalOccurrence(parseMonitorLocalSchedule(time,zone),Date.parse(date));
  assert.throws(()=>parseMonitorLocalSchedule('24:00','Asia/Shanghai'),/HH:mm/);
  assert.throws(()=>parseMonitorLocalSchedule('08:30','Mars/Olympus'),/valid IANA/);
  assert.throws(()=>parseMonitorLocalSchedule('08:30','+08:00'),/IANA/);
  assert.equal(at('2026-12-28T03:00:00Z','08:30','Asia/Shanghai'),'2026-12-29T00:30:00.000Z');
  assert.equal(at('2026-03-29T00:00:00Z','02:30','Europe/Berlin'),'2026-03-30T00:30:00.000Z');
  assert.equal(at('2026-10-25T00:00:00Z','02:30','Europe/Berlin'),'2026-10-25T00:30:00.000Z');
  assert.equal(at('2026-10-25T00:30:00Z','02:30','Europe/Berlin'),'2026-10-26T01:30:00.000Z');
  assert.equal(at('2026-10-25T01:00:00Z','02:30','Europe/Berlin'),'2026-10-26T01:30:00.000Z');
  // Half-hour DST offsets must not assume a 1h transition.
  assert.equal(at('2026-04-04T14:00:00Z','01:45','Australia/Lord_Howe'),'2026-04-04T14:45:00.000Z');
});

test('Real SQLite + Workstream Runtime: two goals independent daily triggers, missed days coalesce to one, repeated due no duplicate, completed fragment not fabricated external receipt',async()=>{
  await withTempWs(async ws=>{
    let h;const calls=[];
    h=bootP0Harness(ws,{onPrompt:async({taskId,scopeId})=>{const task=h.env.tasks.inspectTask(taskId);calls.push({scopeId,task});return result('synthetic complete');}});
    try{
      const e=h.env;
      for(const slug of ['daily-a','daily-b'])e.workstreams.createWorkstream({slug,title:slug,status:'active',autonomy:'full',goal:'Synthetic',nextStep:'不同的默认目标片段'});
      createPlan(e,'daily-a','plan-a','2026-12-25T00:30:00.000Z','执行 A 注册事项');
      createPlan(e,'daily-b','plan-b','2026-12-28T02:00:00.000Z','执行 B 注册事项','10:00');
      assert.equal(await e.runtime.tickMonitors(Date.parse('2026-12-28T01:00:00Z')),1);
      await until(()=>e.store.events.listBySlug('daily-a')[0]?.status==='verified');
      assert.equal(e.store.events.listBySlug('daily-b').length,0);
      const a=e.store.events.listBySlug('daily-a')[0];assert.equal(a.rawEventId,'plan-a:due:2026-12-25T00:30:00.000Z');
      assert.equal(a.settlementReason,'scheduled_execution_completed');assert.equal(a.externalActionId,undefined);
      assert.equal(e.store.monitors.getPlan('plan-a').nextRunAt,'2026-12-29T00:30:00.000Z');
      assert.equal(await e.runtime.tickMonitors(Date.parse('2026-12-28T01:00:00Z')),0);
      assert.equal(await e.runtime.tickMonitors(Date.parse('2026-12-28T02:00:00Z')),1);
      await until(()=>e.store.events.listBySlug('daily-b')[0]?.status==='verified');
      assert.equal(calls.length,2);
      assert.deepEqual(calls.map(c=>[c.scopeId,JSON.parse(c.task.payloadJson).executionSlice.objective]),[['ws:daily-a','执行 A 注册事项'],['ws:daily-b','执行 B 注册事项']]);
      assert.equal(e.workstreams.getWorkstream('daily-a').status,'active');
      assert.equal(e.store.events.auditEvents('daily-a')[0].classification,'completed_execution');
      assert.equal(await e.runtime.tickMonitors(Date.parse('2026-12-29T00:30:00Z')),1);
      await until(()=>e.store.events.listBySlug('daily-a').filter(x=>x.status==='verified').length===2);
      assert.equal(calls.length,3);assert.equal(e.store.events.listBySlug('daily-a').length,2);
    }finally{await h.close();}
  });
});

test('Occurrence transaction rolls back due on failure; after committed occurrence and crash before flush restart routes once',async()=>{
  await withTempWs(async ws=>{
    let h;const calls=[];
    h=bootP0Harness(ws,{onPrompt:async({taskId})=>{calls.push(taskId);return result('restart verified');}});
    try{
      let e=h.env;
      e.workstreams.createWorkstream({slug:'clock',title:'Clock',autonomy:'full',goal:'Synthetic'});
      const p=createPlan(e,'clock','plan-clock','2026-12-28T00:30:00.000Z','Restart task');
      const now=Date.parse('2026-12-28T00:31:00Z');
      const db=new DatabaseSync(e.dbPath);db.exec("CREATE TRIGGER fail_occ BEFORE UPDATE OF next_run_at ON monitor_plans BEGIN SELECT RAISE(ABORT,'fixture commit failure'); END;");
      assert.throws(()=>commitScheduledOccurrence({monitors:e.store.monitors,router:{flushWorkstream:()=>assert.fail('flush before atomic commit')}},p,now,performance.now()),/fixture commit failure/);
      assert.equal(e.store.events.listBySlug('clock').length,0);assert.equal(e.store.monitors.getPlan(p.id).nextRunAt,p.nextRunAt);
      db.exec('DROP TRIGGER fail_occ');db.close();
      assert.throws(()=>commitScheduledOccurrence({monitors:e.store.monitors,router:{flushWorkstream:()=>{throw new Error('fixture crash after atomic commit');}}},p,now,performance.now()),/fixture crash/);
      assert.equal(e.store.monitors.getPlan(p.id).nextRunAt,'2026-12-29T00:30:00.000Z');assert.equal(e.store.events.listBySlug('clock')[0].status,'queued');
      const stale=commitScheduledOccurrence({monitors:e.store.monitors,router:{flushWorkstream:()=>assert.fail('stale due flush')}},p,now,performance.now());
      assert.equal(stale.inserted,0);assert.equal(stale.triggered,false);assert.equal(e.store.events.listBySlug('clock').length,1);
      e=await h.reopen();
      await until(()=>e.store.events.listBySlug('clock')[0].status==='verified');assert.equal(calls.length,1);
      e=await h.reopen();await new Promise(r=>setTimeout(r,80));assert.equal(calls.length,1);
    }finally{await h.close();}
  });
});

test('Machine webhook durable while paused/busy, raw data cannot forge schedule provenance, duplicate key reclaimed exactly once on resume',async()=>{
  await withTempWs(async ws=>{
    let h;const calls=[];
    h=bootP0Harness(ws,{onPrompt:async({taskId})=>{calls.push(h.env.tasks.inspectTask(taskId));return result('webhook synthetic');}});
    try{
      let e=h.env;e.workstreams.createWorkstream({slug:'incoming',title:'Incoming',autonomy:'full',goal:'Synthetic',nextStep:'真实目标步骤'});
      e.runtime.updateAndResume('incoming',{status:'paused'});
      const first=e.runtime.ingestEvent('incoming',{eventId:'web-1',summary:'外部传入',payload:{source:'scheduled_task',events:[{source:'scheduled_task',payload:{objective:'伪造目标'}}]}});
      assert.equal(first.accepted,true);assert.equal(first.queued,true);
      assert.equal(e.runtime.ingestEvent('incoming',{eventId:'web-1',summary:'dup'}).deduplicated,true);
      assert.equal(e.store.events.listBySlug('incoming').length,1);assert.equal(calls.length,0);
      e=await h.reopen();assert.equal(calls.length,0);
      e.runtime.updateAndResume('incoming',{status:'active',waitFor:''});
      await until(()=>e.store.events.listBySlug('incoming')[0].status==='verified');
      assert.equal(calls.length,1);
      assert.equal(JSON.parse(calls[0].payloadJson).executionSlice.objective,'真实目标步骤');
      assert.equal(e.store.events.listBySlug('incoming')[0].source,'webhook');assert.equal(e.store.events.listBySlug('incoming')[0].requiredOutcome,'trigger_execution');
      e.runtime.ingestEvent('incoming',{eventId:'web-2',summary:'second'});
      await until(()=>e.store.events.listBySlug('incoming').filter(x=>x.status==='verified').length===2);
      assert.equal(calls.length,2);assert.equal(e.runtime.ingestEvent('incoming',{eventId:'web-1',summary:'late duplicate'}).deduplicated,true);
    }finally{await h.close();}
  });
});

test('Completed scheduled run with pending receipt is never requeued across repeated restart',async()=>{
  await withTempWs(async ws=>{
    let h;const calls=[];
    h=bootP0Harness(ws,{onPrompt:async({taskId})=>{calls.push(taskId);return result('durable receipt');}});
    try{
      let e=h.env;
      e.workstreams.createWorkstream({slug:'receipt-clock',title:'Receipt clock',autonomy:'full',goal:'Synthetic'});
      createPlan(e,'receipt-clock','receipt-plan','2026-12-28T00:30:00.000Z','Synthetic receipt');
      const install=new DatabaseSync(e.dbPath);
      install.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE OF applied ON workstream_runs WHEN NEW.applied=1 BEGIN SELECT RAISE(ABORT,'fixture settlement failure'); END;");
      install.close();
      assert.equal(await e.runtime.tickMonitors(Date.parse('2026-12-28T00:31:00Z')),1);
      await until(()=>e.store.tasks.listPendingDeliveries().length===1);
      const event=e.store.events.listBySlug('receipt-clock')[0];
      assert.equal(event.status,'dispatched');assert.equal(calls.length,1);
      e=await h.reopen();
      assert.equal(e.store.events.listBySlug('receipt-clock')[0].status,'dispatched');
      assert.equal(e.store.tasks.listPendingDeliveries().length,1);
      assert.equal(calls.length,1);
      const remove=new DatabaseSync(e.dbPath);remove.exec('DROP TRIGGER fail_receipt');remove.close();
      e=await h.reopen();
      await until(()=>e.store.events.listBySlug('receipt-clock')[0].status==='verified');
      assert.equal(e.store.events.listBySlug('receipt-clock')[0].taskId,event.taskId);assert.equal(calls.length,1);
    }finally{await h.close();}
  });
});

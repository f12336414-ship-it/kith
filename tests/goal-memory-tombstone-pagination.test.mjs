import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {SqliteGoalMemory} from '../dist/adapters/storage/sqlite-goal-memory.js';
import {GoalMemoryBridge} from '../dist/runtime/goal-memory-bridge.js';
import {GoalMemoryOwner} from '../dist/runtime/goal-memory-owner.js';

function seedMessages(chat,count){
  const ids=[];
  for(let i=1;i<=count;i++){
    const m=chat.submit('r-'+String(i).padStart(4,'0'),'消息-'+i,1000+i);
    ids.push(m.id);
  }
  return ids;
}

test('trackedSourceEventIds supports full scan and (limit, offset) pagination without a 500-item cap',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const chat=new SqliteGoalChat(db);
  const store=new SqliteGoalMemory(db);
  seedMessages(chat,650);

  const all=store.trackedSourceEventIds();
  assert.equal(all.length,650);
  const over500=store.trackedSourceEventIds(600);
  assert.equal(over500.length,600);
  assert.deepEqual(over500,all.slice(0,600));

  const page1=store.trackedSourceEventIds(500,0);
  const page2=store.trackedSourceEventIds(500,500);
  assert.equal(page1.length,500);
  assert.equal(page2.length,150);
  assert.deepEqual([...page1,...page2],all);
  assert.deepEqual(store.trackedSourceEventIds(0),[]);
  assert.deepEqual(store.trackedSourceEventIds(undefined,640),all.slice(640));
});

test('rebind() chunks 650+ tracked IDs into batches of 500 and catches tombstone #600 in chunk 2',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const chat=new SqliteGoalChat(db);
  const store=new SqliteGoalMemory(db);
  const msgIds=seedMessages(chat,650);
  const allSids=store.trackedSourceEventIds();
  assert.equal(allSids.length,650);

  const chunk1Tombstone=allSids[99];
  const chunk2Tombstone=allSids[599];
  const boundarySid=allSids[500];
  const tombstonedSet=new Set([chunk1Tombstone,chunk2Tombstone]);
  const checkBatchSizes=[];
  const checkedIds=new Set();
  const synced=new Set();

  const client={
    health:async()=>({ok:true,datasetId:'ds',epoch:1,generationId:'gen-2',committedSeq:0}),
    checkEvents:async req=>{
      checkBatchSizes.push(req.sourceEventIds.length);
      for(const id of req.sourceEventIds)checkedIds.add(id);
      return {
        datasetId:'ds',epoch:1,generationId:'gen-2',committedSeq:0,
        present:[],
        missing:req.sourceEventIds.filter(id=>!tombstonedSet.has(id)),
        tombstoned:req.sourceEventIds.filter(id=>tombstonedSet.has(id)),
      };
    },
    listChanges:async()=>({datasetId:'ds',epoch:1,generationId:'gen-2',committedSeq:0,changes:[]}),
    syncEvents:async req=>{
      for(const ev of req.events)synced.add(ev.sourceEventId);
      return {
        ok:true,datasetId:'ds',epoch:1,generationId:'gen-2',committedSeq:0,
        results:req.events.map(ev=>({sourceEventId:ev.sourceEventId,status:'inserted',eventId:'ev-'+ev.sourceEventId})),
      };
    },
  };

  const conn={identity:'ep',sourceId:'kith',client,signal:AbortSignal.timeout(5000)};
  const owner=new GoalMemoryOwner(store,()=>conn,()=>2000);
  const bridge=new GoalMemoryBridge(store,()=>conn,()=>2000);

  const res=await owner.rebind('gen-2');
  assert.equal(res.state,'confirmed');
  assert.deepEqual(checkBatchSizes,[500,150]);
  assert.equal(checkedIds.size,650);
  assert.ok(checkedIds.has(boundarySid),'recording chunk 1 tombstone must not skip boundary item #500');
  assert.equal(store.health().counts.forgotten,2);
  assert.equal(msgIds.length,650);

  // Drain pending sync batches; neither tombstoned message should be re-synced.
  for(let i=0;i<50;i++){
    if(!store.pending(3000).length)break;
    await bridge.sync();
  }
  assert.equal(synced.has(chunk1Tombstone),false);
  assert.equal(synced.has(chunk2Tombstone),false);
  assert.equal(synced.size,648);
});

test('rebind() scans 2,200+ change-feed entries (>10 pages), passes lineage, and blocks event_deleted at seq 2,150',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const chat=new SqliteGoalChat(db);
  const store=new SqliteGoalMemory(db);
  const msgIds=seedMessages(chat,30);
  const targetSid='goal-chat:'+msgIds[14];
  const targetRemoteId='ev-'+targetSid;

  const totalChanges=2200;
  const changes=Array.from({length:totalChanges},(_,idx)=>{
    const seq=idx+1;
    if(seq===2150){
      return {ownerId:'o',seq,targetKind:'event',targetId:targetRemoteId,revision:null,operation:'event_deleted',tombstoneKeyHash:null,recordedAt:new Date(2500).toISOString()};
    }
    return {ownerId:'o',seq,targetKind:'event',targetId:'ev-other-'+seq,revision:null,operation:'event_created',tombstoneKeyHash:null,recordedAt:new Date(1000+seq).toISOString()};
  });

  const lineageSeen=[];
  const cursorsSeen=[];
  const synced=new Set();
  const client={
    health:async()=>({ok:true,datasetId:'ds-x',epoch:2,generationId:'gen-9',committedSeq:totalChanges}),
    checkEvents:async req=>({datasetId:'ds-x',epoch:2,generationId:'gen-9',committedSeq:totalChanges,present:[],missing:req.sourceEventIds,tombstoned:[]}),
    listChanges:async(afterSeq,limit,_auth,lin)=>{
      cursorsSeen.push(afterSeq);
      lineageSeen.push(lin);
      return {
        datasetId:'ds-x',epoch:2,generationId:'gen-9',committedSeq:totalChanges,
        changes:changes.filter(c=>c.seq>afterSeq).slice(0,limit),
      };
    },
    syncEvents:async req=>{
      for(const ev of req.events)synced.add(ev.sourceEventId);
      return {
        ok:true,datasetId:'ds-x',epoch:2,generationId:'gen-9',committedSeq:totalChanges,
        results:req.events.map(ev=>({sourceEventId:ev.sourceEventId,status:'inserted',eventId:'ev-'+ev.sourceEventId})),
      };
    },
  };

  // Seed remote_event_id mapping on the target message so event_deleted matches it.
  const conn={identity:'ep',sourceId:'kith',client,signal:AbortSignal.timeout(5000)};
  const bridge=new GoalMemoryBridge(store,()=>conn,()=>2000);
  store.bind('ep',{datasetId:'ds-x',epoch:2,generationId:'gen-9'});
  store.settle(
    [{sourceEventId:targetSid,kind:'chat.user',actor:'user',body:'x',occurredAt:new Date(1000).toISOString()}],
    {ok:true,datasetId:'ds-x',epoch:2,generationId:'gen-9',committedSeq:1,results:[{sourceEventId:targetSid,status:'inserted',eventId:targetRemoteId}]},
    2000,
  );

  const owner=new GoalMemoryOwner(store,()=>conn,()=>2000);
  const res=await owner.rebind('gen-9');
  assert.equal(res.state,'confirmed');
  assert.ok(cursorsSeen.length>10,`expected >10 pages, got ${cursorsSeen.length}`);
  assert.equal(cursorsSeen[0],0);
  assert.equal(cursorsSeen[10],2000);
  assert.ok(lineageSeen.every(l=>l?.datasetId==='ds-x'&&l.epoch===2&&l.generationId==='gen-9'));
  assert.equal(store.health().counts.forgotten,1);

  for(let i=0;i<5;i++){
    if(!store.pending(3000).length)break;
    await bridge.sync();
  }
  assert.equal(synced.has(targetSid),false);
  assert.equal(synced.size,29);
});

test('bridge.sync() pulls >10 pages of remote changes in one tick and persists cursor per page',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const chat=new SqliteGoalChat(db);
  const store=new SqliteGoalMemory(db);
  const msgIds=seedMessages(chat,5);
  const targetSid='goal-chat:'+msgIds[2];
  const targetRemoteId='ev-'+targetSid;
  store.bind('ep',{datasetId:'ds',epoch:1,generationId:'g1'});
  store.settle(
    [{sourceEventId:targetSid,kind:'chat.user',actor:'user',body:'x',occurredAt:new Date(1000).toISOString()}],
    {ok:true,datasetId:'ds',epoch:1,generationId:'g1',committedSeq:1,results:[{sourceEventId:targetSid,status:'inserted',eventId:targetRemoteId}]},
    2000,
  );

  const totalChanges=2350;
  const changes=Array.from({length:totalChanges},(_,idx)=>{
    const seq=idx+1;
    if(seq===2310){
      return {ownerId:'o',seq,targetKind:'event',targetId:targetRemoteId,revision:null,operation:'event_tombstoned',tombstoneKeyHash:null,recordedAt:new Date(2500).toISOString()};
    }
    return {ownerId:'o',seq,targetKind:'event',targetId:'ev-x-'+seq,revision:null,operation:'event_created',tombstoneKeyHash:null,recordedAt:new Date(1000+seq).toISOString()};
  });

  const pagesRequested=[];
  const client={
    health:async()=>({ok:true,datasetId:'ds',epoch:1,generationId:'g1',committedSeq:totalChanges}),
    listChanges:async(afterSeq,limit)=>{
      pagesRequested.push(afterSeq);
      assert.equal(store.changeCursor(),afterSeq,'cursor must be persisted before requesting next page');
      return {
        datasetId:'ds',epoch:1,generationId:'g1',committedSeq:totalChanges,
        changes:changes.filter(c=>c.seq>afterSeq).slice(0,limit),
      };
    },
    syncEvents:async req=>({
      ok:true,datasetId:'ds',epoch:1,generationId:'g1',committedSeq:totalChanges,
      results:req.events.map(ev=>({sourceEventId:ev.sourceEventId,status:'inserted',eventId:'ev-'+ev.sourceEventId})),
    }),
  };

  const conn={identity:'ep',sourceId:'kith',client,signal:AbortSignal.timeout(5000)};
  const bridge=new GoalMemoryBridge(store,()=>conn,()=>3000);
  await bridge.sync();
  assert.equal(pagesRequested.length,12);
  assert.equal(store.changeCursor(),totalChanges);
  assert.equal(store.health().counts.forgotten,1);
});

test('bridge.sync() caps each tick at 100 pages and continues cleanly from persisted cursor on next tick',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const chat=new SqliteGoalChat(db);
  const store=new SqliteGoalMemory(db);
  const msgIds=seedMessages(chat,2);
  const targetSid='goal-chat:'+msgIds[0];
  const targetRemoteId='ev-'+targetSid;
  store.bind('ep',{datasetId:'ds',epoch:1,generationId:'g1'});
  store.settle(
    [{sourceEventId:targetSid,kind:'chat.user',actor:'user',body:'x',occurredAt:new Date(1000).toISOString()}],
    {ok:true,datasetId:'ds',epoch:1,generationId:'g1',committedSeq:1,results:[{sourceEventId:targetSid,status:'inserted',eventId:targetRemoteId}]},
    2000,
  );

  const totalChanges=20250;
  const tickCursors=[];
  const client={
    health:async()=>({ok:true,datasetId:'ds',epoch:1,generationId:'g1',committedSeq:totalChanges}),
    listChanges:async(afterSeq,limit)=>{
      tickCursors.push(afterSeq);
      assert.equal(store.changeCursor(),afterSeq);
      const count=Math.max(0,Math.min(limit,totalChanges-afterSeq));
      const changes=Array.from({length:count},(_,i)=>{
        const seq=afterSeq+i+1;
        return {
          ownerId:'o',seq,targetKind:'event',
          targetId:seq===20210?targetRemoteId:'ev-y-'+seq,
          revision:null,operation:seq===20210?'event_deleted':'event_created',
          tombstoneKeyHash:null,recordedAt:new Date(1000+seq).toISOString(),
        };
      });
      return {datasetId:'ds',epoch:1,generationId:'g1',committedSeq:totalChanges,changes};
    },
    syncEvents:async req=>({
      ok:true,datasetId:'ds',epoch:1,generationId:'g1',committedSeq:totalChanges,
      results:req.events.map(ev=>({sourceEventId:ev.sourceEventId,status:'inserted',eventId:'ev-'+ev.sourceEventId})),
    }),
  };

  const conn={identity:'ep',sourceId:'kith',client,signal:AbortSignal.timeout(5000)};
  const bridge=new GoalMemoryBridge(store,()=>conn,()=>3000);
  await bridge.sync();
  assert.equal(tickCursors.length,100);
  assert.equal(store.changeCursor(),20000);
  assert.equal(store.health().counts.forgotten??0,0);

  tickCursors.length=0;
  await bridge.sync();
  assert.deepEqual(tickCursors,[20000,20200]);
  assert.equal(store.changeCursor(),totalChanges);
  assert.equal(store.health().counts.forgotten,1);
});

test('bridge.sync() breaks cleanly when a full change page makes no cursor progress',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  new SqliteGoalChat(db);
  const store=new SqliteGoalMemory(db);
  store.bind('ep',{datasetId:'ds',epoch:1,generationId:'g1'});
  store.setChangeCursor(500);
  let calls=0;
  const stalePage=Array.from({length:200},(_,idx)=>({
    ownerId:'o',seq:idx+1,targetKind:'event',targetId:'ev-'+idx,revision:null,operation:'event_created',tombstoneKeyHash:null,recordedAt:new Date(1000).toISOString(),
  }));
  const client={
    health:async()=>({ok:true,datasetId:'ds',epoch:1,generationId:'g1',committedSeq:500}),
    listChanges:async()=>{
      calls++;
      return {datasetId:'ds',epoch:1,generationId:'g1',committedSeq:500,changes:stalePage};
    },
  };
  const conn={identity:'ep',sourceId:'kith',client,signal:AbortSignal.timeout(5000)};
  const bridge=new GoalMemoryBridge(store,()=>conn,()=>3000);
  await bridge.sync();
  assert.equal(calls,1);
  assert.equal(store.changeCursor(),500);
});

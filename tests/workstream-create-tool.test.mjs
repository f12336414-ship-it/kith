import test from 'node:test';
import assert from 'node:assert/strict';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';

test('workstream creation is coordinator-only and defaults to draft, never silently enables full autonomy', async () => {
  const writes=[];let blocked=false;
  const handlers=createInternalToolHandlers({
    workstreams:{createWorkstream(input){writes.push(input);return input;}},
    isVerifiedCoordinatorTurn:()=>true,checkCoordinatorPolicy:()=>blocked?{decision:'deny',reason:'fixture deny'}:null,
  });
  const tool=createInternalToolSpecs(handlers).find(s=>s.name==='kith_workstream_create');
  const input={slug:'x-ops',title:'X 运营',platforms:['x'],goal:'整理热点'};
  const ctx={lane:'chat'};
  assert.equal(tool.lane,'chat');
  await assert.rejects(tool.execute(input,{lane:'task',taskId:'t'}),/Coordinator chat/);
  await assert.rejects(handlers.createWorkstream(input,{lane:'task',taskId:'t'}),/协调/);
  await assert.rejects(tool.execute({...input,goal:' '},ctx),/目标/);
  await assert.rejects(tool.execute({...input,autonomy:'full'},ctx),/管理台/);
  blocked=true;await assert.rejects(tool.execute(input,ctx),/fixture deny/);blocked=false;
  assert.deepEqual(await tool.execute(input,ctx),{...input,autonomy:'draft'});
  assert.equal(writes.length,1);
});

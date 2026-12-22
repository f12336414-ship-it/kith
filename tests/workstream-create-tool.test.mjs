import test from 'node:test';
import assert from 'node:assert/strict';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';

test('workstream creation requires a gated task and defaults to draft', async () => {
  const writes = [];
  const handlers = createInternalToolHandlers({
    workstreams: { createWorkstream(input) { writes.push(input); return input; } },
  });
  const tool = runtime => createInternalToolSpecs(handlers, runtime).find(s => s.name === 'kith_workstream_create');
  const input = { slug: 'x-ops', title: 'X 运营', platforms: ['x'], goal: '整理热点' };
  const ctx = { lane: 'task', taskId: 't' };
  await assert.rejects(tool().execute(input, { lane: 'chat' }), /Task required/);
  await assert.rejects(tool().execute(input, ctx), /approval gate/);
  const gated = tool({ workspaceDir: process.cwd(), run(id, name, args, execute) {
    assert.equal(id, 't');
    assert.equal(name, 'kith_workstream_create');
    return execute(new AbortController().signal);
  } });
  await assert.rejects(gated.execute({ ...input, goal: ' ' }, ctx), /目标/);
  assert.deepEqual(await gated.execute(input, ctx), { ...input, autonomy: 'draft' });
  assert.equal(writes.length, 1);
});

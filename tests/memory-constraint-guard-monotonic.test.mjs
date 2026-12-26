import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';

const banPublish = {
  constraintId: 'cst_1',
  sourceEventId: 'evt_1',
  originWorkId: 'main',
  appliesTo: 'global',
  actionKey: 'publish',
  actionCategory: 'publish',
  polarity: 'forbid',
  enforcement: 'forbid',
  excludedScopes: [],
  summary: '禁止发布',
  status: 'active',
  version: 1,
  seq: 20,
  occurredAt: '2026-01-01T00:00:00.000Z',
};

test('MemoryConstraintGuard drops late snapshots with lower committedSeq', () => {
  const guard = new MemoryConstraintGuard();
  guard.update([banPublish], 20);
  assert.equal(guard.getCommittedSeq(), 20);
  assert.equal(
    guard.checkAction({ rule: 'publish', toolName: 'publish', scopeId: 'ws:csdn-ops', platform: 'csdn' })?.decision,
    'deny',
  );

  // Stale empty snapshot at seq 19 must be ignored completely.
  guard.update([], 19);
  assert.equal(guard.getCommittedSeq(), 20);
  assert.equal(
    guard.checkAction({ rule: 'publish', toolName: 'publish', scopeId: 'ws:csdn-ops', platform: 'csdn' })?.decision,
    'deny',
  );

  // Newer empty snapshot at seq 21 may legally lift constraints.
  guard.update([], 21);
  assert.equal(guard.getCommittedSeq(), 21);
  assert.equal(
    guard.checkAction({ rule: 'publish', toolName: 'publish', scopeId: 'ws:csdn-ops', platform: 'csdn' }),
    null,
  );
});

test('MemoryConstraintGuard fails safe to ask on high-impact actions when initial refresh fails', async () => {
  const guard = new MemoryConstraintGuard({
    fetchActive: async () => { throw new Error('daemon unreachable'); },
    defaultRefreshTimeoutMs: 50,
  });
  await guard.refresh();
  const verdict = guard.checkAction({ rule: 'publish', toolName: 'publish', scopeId: 'ws:csdn-ops', platform: 'csdn' });
  assert.equal(verdict?.decision, 'ask');
  assert.equal(guard.checkAction({ rule: 'read', toolName: 'read_file', scopeId: 'ws:csdn-ops' }), null);
});

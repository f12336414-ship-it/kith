import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryLocalConstraintRepo } from '../dist/runtime/memory/local-constraint-store.js';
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

test('MemoryConstraintGuard tracks monotonic diagnostic snapshots without letting remote constraints alter execution verdicts', () => {
  const guard = new MemoryConstraintGuard();
  guard.update([banPublish], 20);
  assert.equal(guard.getCommittedSeq(), 20);
  assert.equal(guard.list().length, 1);
  assert.equal(
    guard.checkAction({ rule: 'publish', toolName: 'publish', scopeId: 'ws:csdn-ops', platform: 'csdn' }),
    null,
    'remote Memory constraints must never alter Kith execution verdicts',
  );

  // Stale empty snapshot at seq 19 must be ignored in diagnostic metadata.
  guard.update([], 19);
  assert.equal(guard.getCommittedSeq(), 20);
  assert.equal(guard.list().length, 1);

  // Newer empty snapshot at seq 21 updates diagnostic metadata cleanly.
  guard.update([], 21);
  assert.equal(guard.getCommittedSeq(), 21);
  assert.equal(guard.list().length, 0);
});

test('MemoryConstraintGuard keeps local execution authority active even when remote refresh fails', async () => {
  const localRepo = new InMemoryLocalConstraintRepo();
  localRepo.upsert({ scopeKey: 'ws:csdn-ops', actionKey: 'publish', effect: 'forbid', sourceText: '本地禁止 CSDN 发布' });

  const guard = new MemoryConstraintGuard({
    localConstraints: localRepo,
    fetchActive: async () => { throw new Error('daemon unreachable'); },
    defaultRefreshTimeoutMs: 50,
  });
  await guard.refresh();

  const localVerdict = guard.checkAction({ rule: 'publish', toolName: 'publish', scopeId: 'ws:csdn-ops', platform: 'csdn' });
  assert.equal(localVerdict?.decision, 'deny');
  assert.equal(localVerdict?.source, 'local');

  // Unconstrained scopes are not altered by remote refresh failure.
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'publish', scopeId: 'ws:x-ops', platform: 'x' }), null);
  assert.equal(guard.checkAction({ rule: 'read', toolName: 'read_file', scopeId: 'ws:csdn-ops' }), null);
});

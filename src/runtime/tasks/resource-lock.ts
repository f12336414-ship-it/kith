import type { ResourceLockRepo } from '../../contracts/ports.js';
import type { LockAcquireResult, ResourceLockRecord } from '../../contracts/runtime-types.js';

export class ResourceLockManager {
  private readonly leases = new Map<string, { keys: string[]; ttlMs: number }>();

  constructor(
    private readonly repo: ResourceLockRepo,
    private readonly defaultTtlMs = 120_000
  ) {}

  get renewalIntervalMs(): number {
    return Math.max(1, Math.min(10_000, Math.floor(this.defaultTtlMs / 3)));
  }

  normalizeKeys(keys: string[]): string[] {
    return [...new Set(keys.map((k) => k.trim()).filter(Boolean))].sort();
  }

  acquire(taskId: string, keys: string[], ttlMs = this.defaultTtlMs): LockAcquireResult {
    const sorted = this.normalizeKeys(keys);
    if (!sorted.length) return { acquired: true };
    for (const [ownerTaskId, lease] of this.leases) {
      if (ownerTaskId === taskId) continue;
      const resourceKey = sorted.find((key) => lease.keys.includes(key));
      if (resourceKey) return { acquired: false, blockedBy: { resourceKey, ownerTaskId } };
    }
    const result = this.repo.acquireBatch(taskId, sorted, ttlMs);
    if (result.acquired) this.leases.set(taskId, { keys: sorted, ttlMs });
    return result;
  }

  renewHeld(): void {
    for (const [taskId, lease] of this.leases) {
      const count = this.repo.renewTaskLocks(taskId, lease.ttlMs);
      if (count < lease.keys.length) {
        // A delayed heartbeat can race with expiry cleanup. Restore only an unclaimed set.
        const result = this.repo.acquireBatch(taskId, lease.keys, lease.ttlMs);
        if (!result.acquired) throw new Error('Resource ownership changed for ' + taskId);
      }
    }
  }

  releaseAll(taskId: string): number {
    this.leases.delete(taskId);
    return this.repo.releaseTaskLocks(taskId);
  }

  releaseOrphaned(): number {
    const owners = new Set(this.repo.listActive().map((l) => l.ownerTaskId));
    let released = 0;
    for (const ownerTaskId of owners) {
      if (!this.leases.has(ownerTaskId)) released += this.repo.releaseTaskLocks(ownerTaskId);
    }
    return released;
  }

  retryDelayMs(blockedKeys: ReadonlySet<string>): number {
    if (!blockedKeys.size) return Infinity;
    const expirations = this.listActive()
      .filter(lock => blockedKeys.has(lock.resourceKey))
      .map(lock => Date.parse(lock.leaseExpiresAt))
      .filter(Number.isFinite);
    return expirations.length ? Math.max(40, Math.min(...expirations) - Date.now()) : 40;
  }

  listActive(): ResourceLockRecord[] {
    return this.repo.listActive();
  }
}

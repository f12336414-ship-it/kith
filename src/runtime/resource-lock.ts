import type { ResourceLockRepo } from '../contracts/ports.js';
import type { LockAcquireResult, ResourceLockRecord } from '../contracts/runtime-types.js';

export class ResourceLockManager {
  constructor(
    private readonly repo: ResourceLockRepo,
    private readonly defaultTtlMs = 120_000
  ) {}

  normalizeKeys(keys: string[]): string[] {
    return [...new Set(keys.map((k) => k.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }

  acquire(taskId: string, keys: string[], ttlMs = this.defaultTtlMs): LockAcquireResult {
    const sorted = this.normalizeKeys(keys);
    return this.repo.acquireBatch(taskId, sorted, ttlMs);
  }

  renew(taskId: string, ttlMs = this.defaultTtlMs): number {
    return this.repo.renewTaskLocks(taskId, ttlMs);
  }

  releaseAll(taskId: string): number {
    return this.repo.releaseTaskLocks(taskId);
  }

  listActive(): ResourceLockRecord[] {
    return this.repo.listActive();
  }
}

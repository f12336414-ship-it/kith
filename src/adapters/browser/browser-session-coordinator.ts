import type {
  BrowserLockPort,
  BrowserSessionCoordinatorPort,
  HumanBrowserLease,
} from '../../contracts/web-ports.js';
import { beginCdpTabLease } from './cdp-profile.js';

interface HumanLeaseEntry {
  ownerId: string;
  cdpKey: string;
  lockOwner: string;
  lockAcquired: boolean;
  pinnedTargets: Set<string>;
  released: boolean;
}

function normalizeCdpKey(cdpUrl: string): string {
  return cdpUrl.trim().replace(/\/+$/, '');
}

/**
 * Single owner coordinating task tab leases and human login/inspector leases
 * across browser profiles so concurrent work cannot close active human tabs.
 */
export class BrowserSessionCoordinator implements BrowserSessionCoordinatorPort {
  private readonly humanLeases = new Map<string, Set<HumanLeaseEntry>>();
  private readonly lockHolders = new Set<HumanLeaseEntry>();
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private readonly locks?: BrowserLockPort;
  private readonly onLockReleased?: () => void;

  constructor(opts?: { locks?: BrowserLockPort; onLockReleased?: () => void }) {
    this.locks = opts?.locks;
    this.onLockReleased = opts?.onLockReleased;
  }

  acquireHumanLease(input: {
    ownerId: string;
    cdpUrl: string;
    profileName?: string;
    skipLock?: boolean;
    targetId?: string;
  }): HumanBrowserLease {
    const cdpKey = normalizeCdpKey(input.cdpUrl);
    const lockOwner = `human:${input.ownerId}`;
    const lockKey = `browser:${input.profileName?.trim() || 'default'}`;
    let lockAcquired = false;
    if (!input.skipLock && this.locks) {
      try {
        lockAcquired = this.locks.acquire(lockOwner, [lockKey]).acquired;
      } catch {
        lockAcquired = false;
      }
    }
    const entry: HumanLeaseEntry = {
      ownerId: input.ownerId,
      cdpKey,
      lockOwner,
      lockAcquired,
      pinnedTargets: new Set(input.targetId ? [input.targetId] : []),
      released: false,
    };
    let group = this.humanLeases.get(cdpKey);
    if (!group) {
      group = new Set();
      this.humanLeases.set(cdpKey, group);
    }
    group.add(entry);
    if (lockAcquired) {
      this.lockHolders.add(entry);
      this.ensureRenewTimer();
    }
    return {
      ownerId: input.ownerId,
      cdpUrl: input.cdpUrl,
      lockAcquired,
      pinTarget: (targetId: string) => {
        if (!entry.released && targetId.trim()) entry.pinnedTargets.add(targetId.trim());
      },
      unpinTarget: (targetId: string) => {
        entry.pinnedTargets.delete(targetId.trim());
      },
      release: () => this.releaseEntry(entry),
    };
  }

  beginTaskLease(cdpUrl: string, maxIdleTabs = 2): Promise<() => Promise<void>> {
    const cdpKey = normalizeCdpKey(cdpUrl);
    return beginCdpTabLease(cdpKey, maxIdleTabs, () => this.getProtectedTargetIds(cdpKey));
  }

  getProtectedTargetIds(cdpUrl: string): ReadonlySet<string> {
    const group = this.humanLeases.get(normalizeCdpKey(cdpUrl));
    if (!group || group.size === 0) return new Set();
    const out = new Set<string>();
    for (const entry of group) {
      if (entry.released) continue;
      for (const id of entry.pinnedTargets) out.add(id);
    }
    return out;
  }

  dispose(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    for (const group of [...this.humanLeases.values()]) {
      for (const entry of [...group]) this.releaseEntry(entry);
    }
    this.humanLeases.clear();
    this.lockHolders.clear();
  }

  private releaseEntry(entry: HumanLeaseEntry): void {
    if (entry.released) return;
    entry.released = true;
    entry.pinnedTargets.clear();
    const group = this.humanLeases.get(entry.cdpKey);
    if (group) {
      group.delete(entry);
      if (group.size === 0) this.humanLeases.delete(entry.cdpKey);
    }
    if (!entry.lockAcquired) return;
    this.lockHolders.delete(entry);
    if (this.lockHolders.size === 0 && this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
    try { this.locks?.releaseAll(entry.lockOwner); } catch {}
    try { this.onLockReleased?.(); } catch {}
  }

  private ensureRenewTimer(): void {
    if (this.renewTimer || !this.locks) return;
    const ms = Math.max(250, Math.min(30_000, this.locks.renewalIntervalMs ?? 10_000));
    this.renewTimer = setInterval(() => {
      if (this.lockHolders.size === 0) return;
      try { this.locks?.renewHeld(); } catch {}
    }, ms);
    this.renewTimer.unref();
  }
}

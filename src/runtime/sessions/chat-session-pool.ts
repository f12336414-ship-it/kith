import type { KithEventMap } from '../../contracts/events.js';
import { DEFAULT_CHAT_SCOPE, parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { AgentSessionHandle } from '../../contracts/ports.js';

export interface WarmSessionEntry {
  scopeId: string;
  key?: string;
  handle: AgentSessionHandle;
  seeded: boolean;
  hasSubstantiveContext: boolean;
  stale?: boolean;
  staleReason?: string;
  hadActiveTasks?: boolean;
  turnsInSession: number;
  charsInSession: number;
  lastCapSummaries: Map<string, string>;
  lastUsedAt: number;
  busy: boolean;
}

export interface ChatSessionPoolOptions {
  maxWarmSessions?: number;
  idleTtlMs?: number;
  getSessionKey?: (scopeId: string) => string | undefined;
  createHandle: (scopeId: string) => Promise<AgentSessionHandle>;
  onEvicted?: (entry: WarmSessionEntry, reason: string) => void;
}

function resolveMaxWarmSessions(override?: number): number {
  const raw = override ?? Number(process.env.KITH_MAX_WARM_SESSIONS || 1);
  if (!Number.isFinite(raw)) return 1;
  return Math.min(Math.max(Math.trunc(raw), 1), 4);
}

export class ChatSessionPool {
  private readonly entries = new Map<string, WarmSessionEntry>();
  private readonly inflight = new Map<string, Promise<WarmSessionEntry>>();
  private disposed = false;
  private readonly maxWarmSessions: number;
  private readonly idleTtlMs: number;
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor(private readonly opts: ChatSessionPoolOptions) {
    this.maxWarmSessions = resolveMaxWarmSessions(opts.maxWarmSessions);
    this.idleTtlMs = Math.max(opts.idleTtlMs ?? 15 * 60_000, 10_000);
    this.sweepTimer = setInterval(() => this.sweepIdle(), Math.min(this.idleTtlMs, 120_000));
    this.sweepTimer.unref();
  }

  getCapacity(): number {
    return this.maxWarmSessions;
  }

  listEntries(): WarmSessionEntry[] {
    return [...this.entries.values()];
  }

  getEntry(scopeId: string): WarmSessionEntry | undefined {
    return this.entries.get(scopeId);
  }

  getPrimaryEntry(preferredScopeId?: string): WarmSessionEntry | undefined {
    if (preferredScopeId && this.entries.has(preferredScopeId)) {
      return this.entries.get(preferredScopeId);
    }
    let latest: WarmSessionEntry | undefined;
    for (const entry of this.entries.values()) {
      if (!latest || entry.lastUsedAt > latest.lastUsedAt) latest = entry;
    }
    return latest;
  }

  invalidateMemory(event: KithEventMap['memory.updated']): void {
    for (const entry of this.entries.values()) {
      const slug = parseWorkstreamScopeSlug(entry.scopeId);
      if (event.target === 'inbox') continue;
      if (event.target === 'project' && entry.scopeId !== DEFAULT_CHAT_SCOPE && slug !== event.slug) continue;
      if (event.target === 'lesson' && !['general', entry.scopeId, slug].includes(event.scope)) continue;
      entry.stale = true;
      entry.staleReason = 'memory changed';
    }
  }

  markScopeStale(scopeId: string, reason = 'context changed'): void {
    const entry = this.entries.get(scopeId);
    if (!entry) return;
    entry.stale = true;
    entry.staleReason = reason;
  }

  async acquire(scopeId: string): Promise<{ entry: WarmSessionEntry; warmReused: boolean }> {
    if (this.disposed) throw new Error('Chat pool closed');
    const existing = this.entries.get(scopeId);
    if (existing && !existing.busy && (existing.stale || existing.key !== this.opts.getSessionKey?.(scopeId))) {
      await this.resetScope(scopeId, existing.stale ? (existing.staleReason ?? 'memory changed') : 'model changed');
      return this.acquire(scopeId);
    }
    if (existing) {
      this.entries.delete(scopeId);
      existing.lastUsedAt = Date.now();
      this.entries.set(scopeId, existing);
      return { entry: existing, warmReused: true };
    }

    const pending = this.inflight.get(scopeId);
    if (pending) {
      const entry = await pending;
      if (entry.key !== this.opts.getSessionKey?.(scopeId)) return this.acquire(scopeId);
      return { entry, warmReused: false };
    }

    const current = (): boolean => this.inflight.get(scopeId) === job;
    const job: Promise<WarmSessionEntry> = this.createAndInsert(scopeId, current).finally(() => {
      if (current()) this.inflight.delete(scopeId);
    });
    this.inflight.set(scopeId, job);
    const entry = await job;
    return { entry, warmReused: false };
  }

  async resetScope(scopeId: string, reason = 'reset', emitEvicted = true): Promise<string | undefined> {
    this.inflight.delete(scopeId);
    const existing = this.entries.get(scopeId);
    if (!existing) return undefined;
    this.entries.delete(scopeId);
    await existing.handle.close().catch(() => undefined);
    if (emitEvicted) this.opts.onEvicted?.(existing, reason);
    return existing.handle.sessionId;
  }

  async rotateScope(scopeId: string): Promise<{ oldSessionId?: string; newSessionId: string }> {
    const oldSessionId = await this.resetScope(scopeId, 'rotate', false);
    const { entry } = await this.acquire(scopeId);
    return { oldSessionId, newSessionId: entry.handle.sessionId };
  }

  async resetAll(reason = 'settings updated'): Promise<void> {
    const list = [...this.entries.values()];
    this.inflight.clear();
    this.entries.clear();
    await Promise.all(
      list.map(async (entry) => {
        await entry.handle.close().catch(() => undefined);
        this.opts.onEvicted?.(entry, reason);
      })
    );
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.sweepTimer);
    await this.resetAll('disposed');
  }

  private async createAndInsert(scopeId: string, current: () => boolean): Promise<WarmSessionEntry> {
    const key = this.opts.getSessionKey?.(scopeId);
    const handle = await this.opts.createHandle(scopeId);
    while (current() && this.entries.size >= this.maxWarmSessions) {
      const victim = this.findEvictCandidate(scopeId);
      if (!victim) break;
      await this.resetScope(victim.scopeId, 'LRU pool eviction');
    }
    if (!current() || this.entries.size >= this.maxWarmSessions) {
      await handle.close().catch(() => undefined);
      throw new Error('Chat session superseded or all sessions busy');
    }
    const entry: WarmSessionEntry = {
      scopeId, key,
      handle,
      seeded: false,
      hasSubstantiveContext: false,
      turnsInSession: 0,
      charsInSession: 0,
      lastCapSummaries: new Map<string, string>(),
      lastUsedAt: Date.now(),
      busy: false,
    };
    this.entries.set(scopeId, entry);
    return entry;
  }

  private findEvictCandidate(excludeScopeId: string): WarmSessionEntry | undefined {
    let oldest: WarmSessionEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.scopeId === excludeScopeId || entry.busy) continue;
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
    }
    return oldest;
  }

  private sweepIdle(): void {
    const now = Date.now();
    for (const entry of [...this.entries.values()]) {
      if (entry.busy) continue;
      if (now - entry.lastUsedAt < this.idleTtlMs) continue;
      this.entries.delete(entry.scopeId);
      void entry.handle.close().catch(() => undefined);
      this.opts.onEvicted?.(entry, 'idle TTL expired');
    }
  }
}

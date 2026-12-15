import type { ModelCatalog, ModelChoice, ModelConnection } from '../contracts/model-types.js';

export const DEFAULT_MODEL_COOLDOWN_MS = 15 * 60_000;

export interface CooldownEntry {
  untilMs: number;
  reason: string;
}

export interface BackupSelectOptions {
  allowedFallbacks?: readonly ModelChoice[];
  requiresBrowser: boolean;
  hasBrowser: (conn: ModelConnection) => boolean;
  nowMs?: number;
}

export class ModelCooldownTracker {
  private readonly entries = new Map<string, CooldownEntry>();

  markUnhealthy(
    connectionId: string,
    reason: string,
    cooldownMs = DEFAULT_MODEL_COOLDOWN_MS,
    nowMs = Date.now()
  ): void {
    if (!connectionId) return;
    this.entries.set(connectionId, {
      untilMs: nowMs + Math.max(1_000, cooldownMs),
      reason: reason.slice(0, 140),
    });
  }

  getCooldown(connectionId: string, nowMs = Date.now()): CooldownEntry | null {
    const entry = this.entries.get(connectionId);
    if (!entry) return null;
    if (nowMs >= entry.untilMs) {
      this.entries.delete(connectionId);
      return null;
    }
    return entry;
  }

  isCoolingDown(connectionId: string, nowMs = Date.now()): boolean {
    return this.getCooldown(connectionId, nowMs) !== null;
  }

  clear(connectionId: string): void {
    this.entries.delete(connectionId);
  }

  selectBackupChoice(
    catalog: ModelCatalog,
    failedConnectionId: string,
    opts: BackupSelectOptions
  ): ModelChoice | null {
    const allowed = opts.allowedFallbacks ?? [];
    if (allowed.length === 0) return null;
    const nowMs = opts.nowMs ?? Date.now();
    for (const choice of allowed) {
      if (choice.connectionId === failedConnectionId) continue;
      const conn = catalog.connections.find((c) => c.id === choice.connectionId);
      if (!conn || !conn.verifiedAt) continue;
      if (this.isCoolingDown(conn.id, nowMs)) continue;
      if (choice.model ? !conn.models.includes(choice.model) : conn.kind !== 'acp') continue;
      if (opts.requiresBrowser && !opts.hasBrowser(conn)) continue;
      return { connectionId: conn.id, model: choice.model };
    }
    return null;
  }
}

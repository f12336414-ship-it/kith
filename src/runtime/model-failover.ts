import type { ModelCatalog, ModelChoice, ModelConnection } from '../contracts/model-types.js';

export const DEFAULT_MODEL_COOLDOWN_MS = 15 * 60_000;

export interface CooldownEntry {
  untilMs: number;
  reason: string;
}

export interface BackupSelectOptions {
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
    const nowMs = opts.nowMs ?? Date.now();
    const failed = catalog.connections.find((c) => c.id === failedConnectionId);
    const candidates = catalog.connections.filter((c) => {
      if (c.id === failedConnectionId || !c.verifiedAt) return false;
      if (this.isCoolingDown(c.id, nowMs)) return false;
      if (c.kind !== 'acp' && c.models.length === 0) return false;
      if (opts.requiresBrowser && !opts.hasBrowser(c)) return false;
      return true;
    });
    if (candidates.length === 0) return null;

    const defaultId = catalog.defaults.task?.connectionId;
    const sameKind = (c: ModelConnection) => (failed ? c.kind === failed.kind : true);
    candidates.sort((a, b) => {
      const aDef = a.id === defaultId ? 0 : 1;
      const bDef = b.id === defaultId ? 0 : 1;
      if (aDef !== bDef) return aDef - bDef;
      const aKind = sameKind(a) ? 0 : 1;
      const bKind = sameKind(b) ? 0 : 1;
      return aKind - bKind;
    });

    const picked = candidates[0];
    const defaultModel = picked.id === defaultId ? catalog.defaults.task?.model : undefined;
    const model = defaultModel && (picked.models.includes(defaultModel) || picked.kind === 'acp')
      ? defaultModel
      : (picked.models[0] ?? '');
    return { connectionId: picked.id, model };
  }
}

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { assertSupportedCriticalExtensions, type EntityKind, MemoryError } from './types.js';

export type IdentityKind = 'person' | 'org' | 'project' | 'work' | 'account' | 'device' | 'source';
export type IdentityStatus = 'active' | 'merged' | 'retired';

const VALID_KINDS = new Set<IdentityKind>(['person', 'org', 'project', 'work', 'account', 'device', 'source']);
const VALID_STATUSES = new Set<IdentityStatus>(['active', 'merged', 'retired']);

export interface IdentityRecord {
  identityId: string;
  ownerId: string;
  kind: IdentityKind;
  canonicalName: string;
  status: IdentityStatus;
  mergedIntoId: string | null;
  aliases: string[];
  externalRefs: Array<Record<string, unknown> | string>;
  extensions: Record<string, unknown> | null;
  criticalExtensions: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface IdentityInput {
  identityId?: string;
  kind: IdentityKind;
  canonicalName: string;
  status?: IdentityStatus;
  aliases?: string[];
  externalRefs?: Array<Record<string, unknown> | string>;
  extensions?: Record<string, unknown> | null;
  criticalExtensions?: Record<string, unknown> | null;
}

export interface IdentityListFilter {
  kind?: IdentityKind;
  status?: IdentityStatus;
  query?: string;
  limit?: number;
}

export interface IdentityStorePort {
  readonly db: DatabaseSync;
  tx<T>(fn: () => T): T;
  ensureOwner(ownerId: string): void;
  nextSeq(ownerId: string): number;
  recordChange(
    ownerId: string, seq: number, targetKind: EntityKind, targetId: string,
    operation: string, revision: number | null, tombstoneKeyHash: string | null, nowIso: string
  ): void;
}

function parseJsonObj(raw: unknown): Record<string, unknown> | null {
  return typeof raw === 'string' && raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

function mapIdentityRow(r: Record<string, unknown>): IdentityRecord {
  return {
    identityId: String(r.identity_id),
    ownerId: String(r.owner_id),
    kind: String(r.kind) as IdentityKind,
    canonicalName: String(r.canonical_name),
    status: String(r.status) as IdentityStatus,
    mergedIntoId: typeof r.merged_into_id === 'string' ? r.merged_into_id : null,
    aliases: JSON.parse(String(r.aliases_json ?? '[]')) as string[],
    externalRefs: JSON.parse(String(r.external_refs_json ?? '[]')) as Array<Record<string, unknown> | string>,
    extensions: parseJsonObj(r.extensions_json),
    criticalExtensions: parseJsonObj(r.critical_extensions_json),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function validateIdentityInput(input: IdentityInput): void {
  if (!VALID_KINDS.has(input.kind)) {
    throw new MemoryError('INVALID_IDENTITY_KIND', `Invalid identity kind: ${input.kind}`, 400);
  }
  if (input.status !== undefined && !VALID_STATUSES.has(input.status)) {
    throw new MemoryError('INVALID_IDENTITY_STATUS', `Invalid identity status: ${input.status}`, 400);
  }
  if (typeof input.canonicalName !== 'string' || input.canonicalName.trim().length === 0) {
    throw new MemoryError('INVALID_PARAM', 'canonicalName must be a non-empty string', 400);
  }
  if (input.aliases !== undefined && !Array.isArray(input.aliases)) {
    throw new MemoryError('INVALID_PARAM', 'aliases must be an array', 400);
  }
  if (input.externalRefs !== undefined && !Array.isArray(input.externalRefs)) {
    throw new MemoryError('INVALID_PARAM', 'externalRefs must be an array', 400);
  }
  assertSupportedCriticalExtensions(input.criticalExtensions);
}

function dedupeAliases(aliases: readonly string[] | undefined): string[] {
  if (!aliases) return [];
  return [...new Set(aliases.map((a) => String(a).trim()).filter(Boolean))];
}

export function getIdentity(store: IdentityStorePort, ownerId: string, identityId: string): IdentityRecord | null {
  const row = store.db.prepare('SELECT * FROM identities WHERE owner_id = ? AND identity_id = ?')
    .get(ownerId, identityId) as Record<string, unknown> | undefined;
  return row ? mapIdentityRow(row) : null;
}

export function listIdentities(
  store: IdentityStorePort,
  ownerId: string,
  filter: IdentityListFilter = {}
): IdentityRecord[] {
  const clauses = ['owner_id = ?'];
  const params: Array<string | number> = [ownerId];
  if (filter.kind) { clauses.push('kind = ?'); params.push(filter.kind); }
  if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
  const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
  const rows = store.db.prepare(
    `SELECT * FROM identities WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, identity_id ASC`
  ).all(...params) as Array<Record<string, unknown>>;
  const needle = filter.query?.trim().toLowerCase();
  const mapped = rows.map(mapIdentityRow);
  const filtered = needle
    ? mapped.filter((id) => id.canonicalName.toLowerCase().includes(needle)
      || id.identityId.toLowerCase().includes(needle)
      || id.aliases.some((a) => a.toLowerCase().includes(needle)))
    : mapped;
  return filtered.slice(0, limit);
}

export function upsertIdentity(store: IdentityStorePort, ownerId: string, input: IdentityInput): IdentityRecord {
  validateIdentityInput(input);
  return store.tx(() => {
    store.ensureOwner(ownerId);
    const identityId = input.identityId?.trim() || `id_${randomUUID()}`;
    const now = new Date().toISOString();
    const existing = getIdentity(store, ownerId, identityId);
    if (existing) {
      if (existing.status === 'merged') {
        throw new MemoryError('IDENTITY_MERGED', `Identity ${identityId} is merged into ${existing.mergedIntoId}`, 409);
      }
      const nextStatus = input.status === 'merged' ? existing.status : (input.status ?? existing.status);
      const aliases = input.aliases !== undefined ? dedupeAliases(input.aliases) : existing.aliases;
      const extRefs = input.externalRefs !== undefined ? input.externalRefs : existing.externalRefs;
      const extJson = input.extensions !== undefined
        ? (input.extensions ? JSON.stringify(input.extensions) : null)
        : (existing.extensions ? JSON.stringify(existing.extensions) : null);
      const critJson = input.criticalExtensions !== undefined
        ? (input.criticalExtensions ? JSON.stringify(input.criticalExtensions) : null)
        : (existing.criticalExtensions ? JSON.stringify(existing.criticalExtensions) : null);
      store.db.prepare(
        `UPDATE identities SET kind = ?, canonical_name = ?, status = ?, aliases_json = ?, external_refs_json = ?, extensions_json = ?, critical_extensions_json = ?, updated_at = ?
         WHERE owner_id = ? AND identity_id = ?`
      ).run(input.kind, input.canonicalName.trim(), nextStatus, JSON.stringify(aliases), JSON.stringify(extRefs), extJson, critJson, now, ownerId, identityId);
      const seq = store.nextSeq(ownerId);
      store.recordChange(ownerId, seq, 'identity', identityId, 'identity_updated', null, null, now);
      return getIdentity(store, ownerId, identityId)!;
    }
    const status = input.status === 'merged' ? 'active' : (input.status ?? 'active');
    const aliases = dedupeAliases(input.aliases);
    const extRefs = input.externalRefs ?? [];
    const extJson = input.extensions ? JSON.stringify(input.extensions) : null;
    const critJson = input.criticalExtensions ? JSON.stringify(input.criticalExtensions) : null;
    store.db.prepare(
      `INSERT INTO identities (identity_id, owner_id, kind, canonical_name, status, merged_into_id, aliases_json, external_refs_json, extensions_json, critical_extensions_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`
    ).run(identityId, ownerId, input.kind, input.canonicalName.trim(), status, JSON.stringify(aliases), JSON.stringify(extRefs), extJson, critJson, now, now);
    const seq = store.nextSeq(ownerId);
    store.recordChange(ownerId, seq, 'identity', identityId, 'identity_added', null, null, now);
    return getIdentity(store, ownerId, identityId)!;
  });
}

export function resolveCanonicalIdentityId(store: IdentityStorePort, ownerId: string, identityId: string): string {
  const visited = new Set<string>();
  let cur = identityId;
  while (true) {
    if (visited.has(cur)) {
      throw new MemoryError('IDENTITY_CYCLE', `Cycle detected while resolving identity: ${cur}`, 409);
    }
    visited.add(cur);
    const row = store.db.prepare('SELECT status, merged_into_id FROM identities WHERE owner_id = ? AND identity_id = ?')
      .get(ownerId, cur) as { status: string; merged_into_id: string | null } | undefined;
    if (!row || row.status !== 'merged' || !row.merged_into_id) return cur;
    cur = row.merged_into_id;
  }
}

export function mergeIdentity(
  store: IdentityStorePort,
  ownerId: string,
  sourceId: string,
  targetId: string
): { source: IdentityRecord; target: IdentityRecord } {
  return store.tx(() => {
    const source = getIdentity(store, ownerId, sourceId);
    if (!source) throw new MemoryError('IDENTITY_NOT_FOUND', `Source identity not found: ${sourceId}`, 404);
    const target = getIdentity(store, ownerId, targetId);
    if (!target) throw new MemoryError('IDENTITY_NOT_FOUND', `Target identity not found: ${targetId}`, 404);
    if (sourceId === targetId) {
      throw new MemoryError('IDENTITY_CYCLE', 'Cannot merge identity into itself', 409);
    }
    const resolvedTargetId = resolveCanonicalIdentityId(store, ownerId, targetId);
    if (resolvedTargetId === sourceId) {
      throw new MemoryError('IDENTITY_CYCLE', `Merging ${sourceId} into ${targetId} would create a cycle`, 409);
    }
    if (source.status === 'merged') {
      if (source.mergedIntoId === targetId || source.mergedIntoId === resolvedTargetId) {
        return { source, target: getIdentity(store, ownerId, resolvedTargetId)! };
      }
      throw new MemoryError('IDENTITY_ALREADY_MERGED', `Identity ${sourceId} is already merged into ${source.mergedIntoId}`, 409);
    }
    const now = new Date().toISOString();
    // Immutable redirect only: never mutate historical events.
    store.db.prepare(`UPDATE identities SET status = 'merged', merged_into_id = ?, updated_at = ? WHERE owner_id = ? AND identity_id = ?`)
      .run(resolvedTargetId, now, ownerId, sourceId);
    const seq = store.nextSeq(ownerId);
    store.recordChange(ownerId, seq, 'identity', sourceId, 'identity_merged', null, null, now);
    return {
      source: getIdentity(store, ownerId, sourceId)!,
      target: getIdentity(store, ownerId, resolvedTargetId)!,
    };
  });
}

export function splitIdentity(
  store: IdentityStorePort,
  ownerId: string,
  sourceId: string,
  newInput: IdentityInput
): { source: IdentityRecord; created: IdentityRecord } {
  validateIdentityInput(newInput);
  return store.tx(() => {
    store.ensureOwner(ownerId);
    const source = getIdentity(store, ownerId, sourceId);
    if (!source) throw new MemoryError('IDENTITY_NOT_FOUND', `Source identity not found: ${sourceId}`, 404);
    const newId = newInput.identityId?.trim() || `id_${randomUUID()}`;
    if (getIdentity(store, ownerId, newId)) {
      throw new MemoryError('IDENTITY_EXISTS', `Identity already exists: ${newId}`, 409);
    }
    const now = new Date().toISOString();
    const status = newInput.status === 'merged' ? 'active' : (newInput.status ?? 'active');
    const aliases = dedupeAliases(newInput.aliases);
    const extRefs = newInput.externalRefs ?? [];
    const extJson = newInput.extensions ? JSON.stringify(newInput.extensions) : null;
    const critJson = newInput.criticalExtensions ? JSON.stringify(newInput.criticalExtensions) : null;
    store.db.prepare(
      `INSERT INTO identities (identity_id, owner_id, kind, canonical_name, status, merged_into_id, aliases_json, external_refs_json, extensions_json, critical_extensions_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`
    ).run(newId, ownerId, newInput.kind, newInput.canonicalName.trim(), status, JSON.stringify(aliases), JSON.stringify(extRefs), extJson, critJson, now, now);
    store.db.prepare(
      `INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'identity', ?, 'split_from', 'identity', ?, ?)`
    ).run(ownerId, newId, sourceId, now);
    const addSeq = store.nextSeq(ownerId);
    store.recordChange(ownerId, addSeq, 'identity', newId, 'identity_added', null, null, now);
    const splitSeq = store.nextSeq(ownerId);
    store.recordChange(ownerId, splitSeq, 'identity', sourceId, 'identity_split', null, null, now);
    return { source, created: getIdentity(store, ownerId, newId)! };
  });
}

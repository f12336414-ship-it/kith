import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CommitDiscoveryBatchInput, CommitDiscoveryBatchResult, DiscoveryDeliveryRecord, DiscoveryDestinationKind,
  DiscoveryDetail, DiscoveryFeedbackKind, DiscoveryFeedbackRecord, DiscoveryFeedbackScope, DiscoveryRecord,
  DiscoveryRepo, DiscoverySourceCursorRecord, DiscoverySourceItemRecord, DiscoverySourceKind, DiscoveryStatus,
  ReserveDeliveryInput, UpdateDeliveryPatch, UpsertDiscoveryResearchInput,
} from '../../contracts/discovery-types.js';
import {
  countDiscoverySharesSince, deleteDiscoveryDelivery, findDiscoveryDeliveryByTaskId, findDiscoveryIdByMessageId,
  getDiscoveryDelivery, listDiscoveryDeliveries, mapDeliveryRow, reserveDiscoveryDelivery, updateDiscoveryDelivery,
} from './sqlite-discovery-deliveries.js';

type Row = Record<string, unknown>;
const parseArr = (raw: unknown): string[] => {
  if (typeof raw !== 'string') return [];
  try {
    const val = JSON.parse(raw);
    return Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
};
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function mapCursor(r: Row): DiscoverySourceCursorRecord {
  return {
    sourceKey: String(r.source_key), source: String(r.source) as DiscoverySourceKind,
    accountScope: String(r.account_scope ?? 'public'), enabled: Boolean(r.enabled),
    cursor: str(r.cursor), etag: str(r.etag), configJson: str(r.config_json),
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    lastCheckedAt: str(r.last_checked_at), lastSuccessAt: str(r.last_success_at),
    lastError: str(r.last_error), nextRunAt: String(r.next_run_at), updatedAt: String(r.updated_at),
  };
}

function mapDiscovery(r: Row): DiscoveryRecord {
  return {
    id: String(r.id), entityKey: String(r.entity_key), title: String(r.title), summary: String(r.summary),
    facts: parseArr(r.facts_json), claims: parseArr(r.claims_json), kithTake: str(r.kith_take),
    openQuestions: parseArr(r.open_questions_json), topics: parseArr(r.topics_json),
    sourceCount: Number(r.source_count ?? 1), revision: Number(r.revision ?? 1), score: Number(r.score ?? 0),
    status: String(r.status) as DiscoveryStatus, shareEligible: Boolean(r.share_eligible),
    creationEligible: Boolean(r.creation_eligible), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
  };
}

function mapItem(r: Row): DiscoverySourceItemRecord {
  return {
    id: String(r.id), source: String(r.source) as DiscoverySourceKind,
    accountScope: String(r.account_scope ?? 'public'), rawItemId: String(r.raw_item_id),
    canonicalUrl: str(r.canonical_url), entityKey: String(r.entity_key), title: String(r.title),
    author: str(r.author), summary: String(r.summary), publishedAt: str(r.published_at),
    fetchedAt: String(r.fetched_at), rawJson: String(r.raw_json ?? '{}'),
    discoveryId: String(r.discovery_id), status: (str(r.status) ?? 'active') as 'active' | 'ignored',
  };
}

function mapFeedback(r: Row): DiscoveryFeedbackRecord {
  return {
    id: String(r.id), discoveryId: str(r.discovery_id),
    scope: String(r.scope) as DiscoveryFeedbackScope, kind: String(r.kind) as DiscoveryFeedbackKind,
    value: Number(r.value ?? 1), note: str(r.note), sourceKey: str(r.source_key), createdAt: String(r.created_at),
  };
}

export class SqliteDiscoveryStore implements DiscoveryRepo {
  constructor(private readonly db: DatabaseSync) {}

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const out = fn();
      this.db.exec('COMMIT;');
      return out;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  upsertCursor(input: { sourceKey: string; source: DiscoverySourceKind; accountScope: string; enabled?: boolean; nextRunAt: string; configJson?: string }): DiscoverySourceCursorRecord {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO discovery_source_cursors (source_key, source, account_scope, enabled, config_json, next_run_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_key) DO UPDATE SET
         source = excluded.source, account_scope = excluded.account_scope, enabled = excluded.enabled,
         config_json = COALESCE(excluded.config_json, config_json), next_run_at = COALESCE(next_run_at, excluded.next_run_at), updated_at = excluded.updated_at`
    ).run(input.sourceKey, input.source, input.accountScope, input.enabled === false ? 0 : 1, input.configJson ?? null, input.nextRunAt, now);
    return this.getCursor(input.sourceKey)!;
  }

  getCursor(sourceKey: string): DiscoverySourceCursorRecord | null {
    const row = this.db.prepare(`SELECT * FROM discovery_source_cursors WHERE source_key = ?`).get(sourceKey) as Row | undefined;
    return row ? mapCursor(row) : null;
  }

  listCursors(): DiscoverySourceCursorRecord[] {
    return this.db.prepare(`SELECT * FROM discovery_source_cursors ORDER BY source_key ASC`).all().map((r) => mapCursor(r as Row));
  }

  commitSourceBatch(input: CommitDiscoveryBatchInput): CommitDiscoveryBatchResult {
    return this.tx(() => {
      const prev = this.getCursor(input.sourceKey);
      const failures = input.ok ? 0 : (prev?.consecutiveFailures ?? 0) + 1;
      const nextCursor = input.ok && input.cursor !== undefined ? input.cursor : (prev?.cursor ?? null);
      const nextEtag = input.ok && input.etag !== undefined ? input.etag : (prev?.etag ?? null);
      const lastSuccess = input.ok ? input.checkedAt : (prev?.lastSuccessAt ?? null);
      this.db.prepare(
        `INSERT INTO discovery_source_cursors (
           source_key, source, account_scope, enabled, cursor, etag, config_json,
           consecutive_failures, last_checked_at, last_success_at, last_error, next_run_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET
           source = excluded.source, account_scope = excluded.account_scope, enabled = excluded.enabled,
           cursor = excluded.cursor, etag = excluded.etag, config_json = COALESCE(excluded.config_json, config_json),
           consecutive_failures = excluded.consecutive_failures, last_checked_at = excluded.last_checked_at,
           last_success_at = excluded.last_success_at, last_error = excluded.last_error,
           next_run_at = excluded.next_run_at, updated_at = excluded.updated_at`
      ).run(
        input.sourceKey, input.source, input.accountScope, input.enabled === false ? 0 : 1,
        nextCursor, nextEtag, input.configJson ?? null, failures, input.checkedAt,
        lastSuccess, input.ok ? null : (input.error ?? '采集失败'), input.nextRunAt, input.checkedAt,
      );

      let insertedItems = 0, deduplicatedItems = 0, createdDiscoveries = 0, mergedDiscoveries = 0;
      const affected = new Set<string>();
      for (const item of input.items) {
        const hit = this.db.prepare(
          `SELECT id FROM discovery_items WHERE source = ? AND account_scope = ? AND raw_item_id = ? LIMIT 1`
        ).get(item.source, item.accountScope, item.rawItemId) as Row | undefined;
        if (hit) { deduplicatedItems += 1; continue; }

        const entityKey = item.entityKey || `item:${item.source}:${item.rawItemId}`;
        const existing = this.db.prepare(`SELECT * FROM discovery_records WHERE entity_key = ? LIMIT 1`).get(entityKey) as Row | undefined;
        let discoveryId: string;
        if (existing) {
          discoveryId = String(existing.id);
          const mergedTopics = [...new Set([...parseArr(existing.topics_json), ...(item.topics ?? [])])].slice(0, 16);
          this.db.prepare(
            `UPDATE discovery_records SET topics_json = ?, revision = revision + ?, updated_at = ? WHERE id = ?`
          ).run(JSON.stringify(mergedTopics), item.substantiveUpdate ? 1 : 0, input.checkedAt, discoveryId);
          mergedDiscoveries += 1;
        } else {
          discoveryId = `disc_${randomUUID().slice(0, 12)}`;
          this.db.prepare(
            `INSERT INTO discovery_records (id, entity_key, title, summary, topics_json, source_count, revision, score, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, 1, 0, 'candidate', ?, ?)`
          ).run(discoveryId, entityKey, item.title.slice(0, 220), item.summary.slice(0, 1000), JSON.stringify((item.topics ?? []).slice(0, 16)), input.checkedAt, input.checkedAt);
          createdDiscoveries += 1;
        }
        const rawJson = JSON.stringify(
          item.rawPayload && typeof item.rawPayload === 'object' && !Array.isArray(item.rawPayload)
            ? { ...(item.rawPayload as Record<string, unknown>), _sourceKey: input.sourceKey }
            : { value: item.rawPayload ?? null, _sourceKey: input.sourceKey },
        );
        this.db.prepare(
          `INSERT INTO discovery_items (id, source, account_scope, raw_item_id, canonical_url, entity_key, title, author, summary, published_at, fetched_at, raw_json, discovery_id, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        ).run(
          `ditm_${randomUUID().slice(0, 12)}`, item.source, item.accountScope, item.rawItemId,
          item.canonicalUrl ?? item.url ?? null, entityKey, item.title.slice(0, 220), item.author ?? null,
          item.summary.slice(0, 1000), item.publishedAt ?? null, input.checkedAt, rawJson, discoveryId,
        );
        if (existing) {
          this.db.prepare(
            `UPDATE discovery_records SET source_count = (SELECT COUNT(*) FROM discovery_items WHERE discovery_id = ?) WHERE id = ?`
          ).run(discoveryId, discoveryId);
        }
        insertedItems += 1;
        affected.add(discoveryId);
      }
      return {
        cursor: this.getCursor(input.sourceKey)!,
        insertedItems, deduplicatedItems, createdDiscoveries, mergedDiscoveries, affectedDiscoveryIds: [...affected],
      };
    });
  }

  listDiscoveries(query: { status?: DiscoveryStatus; limit?: number } = {}): DiscoveryRecord[] {
    const limit = Math.min(100, Math.max(1, query.limit ?? 30));
    if (query.status) {
      return this.db.prepare(
        `SELECT * FROM discovery_records WHERE status = ? ORDER BY score DESC, updated_at DESC LIMIT ?`
      ).all(query.status, limit).map((r) => mapDiscovery(r as Row));
    }
    return this.db.prepare(
      `SELECT * FROM discovery_records ORDER BY score DESC, updated_at DESC LIMIT ?`
    ).all(limit).map((r) => mapDiscovery(r as Row));
  }

  getDiscovery(id: string): DiscoveryDetail | null {
    const row = this.db.prepare(`SELECT * FROM discovery_records WHERE id = ?`).get(id) as Row | undefined;
    if (!row) return null;
    const items = this.db.prepare(`SELECT * FROM discovery_items WHERE discovery_id = ? ORDER BY fetched_at DESC`).all(id).map((r) => mapItem(r as Row));
    const deliveries = this.db.prepare(`SELECT * FROM discovery_deliveries WHERE discovery_id = ? ORDER BY created_at DESC`).all(id).map((r) => mapDeliveryRow(r as Row));
    const feedback = this.db.prepare(`SELECT * FROM discovery_feedback WHERE discovery_id = ? ORDER BY created_at DESC`).all(id).map((r) => mapFeedback(r as Row));
    return { discovery: mapDiscovery(row), items, deliveries, feedback };
  }

  upsertResearch(input: UpsertDiscoveryResearchInput): DiscoveryRecord | null {
    const row = this.db.prepare(`SELECT * FROM discovery_records WHERE id = ?`).get(input.discoveryId) as Row | undefined;
    if (!row) return null;
    const now = new Date().toISOString();
    this.db.prepare(
      `UPDATE discovery_records SET
         title = COALESCE(?, title), summary = COALESCE(?, summary),
         facts_json = COALESCE(?, facts_json), claims_json = COALESCE(?, claims_json),
         kith_take = COALESCE(?, kith_take), open_questions_json = COALESCE(?, open_questions_json),
         topics_json = COALESCE(?, topics_json), score = COALESCE(?, score), status = COALESCE(?, status),
         share_eligible = COALESCE(?, share_eligible), creation_eligible = COALESCE(?, creation_eligible),
         revision = revision + ?, updated_at = ? WHERE id = ?`
    ).run(
      input.title ?? null, input.summary ?? null,
      input.facts ? JSON.stringify(input.facts) : null, input.claims ? JSON.stringify(input.claims) : null,
      input.kithTake ?? null, input.openQuestions ? JSON.stringify(input.openQuestions) : null,
      input.topics ? JSON.stringify(input.topics) : null, input.score ?? null, input.status ?? null,
      input.shareEligible === undefined ? null : (input.shareEligible ? 1 : 0),
      input.creationEligible === undefined ? null : (input.creationEligible ? 1 : 0),
      input.bumpRevision ? 1 : 0, now, input.discoveryId,
    );
    return this.getDiscovery(input.discoveryId)?.discovery ?? null;
  }

  recordFeedback(input: { discoveryId?: string; scope: DiscoveryFeedbackScope; kind: DiscoveryFeedbackKind; value?: number; note?: string; sourceKey?: string; createdAt?: string }): DiscoveryFeedbackRecord {
    const id = `dfb_${randomUUID().slice(0, 12)}`;
    const now = input.createdAt ?? new Date().toISOString();
    this.db.prepare(
      `INSERT INTO discovery_feedback (id, discovery_id, scope, kind, value, note, source_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, input.discoveryId ?? null, input.scope, input.kind, input.value ?? 1, input.note ?? null, input.sourceKey ?? null, now);
    const row = this.db.prepare(`SELECT * FROM discovery_feedback WHERE id = ?`).get(id) as Row;
    return mapFeedback(row);
  }

  listFeedback(opts: { scope?: string; limit?: number } = {}): DiscoveryFeedbackRecord[] {
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
    if (opts.scope) {
      return this.db.prepare(`SELECT * FROM discovery_feedback WHERE scope = ? ORDER BY created_at DESC LIMIT ?`).all(opts.scope, limit).map((r) => mapFeedback(r as Row));
    }
    return this.db.prepare(`SELECT * FROM discovery_feedback ORDER BY created_at DESC LIMIT ?`).all(limit).map((r) => mapFeedback(r as Row));
  }

  reserveDelivery(input: ReserveDeliveryInput): { record: DiscoveryDeliveryRecord; deduplicated: boolean } {
    return reserveDiscoveryDelivery(this.db, input);
  }
  getDelivery(id: string): DiscoveryDeliveryRecord | null {
    return getDiscoveryDelivery(this.db, id);
  }
  findDeliveryByTaskId(taskId: string): DiscoveryDeliveryRecord | null {
    return findDiscoveryDeliveryByTaskId(this.db, taskId);
  }
  updateDelivery(id: string, patch: UpdateDeliveryPatch): DiscoveryDeliveryRecord | null {
    return updateDiscoveryDelivery(this.db, id, patch);
  }
  deleteDelivery(id: string): void {
    deleteDiscoveryDelivery(this.db, id);
  }
  listDeliveries(opts?: { discoveryId?: string; destinationKind?: DiscoveryDestinationKind; sinceIso?: string; limit?: number }): DiscoveryDeliveryRecord[] {
    return listDiscoveryDeliveries(this.db, opts);
  }
  countSharesSince(sinceIso: string): number {
    return countDiscoverySharesSince(this.db, sinceIso);
  }
  findDiscoveryByMessageId(messageId: string): DiscoveryDetail | null {
    const id = findDiscoveryIdByMessageId(this.db, messageId);
    return id ? this.getDiscovery(id) : null;
  }
}

import { extractTopicTokens, hasTopicOverlap } from './directives.js';
import { mapMemoryRow } from './row-mappers.js';
import type { MemoryCoreStore } from './store.js';
import type { EventRecord, MemoryBasis, MemoryRecord } from './types.js';

export interface ExtractedMemoryCandidate {
  kind: 'rule' | 'schedule' | 'decision' | 'preference' | 'fact';
  subjectKey: string;
  subject: string;
  value: string;
  appliesTo: string;
  basis: MemoryBasis;
  generatorVersion: string;
  validFrom: string;
  artifactIds?: string[];
  operation?: 'upsert' | 'withdraw';
}

export interface ConsolidationSummary {
  created: number;
  evolved: number;
  deduplicated: number;
  withdrawn: number;
  skipped: number;
}

function normalizeValue(text: string): string {
  return text.toLowerCase().replace(/[\s，,。；;！!：:、'"“”‘’()（）]+/g, ' ').trim();
}

function findMatchingActiveMemory(
  store: MemoryCoreStore,
  ownerId: string,
  cand: ExtractedMemoryCandidate
): MemoryRecord | null {
  const exact = store.db.prepare(
    `SELECT * FROM memories WHERE owner_id = ? AND subject_key = ? AND applies_to = ? AND status = 'active' ORDER BY revision DESC LIMIT 1`
  ).get(ownerId, cand.subjectKey, cand.appliesTo) as Record<string, unknown> | undefined;
  if (exact) return mapMemoryRow(exact);
  if (cand.kind === 'rule') {
    const tokens = extractTopicTokens(cand.value);
    const rules = store.db.prepare(
      `SELECT * FROM memories WHERE owner_id = ? AND kind = 'rule' AND applies_to = ? AND status = 'active' ORDER BY seq DESC LIMIT 20`
    ).all(ownerId, cand.appliesTo) as Array<Record<string, unknown>>;
    for (const r of rules) {
      const m = mapMemoryRow(r);
      if (hasTopicOverlap(tokens, extractTopicTokens(`${m.subject} ${m.value}`))) return m;
    }
  }
  return null;
}

function maxSourceEventSeq(store: MemoryCoreStore, ownerId: string, sourceEventIds: readonly string[]): number | null {
  if (sourceEventIds.length === 0) return null;
  const placeholders = sourceEventIds.map(() => '?').join(', ');
  const row = store.db.prepare(
    `SELECT MAX(seq) AS max_seq FROM events WHERE owner_id = ? AND event_id IN (${placeholders})`
  ).get(ownerId, ...sourceEventIds) as { max_seq: number | null } | undefined;
  return row && row.max_seq !== null ? Number(row.max_seq) : null;
}

export function consolidateExtractedCandidates(
  store: MemoryCoreStore,
  ownerId: string,
  event: EventRecord,
  candidates: readonly ExtractedMemoryCandidate[]
): ConsolidationSummary {
  const summary: ConsolidationSummary = { created: 0, evolved: 0, deduplicated: 0, withdrawn: 0, skipped: 0 };
  const nowIso = new Date().toISOString();
  for (const cand of candidates) {
    const existing = findMatchingActiveMemory(store, ownerId, cand);
    const existingSrcSeq = existing ? maxSourceEventSeq(store, ownerId, existing.sourceEventIds) : null;
    if (cand.operation === 'withdraw') {
      if (existing && (existingSrcSeq === null || event.seq > existingSrcSeq)) {
        store.withdrawMemory(ownerId, existing.memoryId, existing.revision, `auto_withdraw:${event.eventId}`);
        summary.withdrawn += 1;
      } else {
        summary.skipped += 1;
      }
      continue;
    }
    if (!existing) {
      const created = store.createMemory(ownerId, {
        kind: cand.kind,
        subjectKey: cand.subjectKey,
        subject: cand.subject,
        value: cand.value,
        appliesTo: cand.appliesTo,
        basis: cand.basis,
        generatorVersion: cand.generatorVersion,
        validFrom: cand.validFrom,
        sourceEventIds: [event.eventId],
        artifactIds: cand.artifactIds,
      });
      store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
        .run(ownerId, 'memory_auto_created', JSON.stringify({ memoryId: created.memoryId, eventId: event.eventId, subjectKey: cand.subjectKey }), nowIso);
      summary.created += 1;
      continue;
    }
    if (existingSrcSeq !== null && event.seq <= existingSrcSeq) {
      summary.skipped += 1;
      continue;
    }
    if (normalizeValue(existing.value) === normalizeValue(cand.value)) {
      const merged = existing.sourceEventIds.includes(event.eventId)
        ? existing.sourceEventIds
        : [...existing.sourceEventIds, event.eventId];
      store.db.prepare('UPDATE memories SET source_event_ids_json = ? WHERE owner_id = ? AND memory_id = ? AND revision = ?')
        .run(JSON.stringify(merged), ownerId, existing.memoryId, existing.revision);
      store.db.prepare(`INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'memory', ?, 'evidenced_by', 'event', ?, ?)`)
        .run(ownerId, existing.memoryId, event.eventId, nowIso);
      summary.deduplicated += 1;
      continue;
    }
    const evolved = store.correctMemory(ownerId, {
      memoryId: existing.memoryId,
      expectedRevision: existing.revision,
      value: cand.value,
      subject: cand.subject,
      appliesTo: cand.appliesTo,
      basis: cand.basis,
      effectiveFrom: cand.validFrom,
      generatorVersion: cand.generatorVersion,
      sourceEventIds: [event.eventId],
      artifactIds: cand.artifactIds,
    });
    store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(ownerId, 'memory_auto_evolved', JSON.stringify({ memoryId: evolved.memoryId, fromRev: existing.revision, toRev: evolved.revision, eventId: event.eventId }), nowIso);
    summary.evolved += 1;
  }
  return summary;
}

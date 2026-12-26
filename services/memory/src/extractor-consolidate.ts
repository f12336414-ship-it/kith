import { insertCognitionProposal } from './cognition-proposals.js';
import type { ExtractedMemoryCandidate } from './cognition-types.js';
import { verifyCognitionCandidate } from './cognition-verifier.js';
import { extractTopicTokens, hasTopicOverlap, textMentionsAlias } from './directives.js';
import { mapMemoryRow } from './row-mappers.js';
import { correctMemoryNoTx, createMemoryNoTx, withdrawMemoryNoTx } from './store-mutations-inner.js';
import type { MemoryCoreStore } from './store.js';
import { sha256Hex } from './tokenizer.js';
import type { EventRecord, MemoryRecord } from './types.js';

export type { ExtractedMemoryCandidate };

export interface ConsolidationSummary {
  created: number;
  evolved: number;
  deduplicated: number;
  withdrawn: number;
  skipped: number;
  deferred?: number;
  rejected?: number;
  discardedStaleSource?: boolean;
}

function normalizeValue(text: string): string {
  return text.toLowerCase().replace(/[\s，,。；;！!：:、'"“”‘’()（）]+/g, ' ').trim();
}

function domainPrefixOf(subjectKey: string): string | null {
  const parts = subjectKey.split(':');
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  return `${parts[0]}:${parts[1]}:`;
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

  const replaces = cand.metadata?.replacesMention?.trim();
  if (
    replaces
    && cand.basis === 'user_explicit'
    && cand.metadata?.modality === 'committed'
  ) {
    const prefix = domainPrefixOf(cand.subjectKey);
    if (prefix) {
      const sameDomain = store.db.prepare(
        `SELECT * FROM memories WHERE owner_id = ? AND kind = ? AND applies_to = ? AND subject_key LIKE ? AND status = 'active' ORDER BY seq DESC LIMIT 20`
      ).all(ownerId, cand.kind, cand.appliesTo, `${prefix}%`) as Array<Record<string, unknown>>;
      for (const r of sameDomain) {
        const m = mapMemoryRow(r);
        if (textMentionsAlias(m.value, replaces) || textMentionsAlias(m.subject, replaces)) {
          return m;
        }
      }
    }
  }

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

function consolidateCandidatesWithWriters(
  store: MemoryCoreStore,
  ownerId: string,
  event: EventRecord,
  candidates: readonly ExtractedMemoryCandidate[],
  writers: {
    create: typeof createMemoryNoTx;
    correct: typeof correctMemoryNoTx;
    withdraw: typeof withdrawMemoryNoTx;
  }
): ConsolidationSummary {
  const summary: ConsolidationSummary = {
    created: 0, evolved: 0, deduplicated: 0, withdrawn: 0, skipped: 0, deferred: 0, rejected: 0,
  };
  const nowIso = new Date().toISOString();
  for (const cand of candidates) {
    if (cand.proposalStatus) {
      insertCognitionProposal(
        store, ownerId, event, cand, cand.proposalStatus,
        cand.proposalReason ?? (cand.proposalStatus === 'shadow' ? 'shadow_mode' : 'rejected'),
        null, nowIso
      );
      if (cand.proposalStatus === 'rejected') summary.rejected = (summary.rejected ?? 0) + 1;
      continue;
    }
    if (cand.operation !== 'withdraw') {
      const check = verifyCognitionCandidate(event, cand);
      if (!check.ok) {
        insertCognitionProposal(store, ownerId, event, {
          ...cand,
          metadata: { ...cand.metadata, verificationStatus: 'rejected' },
        }, 'rejected', check.reason, null, nowIso);
        summary.skipped += 1;
        summary.rejected = (summary.rejected ?? 0) + 1;
        continue;
      }
    }

    const existing = findMatchingActiveMemory(store, ownerId, cand);
    const existingSrcSeq = existing ? maxSourceEventSeq(store, ownerId, existing.sourceEventIds) : null;
    if (cand.operation === 'withdraw') {
      if (existing && (existingSrcSeq === null || event.seq > existingSrcSeq)) {
        writers.withdraw(store, ownerId, existing.memoryId, existing.revision, `auto_withdraw:${event.eventId}`);
        summary.withdrawn += 1;
      } else {
        summary.skipped += 1;
      }
      continue;
    }

    const candMeta = cand.metadata ? { ...cand.metadata } as Record<string, unknown> : null;
    if (!existing) {
      const created = writers.create(store, ownerId, {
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
        metadata: candMeta,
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
    if (
      (existing.basis === 'user_explicit' || existing.basis === 'verified_receipt')
      && cand.basis === 'model_inferred'
    ) {
      insertCognitionProposal(
        store, ownerId, event, cand, 'shadow_conflict', 'cannot_override_explicit_memory', existing.memoryId, nowIso
      );
      summary.skipped += 1;
      summary.deferred = (summary.deferred ?? 0) + 1;
      continue;
    }
    const evolved = writers.correct(store, ownerId, {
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
      metadata: candMeta,
    });
    store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(ownerId, 'memory_auto_evolved', JSON.stringify({ memoryId: evolved.memoryId, fromRev: existing.revision, toRev: evolved.revision, eventId: event.eventId }), nowIso);
    summary.evolved += 1;
  }
  return summary;
}

export function consolidateExtractedCandidates(
  store: MemoryCoreStore,
  ownerId: string,
  event: EventRecord,
  candidates: readonly ExtractedMemoryCandidate[]
): ConsolidationSummary {
  return store.tx(() => consolidateCandidatesWithWriters(store, ownerId, event, candidates, {
    create: createMemoryNoTx,
    correct: correctMemoryNoTx,
    withdraw: withdrawMemoryNoTx,
  }));
}

export function commitEventExtractionInTx(
  store: MemoryCoreStore,
  ownerId: string,
  event: EventRecord,
  candidates: readonly ExtractedMemoryCandidate[],
  opts?: { advanceCursor?: boolean; afterCommitInTx?: () => void }
): ConsolidationSummary {
  return store.tx(() => {
    const fresh = store.db.prepare(
      'SELECT event_id, source_id, source_event_id, body, content_hash, deleted_at, seq FROM events WHERE owner_id = ? AND event_id = ?'
    ).get(ownerId, event.eventId) as {
      event_id: string; source_id: string; source_event_id: string;
      body: string | null; content_hash: string; deleted_at: string | null; seq: number;
    } | undefined;
    const keyHash = sha256Hex(`${ownerId}|${event.sourceId}|${event.sourceEventId}`);
    const tomb = store.db.prepare('SELECT 1 FROM tombstones WHERE owner_id = ? AND key_hash = ?').get(ownerId, keyHash);
    const stale = !fresh || Boolean(fresh.deleted_at) || fresh.body === null
      || fresh.content_hash !== event.contentHash || Boolean(tomb);

    if (stale) {
      if (opts?.advanceCursor !== false) {
        const now = new Date().toISOString();
        store.ensureOwner(ownerId);
        store.db.prepare('UPDATE engine_state SET extracted_through = MAX(extracted_through, ?), updated_at = ? WHERE owner_id = ?')
          .run(event.seq, now, ownerId);
      }
      return {
        created: 0, evolved: 0, deduplicated: 0, withdrawn: 0,
        skipped: candidates.length, deferred: 0, rejected: 0, discardedStaleSource: true,
      };
    }

    const summary = consolidateCandidatesWithWriters(store, ownerId, event, candidates, {
      create: createMemoryNoTx,
      correct: correctMemoryNoTx,
      withdraw: withdrawMemoryNoTx,
    });
    if (opts?.advanceCursor !== false) {
      const now = new Date().toISOString();
      store.ensureOwner(ownerId);
      store.db.prepare('UPDATE engine_state SET extracted_through = MAX(extracted_through, ?), updated_at = ? WHERE owner_id = ?')
        .run(event.seq, now, ownerId);
    }
    opts?.afterCommitInTx?.();
    return summary;
  });
}

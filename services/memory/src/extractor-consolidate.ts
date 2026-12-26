import { randomUUID } from 'node:crypto';
import type { ExtractedMemoryCandidate } from './cognition-types.js';
import { verifyCognitionCandidate } from './cognition-verifier.js';
import { extractTopicTokens, hasTopicOverlap, textMentionsAlias } from './directives.js';
import { mapMemoryRow } from './row-mappers.js';
import type { MemoryCoreStore } from './store.js';
import type { EventRecord, MemoryBasis, MemoryRecord } from './types.js';

export type { ExtractedMemoryCandidate };

export function parseMetadataCandidates(ev: EventRecord): ExtractedMemoryCandidate[] {
  const raw = ev.metadata?.extractedMemories;
  if (!Array.isArray(raw)) return [];
  const out: ExtractedMemoryCandidate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const kind = String(r.kind ?? '');
    if (!['rule', 'schedule', 'decision', 'preference', 'fact', 'viewpoint', 'goal'].includes(kind)) continue;
    if (typeof r.subjectKey !== 'string' || typeof r.subject !== 'string' || typeof r.value !== 'string') continue;
    const appliesTo = typeof r.appliesTo === 'string' && r.appliesTo.trim()
      ? r.appliesTo.trim()
      : (ev.context?.workId && ev.context.workId !== 'main' ? ev.context.workId : 'global');
    const basis: MemoryBasis = r.basis === 'verified_receipt' || r.basis === 'model_inferred' ? r.basis : 'user_explicit';
    out.push({
      kind: kind as ExtractedMemoryCandidate['kind'],
      subjectKey: r.subjectKey.trim(),
      subject: r.subject.trim().slice(0, 120),
      value: r.value.trim().slice(0, 500),
      appliesTo,
      basis,
      generatorVersion: typeof r.generatorVersion === 'string' ? r.generatorVersion : 'metadata-v1',
      validFrom: typeof r.validFrom === 'string' ? r.validFrom : ev.occurredAt,
      ...(r.operation === 'withdraw' ? { operation: 'withdraw' } : {}),
      ...(basis === 'verified_receipt' ? { trustedReceipt: true } : {}),
    });
  }
  return out;
}

export interface ConsolidationSummary {
  created: number;
  evolved: number;
  deduplicated: number;
  withdrawn: number;
  skipped: number;
  deferred?: number;
  rejected?: number;
}

function normalizeValue(text: string): string {
  return text.toLowerCase().replace(/[\s，,。；;！!：:、'"“”‘’()（）]+/g, ' ').trim();
}

function domainPrefixOf(subjectKey: string): string | null {
  const parts = subjectKey.split(':');
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  return `${parts[0]}:${parts[1]}:`;
}

export function insertCognitionProposal(
  store: MemoryCoreStore,
  ownerId: string,
  event: EventRecord,
  cand: ExtractedMemoryCandidate,
  status: 'shadow' | 'shadow_conflict' | 'rejected',
  reason: string | null,
  conflictMemoryId: string | null,
  nowIso: string
): string {
  const proposalId = `prop_${randomUUID()}`;
  store.db.prepare(
    `INSERT INTO cognition_proposals (proposal_id, owner_id, source_event_id, kind, subject_key, subject, value, applies_to, basis, generator_version, status, reason, conflict_memory_id, metadata_json, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    proposalId, ownerId, event.eventId, cand.kind, cand.subjectKey, cand.subject, cand.value,
    cand.appliesTo, cand.basis, cand.generatorVersion, status, reason, conflictMemoryId,
    cand.metadata ? JSON.stringify(cand.metadata) : null, nowIso
  );
  const action = status === 'shadow_conflict'
    ? 'cognition_proposal_deferred'
    : status === 'rejected'
      ? 'cognition_proposal_rejected'
      : 'cognition_proposal_shadow';
  store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
    .run(ownerId, action, JSON.stringify({ proposalId, eventId: event.eventId, subjectKey: cand.subjectKey, status, reason, conflictMemoryId }), nowIso);
  return proposalId;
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

export function consolidateExtractedCandidates(
  store: MemoryCoreStore,
  ownerId: string,
  event: EventRecord,
  candidates: readonly ExtractedMemoryCandidate[]
): ConsolidationSummary {
  const summary: ConsolidationSummary = {
    created: 0, evolved: 0, deduplicated: 0, withdrawn: 0, skipped: 0, deferred: 0, rejected: 0,
  };
  const nowIso = new Date().toISOString();
  for (const cand of candidates) {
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
        store.withdrawMemory(ownerId, existing.memoryId, existing.revision, `auto_withdraw:${event.eventId}`);
        summary.withdrawn += 1;
      } else {
        summary.skipped += 1;
      }
      continue;
    }

    const candMeta = cand.metadata ? { ...cand.metadata } as Record<string, unknown> : null;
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
      metadata: candMeta,
    });
    store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(ownerId, 'memory_auto_evolved', JSON.stringify({ memoryId: evolved.memoryId, fromRev: existing.revision, toRev: evolved.revision, eventId: event.eventId }), nowIso);
    summary.evolved += 1;
  }
  return summary;
}

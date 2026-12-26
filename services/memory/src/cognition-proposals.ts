import { randomUUID } from 'node:crypto';
import type { ExtractedMemoryCandidate } from './cognition-types.js';
import type { MemoryCoreStore } from './store.js';
import type { EventRecord, MemoryBasis } from './types.js';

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

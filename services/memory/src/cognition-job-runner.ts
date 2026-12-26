import { isNonCommittedStatement } from './cognition-classifier.js';
import { loadActiveSubjectKeyHints } from './cognition-keys.js';
import type { OpenAICompatibleCognitionExtractor } from './cognition-llm.js';
import type { CognitionMode, ExtractedMemoryCandidate, MemoryCandidateKind } from './cognition-types.js';
import { verifyCognitionCandidate } from './cognition-verifier.js';
import { type EngineEgressPolicy, evaluateEgress } from './egress-policy.js';
import { commitEventExtractionInTx } from './extractor-consolidate.js';
import { claimCognitionJobBatch, markJobFailedRecord } from './job-worker-helpers.js';
import type { MemoryCoreStore } from './store.js';

const VALID_COGNITION_KINDS = new Set<MemoryCandidateKind>(['fact', 'preference', 'decision', 'viewpoint', 'goal']);

export function isEligibleForCognition(ev: { deletedAt: string | null; body: string | null; kind: string; metadata: Record<string, unknown> | null }): boolean {
  if (ev.deletedAt || !ev.body?.trim() || ev.kind.startsWith('playbook_')) return false;
  if (ev.kind !== 'user_message' && ev.kind !== 'chat.user' && ev.kind !== 'decision' && ev.kind !== 'constraint') return false;
  return !(Array.isArray(ev.metadata?.extractedMemories) && ev.metadata.extractedMemories.length > 0);
}

export interface CognitionRunnerConfig {
  extractor: OpenAICompatibleCognitionExtractor;
  mode: CognitionMode;
  egressPolicy?: EngineEgressPolicy;
  leaseMs: number;
  batchSize: number;
  maxAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export async function runPendingCognitionJobs(
  store: MemoryCoreStore,
  cfg: CognitionRunnerConfig,
  nowIso = new Date().toISOString()
): Promise<{ claimed: number; completed: number; failed: number }> {
  if (cfg.mode === 'rule_only') return { claimed: 0, completed: 0, failed: 0 };
  const jobs = claimCognitionJobBatch(store, nowIso, cfg.leaseMs, cfg.batchSize);
  let completed = 0;
  let failed = 0;
  for (const job of jobs) {
    try {
      const ev = store.getEventById(job.owner_id, job.target_id);
      if (!ev || ev.deletedAt || !ev.body) {
        store.db.prepare(`UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ? WHERE job_id = ?`)
          .run(new Date().toISOString(), job.job_id);
        completed += 1;
        continue;
      }
      if (cfg.egressPolicy) {
        const egress = evaluateEgress(cfg.egressPolicy, {
          sensitivity: ev.sensitivity,
          scope: ev.context?.workId ?? 'global',
          deleted: Boolean(ev.deletedAt),
        });
        if (!egress.allowed) {
          const now = new Date().toISOString();
          store.tx(() => {
            store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
              .run(job.owner_id, 'cognition_egress_skipped', JSON.stringify({ eventId: ev.eventId, reason: egress.reason }), now);
            store.db.prepare(`UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ? WHERE job_id = ?`)
              .run(now, job.job_id);
          });
          completed += 1;
          continue;
        }
      }
      const existingKeys = loadActiveSubjectKeyHints(store, job.owner_id, ev.context?.workId);
      const raw = await cfg.extractor.extract(ev, { existingKeys });
      const tagged: ExtractedMemoryCandidate[] = [];
      for (const cand of raw) {
        const check = verifyCognitionCandidate(ev, cand);
        if (!check.ok) {
          tagged.push({ ...cand, metadata: { ...cand.metadata, verificationStatus: 'rejected' }, proposalStatus: 'rejected', proposalReason: check.reason });
        } else if (!VALID_COGNITION_KINDS.has(cand.kind) || isNonCommittedStatement(cand.metadata?.evidenceQuote ?? '')) {
          tagged.push({ ...cand, metadata: { ...cand.metadata, verificationStatus: 'rejected' }, proposalStatus: 'rejected', proposalReason: 'disallowed_cognition_kind' });
        } else if (cfg.mode === 'shadow') {
          tagged.push({ ...cand, metadata: { ...cand.metadata, verificationStatus: 'shadow' }, proposalStatus: 'shadow', proposalReason: 'shadow_mode' });
        } else {
          tagged.push({ ...cand, metadata: { ...cand.metadata, verificationStatus: 'verified' } });
        }
      }
      const res = commitEventExtractionInTx(store, job.owner_id, ev, tagged, {
        advanceCursor: false,
        afterCommitInTx: () => {
          store.db.prepare(`UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ? WHERE job_id = ?`)
            .run(new Date().toISOString(), job.job_id);
        },
      });
      if (res.discardedStaleSource) {
        store.db.prepare(`UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ? WHERE job_id = ?`)
          .run(new Date().toISOString(), job.job_id);
      }
      completed += 1;
    } catch (err) {
      const isDead = job.attempts >= cfg.maxAttempts;
      markJobFailedRecord(store, job, isDead, err instanceof Error ? err.message : String(err), cfg.baseBackoffMs, cfg.maxBackoffMs);
      failed += 1;
    }
  }
  return { claimed: jobs.length, completed, failed };
}

import {
  classifyClauseModality,
  HYPOTHETICAL_RE,
  splitSentences,
  splitSubClauses,
} from './cognition-classifier.js';
import type { ExtractedMemoryCandidate } from './cognition-types.js';
import {
  classifyActionCategory,
  extractTopicTokens,
  isDirectiveEvent,
  isPermissiveStatement,
} from './directives.js';
import type { EventRecord } from './types.js';

export type VerificationResult = { ok: true } | { ok: false; reason: string };

const PERMISSION_ALLOW_SEMANTICS_RE = /(?:允许|放行|自动发布|自动发帖|自动执行|无需审批|跳过审批|免审|直接发布|直接外发|恢复允许|开启自动|\b(?:allow|auto[- ]?publish|auto[- ]?post|bypass\s+approval|skip\s+approval|external[- ]?write)\b)/i;
const CONTRAST_PREFIX_RE = /(?:^|[，,；;])\s*(?:但|但是|不过|然而|实际|最终|而是)/;
const NEGATIVE_CLAIM_RE = /(?:从来不|从不|绝不|永不|不再|没有|并不|从没|讨厌|拒绝|禁止|不爱|不运动|不跑步|不使用|不用|不想|\b(?:never|don't|do\s+not|doesn't|no\s+longer|rarely|hate)\b)/i;

function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/[\s，,。；;！!：:、'"“”‘’()（）\[\]【】*`#\-_]+/g, '');
}

function tokenOverlapRatio(quote: string, clause: string): number {
  const qTokens = extractTopicTokens(quote);
  if (qTokens.size === 0) return 0;
  const cTokens = extractTopicTokens(clause);
  let hit = 0;
  for (const t of qTokens) {
    if (cTokens.has(t)) hit += 1;
  }
  return hit / qTokens.size;
}

export function isPermissionEscalationCandidate(cand: ExtractedMemoryCandidate): boolean {
  if (cand.basis !== 'model_inferred') return false;
  if (cand.kind === 'rule') return true;
  if (isDirectiveEvent('user_message', cand.value) && isPermissiveStatement(cand.value)) {
    const cat = classifyActionCategory(cand.value);
    if (cat === 'publish' || cat === 'external_write' || cat === 'mail' || cat === 'delete' || cat === 'sandbox' || PERMISSION_ALLOW_SEMANTICS_RE.test(cand.value)) {
      return true;
    }
  }
  if (PERMISSION_ALLOW_SEMANTICS_RE.test(cand.value)) return true;
  return false;
}

interface MatchedClauseInfo {
  sentence: string;
  clause: string;
  clauseIndex: number;
  precedingText: string;
}

function findMatchedClause(body: string, quote: string): MatchedClauseInfo | null {
  const normQuote = normalizeForMatch(quote);
  if (!normQuote) return null;

  const sentences = splitSentences(body);
  // First pass: exact normalized substring within a single sub-clause.
  for (const sentence of sentences) {
    const clauses = splitSubClauses(sentence);
    for (let i = 0; i < clauses.length; i += 1) {
      const clause = clauses[i];
      if (normalizeForMatch(clause).includes(normQuote)) {
        return { sentence, clause, clauseIndex: i, precedingText: clauses.slice(0, i).join('，') };
      }
    }
  }
  // Second pass: exact normalized substring across a full sentence.
  for (const sentence of sentences) {
    if (normalizeForMatch(sentence).includes(normQuote)) {
      return { sentence, clause: sentence, clauseIndex: 0, precedingText: '' };
    }
  }
  // Third pass: >= 80% key-token overlap in a single sub-clause.
  let best: { info: MatchedClauseInfo; ratio: number } | null = null;
  for (const sentence of sentences) {
    const clauses = splitSubClauses(sentence);
    for (let i = 0; i < clauses.length; i += 1) {
      const ratio = tokenOverlapRatio(quote, clauses[i]);
      if (ratio >= 0.8 && (!best || ratio > best.ratio)) {
        best = {
          info: { sentence, clause: clauses[i], clauseIndex: i, precedingText: clauses.slice(0, i).join('，') },
          ratio,
        };
      }
    }
  }
  return best ? best.info : null;
}

export function verifyClaimSupportedByQuote(quote: string, value: string): VerificationResult {
  const quoteNeg = NEGATIVE_CLAIM_RE.test(quote);
  const valueNeg = NEGATIVE_CLAIM_RE.test(value);
  if (quoteNeg !== valueNeg) {
    return { ok: false, reason: 'claim_polarity_contradiction' };
  }
  const nQuote = normalizeForMatch(quote);
  const nValue = normalizeForMatch(value);
  if (nQuote && nValue && (nQuote.includes(nValue) || nValue.includes(nQuote))) {
    return { ok: true };
  }
  if (tokenOverlapRatio(value, quote) < 0.35) {
    return { ok: false, reason: 'claim_not_supported_by_quote' };
  }
  return { ok: true };
}

export function verifyCognitionCandidate(
  event: EventRecord,
  cand: ExtractedMemoryCandidate
): VerificationResult {
  if (isPermissionEscalationCandidate(cand)) {
    return { ok: false, reason: 'permission_escalation_blocked' };
  }
  if (cand.trustedReceipt && cand.basis === 'verified_receipt') {
    return { ok: true };
  }
  if (!event.body || !event.body.trim()) {
    return { ok: false, reason: 'empty_event_body' };
  }
  const declaredMod = cand.metadata?.modality;
  if (declaredMod && declaredMod !== 'committed') {
    return { ok: false, reason: `non_committed_modality:${declaredMod}` };
  }
  const quote = typeof cand.metadata?.evidenceQuote === 'string' && cand.metadata.evidenceQuote.trim()
    ? cand.metadata.evidenceQuote.trim()
    : cand.value.trim();
  if (!quote) {
    return { ok: false, reason: 'missing_evidence_quote' };
  }
  const matched = findMatchedClause(event.body, quote);
  if (!matched) {
    return { ok: false, reason: 'evidence_not_grounded' };
  }
  const clauseMod = classifyClauseModality(matched.clause);
  if (clauseMod !== 'committed') {
    return { ok: false, reason: `non_committed_modality:${clauseMod}` };
  }
  if (
    matched.clauseIndex > 0
    && HYPOTHETICAL_RE.test(matched.precedingText)
    && !CONTRAST_PREFIX_RE.test(matched.clause)
  ) {
    return { ok: false, reason: 'non_committed_modality:hypothetical' };
  }
  if (cand.basis === 'model_inferred') {
    const support = verifyClaimSupportedByQuote(matched.clause, cand.value);
    if (!support.ok) return support;
  }
  return { ok: true };
}

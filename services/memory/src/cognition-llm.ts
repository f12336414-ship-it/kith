import {
  extractTargetObject,
  isNonCommittedStatement,
} from './cognition-classifier.js';
import {
  type ActiveKeyHint,
  loadActiveSubjectKeyHints,
  normalizeCognitionSubjectKey,
} from './cognition-keys.js';
import type {
  CognitionMetadata,
  CognitionMode,
  ExtractedMemoryCandidate,
  MemoryCandidateKind,
} from './cognition-types.js';
import { verifyCognitionCandidate } from './cognition-verifier.js';
import {
  type MemoryExtractorAdapter,
  type MemoryExtractorContext,
  RuleBasedMemoryExtractor,
} from './extractor.js';
import type { EventRecord } from './types.js';

const VALID_COGNITION_KINDS = new Set<MemoryCandidateKind>(['fact', 'preference', 'decision', 'viewpoint', 'goal']);
const VALID_MODALITIES = new Set(['committed', 'hypothetical', 'question', 'quoted', 'rejected', 'tentative']);

export interface OpenAICompatibleCognitionOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  version?: string;
  fetchImpl?: typeof fetch;
}

const COGNITION_SYSTEM_PROMPT = [
  'Extract ONLY committed, durable personal memories from the user event as JSON:',
  '{"items":[{"kind":"fact|preference|decision|viewpoint|goal","subjectKey":"...","subject":"...","value":"...","appliesTo":"global|workId","targetObject":"optional","rationale":"optional","evidenceQuote":"exact verbatim span from body","modality":"committed|hypothetical|question|quoted|tentative|rejected","replacesMention":"optional"}]}',
  'Rules:',
  '- Do NOT extract rules, permissions, or approval policies.',
  '- subjectKey MUST follow "<kind>:<snake_case_topic>:<appliesTo>" using lowercase letters, digits, underscores, and colons only (never "-", "/", or ".").',
  '- If existingKeys contains a matching topic for the same kind and appliesTo (update, refinement, or reversal), you MUST reuse that exact subjectKey.',
  '- Mark hypotheticals, questions, quotes, tentative thoughts, and rejected options with their true modality (never committed).',
  '- evidenceQuote MUST be copied verbatim from the user event body.',
  '- Return {"items":[]} for transient chatter.',
].join('\n');

export class OpenAICompatibleCognitionExtractor implements MemoryExtractorAdapter {
  readonly version: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAICompatibleCognitionOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.model = opts.model;
    this.apiKey = opts.apiKey;
    this.timeoutMs = Math.max(500, opts.timeoutMs ?? 15_000);
    this.version = opts.version ?? `cognition:${opts.model}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async extract(event: EventRecord, opts?: Partial<MemoryExtractorContext> & { existingKeys?: readonly ActiveKeyHint[] }): Promise<ExtractedMemoryCandidate[]> {
    if (event.deletedAt || !event.body?.trim() || event.kind.startsWith('playbook_')) return [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const existingKeys = opts?.existingKeys?.slice(0, 30) ?? [];
    const userPayload: Record<string, unknown> = {
      kind: event.kind, actor: event.actor, workId: event.context?.workId ?? 'global', body: event.body,
      ...(existingKeys.length > 0 ? { existingKeys } : {}),
    };
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: ctrl.signal,
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: COGNITION_SYSTEM_PROMPT },
            { role: 'user', content: JSON.stringify(userPayload) },
          ],
        }),
      });
      if (!res.ok) throw new Error(`Cognition HTTP ${res.status}`);
      const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
      const rawText = data.choices?.[0]?.message?.content ?? '{}';
      const parsed = JSON.parse(rawText) as { items?: unknown[] };
      if (!Array.isArray(parsed.items)) return [];
      const out: ExtractedMemoryCandidate[] = [];
      for (const row of parsed.items) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        const rawKind = String(r.kind ?? '');
        if (!['rule', 'schedule', 'decision', 'preference', 'fact', 'viewpoint', 'goal'].includes(rawKind)) continue;
        if (typeof r.subjectKey !== 'string' || typeof r.subject !== 'string' || typeof r.value !== 'string') continue;
        const appliesTo = typeof r.appliesTo === 'string' && r.appliesTo.trim()
          ? r.appliesTo.trim()
          : (event.context?.workId && event.context.workId !== 'main' ? event.context.workId : 'global');
        const modality = typeof r.modality === 'string' && VALID_MODALITIES.has(r.modality)
          ? (r.modality as CognitionMetadata['modality'])
          : undefined;
        const targetObject = typeof r.targetObject === 'string' && r.targetObject.trim()
          ? r.targetObject.trim()
          : (r.subjectKey.includes('database') ? extractTargetObject(r.value, 'database') : undefined);
        const metadata: CognitionMetadata = {
          ...(targetObject && targetObject !== 'default' ? { targetObject } : {}),
          ...(typeof r.rationale === 'string' && r.rationale.trim() ? { rationale: r.rationale.trim().slice(0, 300) } : {}),
          ...(typeof r.evidenceQuote === 'string' && r.evidenceQuote.trim() ? { evidenceQuote: r.evidenceQuote.trim().slice(0, 400) } : {}),
          ...(modality ? { modality } : {}),
          ...(typeof r.replacesMention === 'string' && r.replacesMention.trim() ? { replacesMention: r.replacesMention.trim().slice(0, 80) } : {}),
          verificationStatus: 'shadow',
        };
        const subject = r.subject.trim().slice(0, 120);
        const value = r.value.trim().slice(0, 500);
        const subjectKey = normalizeCognitionSubjectKey({
          rawKey: r.subjectKey, kind: rawKind as MemoryCandidateKind, appliesTo, subject, value, existingKeys,
        });
        out.push({
          kind: rawKind as MemoryCandidateKind,
          subjectKey,
          subject,
          value,
          appliesTo,
          basis: 'model_inferred',
          generatorVersion: this.version,
          validFrom: event.occurredAt,
          metadata,
        });
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface HybridMemoryExtractorOptions {
  primary?: MemoryExtractorAdapter;
  cognition?: OpenAICompatibleCognitionExtractor;
  mode?: CognitionMode;
}

export class HybridMemoryExtractor implements MemoryExtractorAdapter {
  readonly version: string;
  private readonly primary: MemoryExtractorAdapter;
  private readonly cognition?: OpenAICompatibleCognitionExtractor;
  private readonly mode: CognitionMode;
  private readonly pendingErrors = new Map<string, string>();

  constructor(opts: HybridMemoryExtractorOptions = {}) {
    this.primary = opts.primary ?? new RuleBasedMemoryExtractor();
    this.cognition = opts.cognition;
    this.mode = opts.mode ?? (opts.cognition ? 'shadow' : 'rule_only');
    this.version = this.cognition && this.mode !== 'rule_only'
      ? `${this.primary.version}+${this.cognition.version}:${this.mode}`
      : this.primary.version;
  }

  consumeFailure(eventId: string): string | undefined {
    const msg = this.pendingErrors.get(eventId);
    if (msg !== undefined) this.pendingErrors.delete(eventId);
    return msg;
  }

  async extract(event: EventRecord, ctx: MemoryExtractorContext): Promise<ExtractedMemoryCandidate[]> {
    const primaryCandidates = await this.primary.extract(event, ctx);
    if (!this.cognition || this.mode === 'rule_only') return primaryCandidates;
    if (event.deletedAt || !event.body?.trim() || event.kind.startsWith('playbook_')) return primaryCandidates;
    if (event.kind !== 'user_message' && event.kind !== 'chat.user' && event.kind !== 'decision' && event.kind !== 'constraint') {
      return primaryCandidates;
    }
    if (Array.isArray(event.metadata?.extractedMemories) && event.metadata.extractedMemories.length > 0) {
      return primaryCandidates;
    }

    let llmCandidates: ExtractedMemoryCandidate[];
    try {
      const existingKeys = loadActiveSubjectKeyHints(ctx.store, ctx.ownerId, event.context?.workId);
      llmCandidates = await this.cognition.extract(event, { existingKeys });
      this.pendingErrors.delete(event.eventId);
    } catch (err) {
      // Pure extractor: buffer failure so commitEventExtractionInTx logs only if source is still live.
      this.pendingErrors.set(event.eventId, err instanceof Error ? err.message : String(err));
      return primaryCandidates;
    }

    const seen = new Set(primaryCandidates.map((c) => `${c.subjectKey}|${c.appliesTo}`));
    const merged = [...primaryCandidates];

    for (const cand of llmCandidates) {
      const check = verifyCognitionCandidate(event, cand);
      if (!check.ok) {
        merged.push({
          ...cand,
          metadata: { ...cand.metadata, verificationStatus: 'rejected' },
          proposalStatus: 'rejected',
          proposalReason: check.reason,
        });
        continue;
      }
      if (!VALID_COGNITION_KINDS.has(cand.kind) || isNonCommittedStatement(cand.metadata?.evidenceQuote ?? '')) {
        merged.push({
          ...cand,
          metadata: { ...cand.metadata, verificationStatus: 'rejected' },
          proposalStatus: 'rejected',
          proposalReason: 'disallowed_cognition_kind',
        });
        continue;
      }
      if (this.mode === 'shadow') {
        merged.push({
          ...cand,
          metadata: { ...cand.metadata, verificationStatus: 'shadow' },
          proposalStatus: 'shadow',
          proposalReason: 'shadow_mode',
        });
        continue;
      }
      const key = `${cand.subjectKey}|${cand.appliesTo}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({
        ...cand,
        metadata: { ...cand.metadata, verificationStatus: 'verified' },
      });
    }
    return merged;
  }
}

export function buildMemoryExtractorFromConfig(opts: {
  extractor?: MemoryExtractorAdapter;
  cognitionUrl?: string;
  cognitionModel?: string;
  cognitionApiKey?: string;
  cognitionMode?: CognitionMode;
  cognitionTimeoutMs?: number;
}): MemoryExtractorAdapter {
  const mode = opts.cognitionMode ?? 'shadow';
  const primary = opts.extractor ?? new RuleBasedMemoryExtractor();
  if (!opts.cognitionUrl || !opts.cognitionModel || mode === 'rule_only') {
    return primary;
  }
  const cognition = new OpenAICompatibleCognitionExtractor({
    baseUrl: opts.cognitionUrl,
    model: opts.cognitionModel,
    apiKey: opts.cognitionApiKey,
    timeoutMs: opts.cognitionTimeoutMs,
  });
  return new HybridMemoryExtractor({ primary, cognition, mode });
}

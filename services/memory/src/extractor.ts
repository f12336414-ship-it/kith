import {
  buildSubjectKey, classifyClauseModality, DECISION_CUE_RE, extractTargetObject, hasMultiTargetDecision,
  isNonCommittedStatement, splitDecisionSlices, splitSentences, splitSubClauses, targetObjectLabel,
} from './cognition-classifier.js';
import type { ExtractedMemoryCandidate } from './cognition-types.js';
import { extractConstraintSummary, resolveDirectiveTargets } from './constraints.js';
import {
  classifyActionCategory, extractTopicTokens, isDirectiveEvent, isPermissiveStatement, isRestrictiveDirective, resolveDirectivePolarity,
} from './directives.js';
import { parseMetadataCandidates } from './cognition-proposals.js';
import {
  consolidateExtractedCandidates, type ConsolidationSummary,
} from './extractor-consolidate.js';
import type { MemoryCoreStore } from './store.js';
import type { EventRecord } from './types.js';

export { consolidateExtractedCandidates, type ConsolidationSummary, type ExtractedMemoryCandidate };

export interface MemoryExtractorContext {
  store: MemoryCoreStore;
  ownerId: string;
}

export interface MemoryExtractorAdapter {
  readonly version: string;
  extract(event: EventRecord, ctx: MemoryExtractorContext): Promise<ExtractedMemoryCandidate[]>;
  consumeFailure?(eventId: string): string | undefined;
}

const SCHEDULE_CUE_RE = /(?:每天|每日|每周|每小时|定时|发布窗口|几点|\b(?:daily|weekly|every\s+day)\b|\b\d{1,2}:\d{2}\b)/i;
const PREFERENCE_CUE_RE = /(?:我喜欢|我偏好|默认用|统一用|偏好|原则|以后一律|始终保持|\b(?:prefer|always\s+use|default\s+to)\b)/i;

const DOMAIN_TOPICS: ReadonlyArray<{ key: string; label: string; re: RegExp }> = [
  { key: 'database', label: '数据库选型', re: /(?:sqlite|postgres(?:ql)?|mysql|mariadb|mongodb|duckdb|clickhouse|redis|milvus|qdrant|数据库|主库|主数据库|业务库|分析库|数仓|缓存)/i },
  { key: 'browser', label: '浏览器方案', re: /(?:chrome|chromium|cdp|playwright|browser-use|浏览器)/i },
  { key: 'sandbox', label: '沙箱方案', re: /(?:sandbox|docker|wsl|monty|srt|沙箱)/i },
  { key: 'memory_engine', label: '记忆引擎', re: /(?:hindsight|mem0|zep|记忆引擎|向量库)/i },
  { key: 'model', label: '模型选型', re: /(?:claude|gemini|gpt|openai|anthropic|模型)/i },
  { key: 'style', label: '表达偏好', re: /(?:语气|风格|格式|简洁|直接|中文|英文|奉承|sycophancy)/i },
];

function detectTopic(text: string, metaSubjectKey?: unknown): { key: string; label: string } {
  if (typeof metaSubjectKey === 'string' && metaSubjectKey.trim()) {
    const clean = metaSubjectKey.trim().toLowerCase().replace(/[^a-z0-9:_-]+/g, '_').slice(0, 64);
    return { key: clean, label: clean };
  }
  for (const t of DOMAIN_TOPICS) {
    if (t.re.test(text)) return { key: t.key, label: t.label };
  }
  const tokens = [...extractTopicTokens(text)].sort().slice(0, 4);
  const key = tokens.length > 0 ? tokens.join('_').slice(0, 48) : 'general';
  return { key, label: tokens.length > 0 ? tokens.slice(0, 2).join(' ') : '长期共识' };
}

function findCommittedRuleQuote(body: string, polarity: 'forbid' | 'allow'): string {
  const matcher = polarity === 'forbid' ? isRestrictiveDirective : isPermissiveStatement;
  for (const sentence of splitSentences(body)) {
    for (const part of splitSubClauses(sentence)) {
      if (matcher(part) && !isNonCommittedStatement(part) && classifyClauseModality(part) === 'committed') return part;
    }
    if (matcher(sentence) && !isNonCommittedStatement(sentence) && classifyClauseModality(sentence) === 'committed') return sentence;
  }
  return body.trim();
}

export class RuleBasedMemoryExtractor implements MemoryExtractorAdapter {
  readonly version = 'rule-v2';

  async extract(event: EventRecord, ctx: MemoryExtractorContext): Promise<ExtractedMemoryCandidate[]> {
    if (event.deletedAt || !event.body || !event.body.trim()) return [];
    if (event.kind.startsWith('playbook_')) return [];

    const metaCandidates = parseMetadataCandidates(event);
    if (metaCandidates.length > 0) return metaCandidates;

    const body = event.body.trim();
    if (event.kind === 'memory_doc') return this.extractFromMemoryDoc(event, body);
    if (event.kind !== 'user_message' && event.kind !== 'chat.user' && event.kind !== 'constraint' && event.kind !== 'decision') {
      return [];
    }

    const out: ExtractedMemoryCandidate[] = [];
    const seenKeys = new Set<string>();
    const push = (c: ExtractedMemoryCandidate) => {
      const k = `${c.subjectKey}|${c.appliesTo}`;
      if (seenKeys.has(k)) return;
      seenKeys.add(k);
      out.push(c);
    };

    const sentences = splitSentences(body);
    const hasCommittedRule = sentences.some(
      (s) => (!isNonCommittedStatement(s) && classifyClauseModality(s) === 'committed')
        || splitSubClauses(s).some((p) => (isRestrictiveDirective(p) || isPermissiveStatement(p)) && classifyClauseModality(p) === 'committed')
    );

    if (isDirectiveEvent(event.kind, body) && hasCommittedRule) {
      const polarity = resolveDirectivePolarity(body);
      if (polarity) {
        const summary = extractConstraintSummary(body, polarity);
        const cat = classifyActionCategory(summary);
        const { targets, excludedScopes } = resolveDirectiveTargets(ctx.store.db, ctx.ownerId, event.context?.workId, body);
        const suffix = excludedScopes.length > 0 ? `（例外：${excludedScopes.join('、')}）` : '';
        const evidenceQuote = findCommittedRuleQuote(body, polarity);
        for (const appliesTo of targets) {
          const topicKey = cat !== 'general' ? cat : detectTopic(summary, event.metadata?.subjectKey).key;
          push({
            kind: 'rule',
            subjectKey: `policy:${topicKey}:${appliesTo}`,
            subject: cat !== 'general' ? `${cat} 执行策略` : '用户约束规则',
            value: `${polarity === 'forbid' ? '禁止/需确认' : '允许'}：${summary}${suffix}`.slice(0, 400),
            appliesTo,
            basis: 'user_explicit',
            generatorVersion: this.version,
            validFrom: event.occurredAt,
            metadata: { modality: 'committed', evidenceQuote, verificationStatus: 'verified' },
          });
        }
      }
    }

    for (const sentence of sentences) {
      if (isNonCommittedStatement(sentence) || classifyClauseModality(sentence) !== 'committed') continue;
      if (SCHEDULE_CUE_RE.test(sentence)) {
        const cat = classifyActionCategory(sentence);
        const { targets } = resolveDirectiveTargets(ctx.store.db, ctx.ownerId, event.context?.workId, sentence);
        const cleanSched = sentence.replace(/[。]+$/, '');
        for (const appliesTo of targets) {
          push({
            kind: 'schedule',
            subjectKey: `schedule:${cat}:${appliesTo}`,
            subject: cat !== 'general' ? `${cat} 定时安排` : '定时安排',
            value: cleanSched.slice(0, 300),
            appliesTo,
            basis: 'user_explicit',
            generatorVersion: this.version,
            validFrom: event.occurredAt,
            metadata: { modality: 'committed', evidenceQuote: cleanSched, verificationStatus: 'verified' },
          });
        }
      }
      const isForcedDec = event.kind === 'decision';
      const topic = detectTopic(sentence, event.metadata?.subjectKey);
      if (isForcedDec || DECISION_CUE_RE.test(sentence) || hasMultiTargetDecision(sentence, topic.key)) {
        for (const slice of splitDecisionSlices(sentence, topic.key, isForcedDec)) {
          const { targets } = resolveDirectiveTargets(ctx.store.db, ctx.ownerId, event.context?.workId, slice.text);
          const appliesTo = targets[0] ?? 'global';
          const sliceTopic = detectTopic(slice.text, event.metadata?.subjectKey);
          const domainKey = sliceTopic.key !== 'general' ? sliceTopic.key : topic.key;
          const targetObj = slice.targetObject !== 'default' ? slice.targetObject : extractTargetObject(slice.text, domainKey);
          push({
            kind: 'decision',
            subjectKey: buildSubjectKey('decision', domainKey, targetObj, appliesTo),
            subject: targetObjectLabel(domainKey, targetObj, sliceTopic.label),
            value: slice.text.slice(0, 400),
            appliesTo,
            basis: 'user_explicit',
            generatorVersion: this.version,
            validFrom: event.occurredAt,
            metadata: {
              targetObject: targetObj,
              ...(slice.rationale ? { rationale: slice.rationale } : {}),
              ...(slice.replacesMention ? { replacesMention: slice.replacesMention } : {}),
              evidenceQuote: slice.evidenceQuote,
              modality: 'committed',
              verificationStatus: 'verified',
            },
          });
        }
      } else if (PREFERENCE_CUE_RE.test(sentence)) {
        const { targets } = resolveDirectiveTargets(ctx.store.db, ctx.ownerId, event.context?.workId, sentence);
        const appliesTo = targets[0] ?? 'global';
        const targetObj = extractTargetObject(sentence, topic.key);
        const cleanVal = sentence.replace(/[。]+$/, '').slice(0, 400);
        push({
          kind: 'preference',
          subjectKey: buildSubjectKey('preference', topic.key, targetObj, appliesTo),
          subject: targetObjectLabel(topic.key, targetObj, topic.label),
          value: cleanVal,
          appliesTo,
          basis: 'user_explicit',
          generatorVersion: this.version,
          validFrom: event.occurredAt,
          metadata: { targetObject: targetObj, evidenceQuote: cleanVal, modality: 'committed', verificationStatus: 'verified' },
        });
      }
    }
    return out;
  }

  private extractFromMemoryDoc(event: EventRecord, body: string): ExtractedMemoryCandidate[] {
    const relPath = typeof event.metadata?.relPath === 'string' ? event.metadata.relPath : '';
    if (relPath !== 'memory/core.md') return [];
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[-*]\s+/.test(l));
    const out: ExtractedMemoryCandidate[] = [];
    for (const line of lines.slice(0, 20)) {
      const value = line.replace(/^[-*]\s+/, '').trim();
      if (value.length < 4 || value.length > 300 || isNonCommittedStatement(value)) continue;
      const topic = detectTopic(value);
      out.push({
        kind: 'preference',
        subjectKey: `doc:${topic.key}:global`,
        subject: topic.label,
        value,
        appliesTo: 'global',
        basis: 'user_explicit',
        generatorVersion: this.version,
        validFrom: event.occurredAt,
        metadata: { modality: 'committed', evidenceQuote: value, verificationStatus: 'verified' },
      });
    }
    return out;
  }
}

export interface OpenAICompatibleExtractorOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  version?: string;
  fetchImpl?: typeof fetch;
}

export class OpenAICompatibleMemoryExtractor implements MemoryExtractorAdapter {
  readonly version: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAICompatibleExtractorOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.model = opts.model;
    this.apiKey = opts.apiKey;
    this.timeoutMs = Math.max(500, opts.timeoutMs ?? 15_000);
    this.version = opts.version ?? `llm:${opts.model}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async extract(event: EventRecord): Promise<ExtractedMemoryCandidate[]> {
    if (event.deletedAt || !event.body?.trim() || event.kind.startsWith('playbook_')) return [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST', headers, signal: ctrl.signal,
        body: JSON.stringify({
          model: this.model, temperature: 0, response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'Extract durable personal memories as JSON {"items":[{"kind":"rule|schedule|decision|preference|fact","subjectKey":"...","subject":"...","value":"...","appliesTo":"global|workId","evidenceQuote":"..."}]}. Return empty items for transient chatter.' },
            { role: 'user', content: JSON.stringify({ kind: event.kind, actor: event.actor, workId: event.context?.workId ?? 'global', body: event.body }) },
          ],
        }),
      });
      if (!res.ok) throw new Error(`Extractor HTTP ${res.status}`);
      const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
      const parsed = JSON.parse(data.choices?.[0]?.message?.content ?? '{}') as { items?: unknown[] };
      if (!Array.isArray(parsed.items)) return [];
      const out: ExtractedMemoryCandidate[] = [];
      for (const row of parsed.items) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        if (!['rule', 'schedule', 'decision', 'preference', 'fact'].includes(String(r.kind))) continue;
        if (typeof r.subjectKey !== 'string' || typeof r.subject !== 'string' || typeof r.value !== 'string') continue;
        out.push({
          kind: r.kind as ExtractedMemoryCandidate['kind'],
          subjectKey: r.subjectKey.trim(), subject: r.subject.trim().slice(0, 120), value: r.value.trim().slice(0, 500),
          appliesTo: typeof r.appliesTo === 'string' && r.appliesTo.trim() ? r.appliesTo.trim() : 'global',
          basis: 'model_inferred', generatorVersion: this.version, validFrom: event.occurredAt,
          metadata: typeof r.evidenceQuote === 'string' ? { evidenceQuote: r.evidenceQuote.trim() } : undefined,
        });
      }
      return out;
    } finally { clearTimeout(timer); }
  }
}

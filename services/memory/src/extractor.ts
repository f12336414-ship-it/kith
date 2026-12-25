import {
  classifyActionCategory,
  extractTopicTokens,
  hasTopicOverlap,
  isDirectiveEvent,
  isPermissiveStatement,
  isRestrictiveDirective,
} from './directives.js';
import { extractConstraintSummary, resolveDirectiveTargets } from './constraints.js';
import type { MemoryCoreStore } from './store.js';
import { mapMemoryRow } from './row-mappers.js';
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

export interface MemoryExtractorContext {
  store: MemoryCoreStore;
  ownerId: string;
}

export interface MemoryExtractorAdapter {
  readonly version: string;
  extract(event: EventRecord, ctx: MemoryExtractorContext): Promise<ExtractedMemoryCandidate[]>;
}

export interface ConsolidationSummary {
  created: number;
  evolved: number;
  deduplicated: number;
  withdrawn: number;
  skipped: number;
}

const SCHEDULE_CUE_RE = /(?:每天|每日|每周|每小时|定时|发布窗口|几点|\b(?:daily|weekly|every\s+day)\b|\b\d{1,2}:\d{2}\b)/i;
const DECISION_CUE_RE = /(?:我决定|决定用|选择用|改用|换成|改为|不再用|不再使用|最终选择|采纳|定方案|\b(?:decided?\s+to|switched?\s+to|migrate\s+to)\b)/i;
const PREFERENCE_CUE_RE = /(?:我喜欢|我偏好|默认用|统一用|偏好|原则|以后一律|始终保持|\b(?:prefer|always\s+use|default\s+to)\b)/i;

const DOMAIN_TOPICS: ReadonlyArray<{ key: string; label: string; re: RegExp }> = [
  { key: 'database', label: '数据库选型', re: /(?:sqlite|postgres(?:ql)?|mysql|mariadb|mongodb|数据库)/i },
  { key: 'browser', label: '浏览器方案', re: /(?:chrome|chromium|cdp|playwright|browser-use|浏览器)/i },
  { key: 'sandbox', label: '沙箱方案', re: /(?:sandbox|docker|wsl|monty|srt|沙箱)/i },
  { key: 'memory_engine', label: '记忆引擎', re: /(?:hindsight|mem0|zep|记忆引擎|向量库)/i },
  { key: 'model', label: '模型选型', re: /(?:claude|gemini|gpt|openai|anthropic|模型)/i },
  { key: 'style', label: '表达偏好', re: /(?:语气|风格|格式|简洁|直接|中文|英文|奉承|sycophancy)/i },
];

function normalizeValue(text: string): string {
  return text.toLowerCase().replace(/[\s，,。；;！!：:、'"“”‘’()（）]+/g, ' ').trim();
}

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

function extractClauses(body: string): string[] {
  return body.split(/[。\r\n]+/).map((s) => s.trim()).filter(Boolean);
}

function parseMetadataCandidates(ev: EventRecord): ExtractedMemoryCandidate[] {
  const raw = ev.metadata?.extractedMemories;
  if (!Array.isArray(raw)) return [];
  const out: ExtractedMemoryCandidate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const kind = String(r.kind ?? '');
    if (!['rule', 'schedule', 'decision', 'preference', 'fact'].includes(kind)) continue;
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
    });
  }
  return out;
}

export class RuleBasedMemoryExtractor implements MemoryExtractorAdapter {
  readonly version = 'rule-v1';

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

    if (isDirectiveEvent(event.kind, body)) {
      const polarity: 'forbid' | 'allow' | null = isRestrictiveDirective(body)
        ? 'forbid'
        : isPermissiveStatement(body) ? 'allow' : null;
      if (polarity) {
        const summary = extractConstraintSummary(body, polarity);
        const cat = classifyActionCategory(summary);
        const { targets, excludedScopes } = resolveDirectiveTargets(ctx.store.db, ctx.ownerId, event.context?.workId, body);
        const suffix = excludedScopes.length > 0 ? `（例外：${excludedScopes.join('、')}）` : '';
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
          });
        }
      }
    }

    for (const clause of extractClauses(body)) {
      if (SCHEDULE_CUE_RE.test(clause)) {
        const cat = classifyActionCategory(clause);
        const { targets } = resolveDirectiveTargets(ctx.store.db, ctx.ownerId, event.context?.workId, body);
        for (const appliesTo of targets) {
          push({
            kind: 'schedule',
            subjectKey: `schedule:${cat}:${appliesTo}`,
            subject: cat !== 'general' ? `${cat} 定时安排` : '定时安排',
            value: clause.slice(0, 300),
            appliesTo,
            basis: 'user_explicit',
            generatorVersion: this.version,
            validFrom: event.occurredAt,
          });
        }
      }
      const isDec = event.kind === 'decision' || DECISION_CUE_RE.test(clause);
      const isPref = PREFERENCE_CUE_RE.test(clause);
      if (isDec || isPref) {
        const kind = isDec ? 'decision' : 'preference';
        const topic = detectTopic(clause, event.metadata?.subjectKey);
        const { targets } = resolveDirectiveTargets(ctx.store.db, ctx.ownerId, event.context?.workId, clause);
        const appliesTo = targets[0] ?? 'global';
        push({
          kind,
          subjectKey: `${kind}:${topic.key}:${appliesTo}`,
          subject: topic.label,
          value: clause.slice(0, 400),
          appliesTo,
          basis: 'user_explicit',
          generatorVersion: this.version,
          validFrom: event.occurredAt,
        });
      }
    }
    return out;
  }

  private extractFromMemoryDoc(event: EventRecord, body: string): ExtractedMemoryCandidate[] {
    const relPath = typeof event.metadata?.relPath === 'string' ? event.metadata.relPath : '';
    if (relPath.startsWith('memory/projects/')) return [];
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[-*]\s+/.test(l));
    const out: ExtractedMemoryCandidate[] = [];
    for (const line of lines.slice(0, 20)) {
      const value = line.replace(/^[-*]\s+/, '').trim();
      if (value.length < 4 || value.length > 300) continue;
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
        method: 'POST',
        headers,
        signal: ctrl.signal,
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'Extract durable personal memories as JSON {"items":[{"kind":"rule|schedule|decision|preference|fact","subjectKey":"...","subject":"...","value":"...","appliesTo":"global|workId"}]}. Return empty items for transient chatter.' },
            { role: 'user', content: JSON.stringify({ kind: event.kind, actor: event.actor, workId: event.context?.workId ?? 'global', body: event.body }) },
          ],
        }),
      });
      if (!res.ok) throw new Error(`Extractor HTTP ${res.status}`);
      const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
      const rawText = data.choices?.[0]?.message?.content ?? '{}';
      const parsed = JSON.parse(rawText) as { items?: unknown[] };
      if (!Array.isArray(parsed.items)) return [];
      const out: ExtractedMemoryCandidate[] = [];
      for (const row of parsed.items) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        if (!['rule', 'schedule', 'decision', 'preference', 'fact'].includes(String(r.kind))) continue;
        if (typeof r.subjectKey !== 'string' || typeof r.subject !== 'string' || typeof r.value !== 'string') continue;
        out.push({
          kind: r.kind as ExtractedMemoryCandidate['kind'],
          subjectKey: r.subjectKey.trim(),
          subject: r.subject.trim().slice(0, 120),
          value: r.value.trim().slice(0, 500),
          appliesTo: typeof r.appliesTo === 'string' && r.appliesTo.trim() ? r.appliesTo.trim() : 'global',
          basis: 'model_inferred',
          generatorVersion: this.version,
          validFrom: event.occurredAt,
        });
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  }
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

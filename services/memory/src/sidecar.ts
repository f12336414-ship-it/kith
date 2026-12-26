import { DEFAULT_LOCAL_EGRESS_POLICY, type EngineEgressPolicy } from './egress-policy.js';
import { MemoryError, type Sensitivity, type SidecarCandidate } from './types.js';

export interface EngineCapabilities {
  lexical?: boolean; vector?: boolean; graph?: boolean;
  temporal?: boolean; reflect?: boolean; extract?: boolean;
}

export interface SidecarIngestItem {
  targetKind: 'event' | 'memory'; targetId: string; revision?: number; text: string;
  occurredAt?: string; workId?: string; sensitivity?: Sensitivity; metadata?: Record<string, unknown>;
}
export interface SidecarReflectResult { text: string; citedIds: string[]; }
export interface SidecarRemovalVerification { clean: boolean; residualIds: string[]; detail?: string; }
export interface SidecarCallOptions { signal?: AbortSignal; timeoutMs?: number; }
export type SidecarCallStatus = 'ok' | 'timeout' | 'error' | 'disabled' | 'quarantined';
export interface SidecarTelemetrySnapshot {
  status: SidecarCallStatus; lastSuccessAt: string | null; lastErrorAt: string | null;
  lastError: string | null; lastLatencyMs: number | null;
}

export class SidecarTelemetryTracker {
  private status: SidecarCallStatus;
  private lastSuccessAt: string | null = null;
  private lastErrorAt: string | null = null;
  private lastError: string | null = null;
  private lastLatencyMs: number | null = null;
  constructor(configured = false) { this.status = configured ? 'ok' : 'disabled'; }
  recordSuccess(latencyMs: number): void {
    this.status = 'ok';
    this.lastSuccessAt = new Date().toISOString();
    this.lastLatencyMs = Math.max(0, Math.round(latencyMs));
  }
  recordFailure(status: Exclude<SidecarCallStatus, 'ok'>, latencyMs: number | null, err?: unknown): void {
    this.status = status;
    this.lastErrorAt = new Date().toISOString();
    if (latencyMs !== null) this.lastLatencyMs = Math.max(0, Math.round(latencyMs));
    if (err !== undefined) this.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 240);
  }
  recordSkipped(status: 'disabled' | 'quarantined'): void { this.status = status; }
  snapshot(): SidecarTelemetrySnapshot {
    return { status: this.status, lastSuccessAt: this.lastSuccessAt, lastErrorAt: this.lastErrorAt, lastError: this.lastError, lastLatencyMs: this.lastLatencyMs };
  }
}

export interface SidecarEngineAdapter {
  readonly name: string;
  capabilities?: EngineCapabilities;
  egressPolicy?: EngineEgressPolicy;
  clearBank?(ownerId: string): Promise<void>;
  ingestBatch?(ownerId: string, items: readonly SidecarIngestItem[]): Promise<{ count: number }>;
  ingest(ownerId: string, item: SidecarIngestItem): Promise<{ docId: string }>;
  recall(ownerId: string, query: string, limit?: number, opts?: SidecarCallOptions): Promise<SidecarCandidate[]>;
  reflect(ownerId: string, query: string, maxChars?: number, opts?: SidecarCallOptions): Promise<SidecarReflectResult | null>;
  remove(ownerId: string, targetKind: 'event' | 'memory', targetId: string, revision?: number): Promise<void>;
  verifyRemoval(ownerId: string, targetKind: 'event' | 'memory', targetId: string, revision?: number): Promise<SidecarRemovalVerification>;
  rebuildBank(ownerId: string, items: readonly SidecarIngestItem[]): Promise<{ rebuiltCount: number }>;
}

export class SidecarError extends MemoryError {
  constructor(code: string, message: string, statusCode = 502, public readonly retryable = true) {
    super(code, message, statusCode);
    this.name = 'SidecarError';
  }
}

export interface HindsightAdapterOptions {
  baseUrl: string; apiKey?: string; timeoutMs?: number;
  bankIdForOwner?: (ownerId: string) => string; fetchImpl?: typeof fetch;
  capabilities?: EngineCapabilities; egressPolicy?: EngineEgressPolicy;
}

export function sidecarDocId(targetKind: 'event' | 'memory', targetId: string, revision?: number): string {
  return revision !== undefined ? `${targetKind}:${targetId}:r${revision}` : `${targetKind}:${targetId}`;
}

function parseDocRef(raw: unknown): { targetKind: 'event' | 'memory'; targetId: string; revision?: number } | null {
  if (typeof raw !== 'string') return null;
  const m = /^(event|memory):(.+?)(?::r(\d+))?$/.exec(raw);
  return m ? { targetKind: m[1] as 'event' | 'memory', targetId: m[2], ...(m[3] !== undefined ? { revision: Number(m[3]) } : {}) } : null;
}

function parseRevision(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);
  return undefined;
}

function stringifyMetadata(meta: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'object') out[k] = JSON.stringify(v);
    else out[k] = String(v);
  }
  return out;
}

function numOrNull(v: unknown): number | null | undefined {
  if (v === null) return null;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function extractScores(row: Record<string, unknown>): Pick<SidecarCandidate, 'score' | 'final' | 'semantic' | 'keyword' | 'reranker'> {
  const scores = row.scores && typeof row.scores === 'object' ? (row.scores as Record<string, unknown>) : null;
  const final = scores ? numOrNull(scores.final) : undefined;
  const semantic = scores ? numOrNull(scores.semantic) : undefined;
  const keyword = scores ? numOrNull(scores.keyword) : undefined;
  const reranker = scores ? numOrNull(scores.reranker) : undefined;
  const score = typeof final === 'number' ? final : (typeof row.score === 'number' && Number.isFinite(row.score) ? row.score : 0.5);
  return { score, ...(typeof final === 'number' ? { final } : {}), ...(semantic !== undefined ? { semantic } : {}), ...(keyword !== undefined ? { keyword } : {}), ...(reranker !== undefined ? { reranker } : {}) };
}

function extractCitedIds(data: Record<string, unknown>): string[] {
  const entries: unknown[] = [];
  const basedOn = data.based_on;
  if (basedOn && typeof basedOn === 'object' && !Array.isArray(basedOn)) {
    const bo = basedOn as Record<string, unknown>;
    for (const key of ['memories', 'mental_models', 'directives']) {
      if (Array.isArray(bo[key])) entries.push(...bo[key]);
    }
  } else if (Array.isArray(basedOn)) {
    entries.push(...basedOn);
  }
  if (entries.length === 0) {
    const fallback = data.cited_ids ?? data.citations;
    if (Array.isArray(fallback)) entries.push(...fallback);
  }
  const citedIds: string[] = [];
  for (const entry of entries) {
    let id: unknown;
    if (typeof entry === 'string') id = entry;
    else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const meta = (rec.metadata && typeof rec.metadata === 'object' ? rec.metadata : {}) as Record<string, unknown>;
      const ref = parseDocRef(rec.document_id ?? meta.document_id);
      id = meta.target_id ?? rec.target_id ?? ref?.targetId ?? rec.document_id ?? rec.id;
    }
    if (typeof id === 'string' && id && !citedIds.includes(id)) citedIds.push(id);
  }
  return citedIds;
}

function strArr(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  if (typeof v === 'string' && v.startsWith('[')) {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []; }
    catch { return []; }
  }
  return [];
}

function itemReferencesTarget(item: Record<string, unknown>, targetKind: 'event' | 'memory', targetId: string, docId: string, revision?: number): boolean {
  const meta = (item.metadata && typeof item.metadata === 'object' ? item.metadata : {}) as Record<string, unknown>;
  const ids = [item.document_id, item.doc_id, item.id, item.target_id, meta.document_id, meta.target_id, meta.source_id, meta.source_event_id, meta.source_memory_id].filter((v): v is string => typeof v === 'string');
  const refs = [...strArr(item.source_ids), ...strArr(item.source_event_ids), ...strArr(item.source_fact_ids), ...strArr(item.derived_from), ...strArr(meta.source_event_ids), ...strArr(meta.source_memory_ids), ...strArr(meta.source_fact_ids), ...strArr(meta.derived_from)];
  const text = typeof item.text === 'string' ? item.text : (typeof item.content === 'string' ? item.content : '');
  if (revision !== undefined) {
    return ids.some((c) => c === docId || c.startsWith(`${docId}:`)) || refs.some((r) => r === docId) || text.includes(docId);
  }
  const baseDocId = `${targetKind}:${targetId}`;
  return ids.some((c) => c === docId || c === targetId || c === baseDocId || c.startsWith(`${docId}:`) || c.startsWith(`${baseDocId}:`))
    || refs.some((r) => r === docId || r === targetId || r === baseDocId) || text.includes(docId) || text.includes(targetId);
}

const DEFAULT_HINDSIGHT_CAPS: EngineCapabilities = Object.freeze({
  lexical: true, vector: true, graph: true, temporal: true, reflect: true, extract: true,
});

export class HindsightHttpAdapter implements SidecarEngineAdapter {
  readonly name = 'hindsight-http';
  readonly capabilities: EngineCapabilities;
  readonly egressPolicy: EngineEgressPolicy;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly apiKey?: string;
  private readonly bankIdForOwner: (ownerId: string) => string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HindsightAdapterOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = Math.max(50, opts.timeoutMs ?? 5000);
    this.apiKey = opts.apiKey;
    this.bankIdForOwner = opts.bankIdForOwner ?? ((ownerId) => encodeURIComponent(ownerId));
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.capabilities = opts.capabilities ?? DEFAULT_HINDSIGHT_CAPS;
    this.egressPolicy = opts.egressPolicy ?? DEFAULT_LOCAL_EGRESS_POLICY;
  }

  private bankPath(ownerId: string): string {
    return `/v1/default/banks/${this.bankIdForOwner(ownerId)}`;
  }

  private async request(method: string, pathname: string, body?: unknown, allow404 = false, opts?: SidecarCallOptions): Promise<{ status: number; data: Record<string, unknown> | null }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts?.timeoutMs !== undefined ? Math.max(1, opts.timeoutMs) : this.timeoutMs);
    const signal = opts?.signal ? AbortSignal.any([opts.signal, ctrl.signal]) : ctrl.signal;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${pathname}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal });
      if (allow404 && res.status === 404) return { status: 404, data: null };
      const text = await res.text();
      if (!res.ok) throw new SidecarError('SIDECAR_HTTP_ERROR', `Hindsight ${method} ${pathname} returned ${res.status}: ${text.slice(0, 200)}`, res.status >= 500 ? 502 : res.status, res.status >= 500 || res.status === 429);
      return { status: res.status, data: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
    } catch (err) {
      if (err instanceof SidecarError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      const isAbort = err instanceof Error && (err.name === 'AbortError' || /abort|timeout/i.test(msg));
      throw new SidecarError(isAbort ? 'SIDECAR_TIMEOUT' : 'SIDECAR_NETWORK_ERROR', `Hindsight ${method} ${pathname} failed: ${msg}`, isAbort ? 504 : 502, true);
    } finally { clearTimeout(timer); }
  }

  private toHindsightItem(ownerId: string, item: SidecarIngestItem) {
    const docId = sidecarDocId(item.targetKind, item.targetId, item.revision);
    return {
      docId,
      payload: {
        document_id: docId, content: item.text, timestamp: item.occurredAt,
        metadata: stringifyMetadata({
          ...(item.metadata ?? {}), owner_id: ownerId, target_kind: item.targetKind, target_id: item.targetId,
          ...(item.revision !== undefined ? { revision: item.revision } : {}),
          ...(item.workId ? { work_id: item.workId } : {}),
          ...(item.sensitivity ? { sensitivity: item.sensitivity } : {}),
        }),
      },
    };
  }
  async clearBank(ownerId: string): Promise<void> { await this.request('DELETE', this.bankPath(ownerId), undefined, true); }
  async ingestBatch(ownerId: string, items: readonly SidecarIngestItem[]): Promise<{ count: number }> {
    if (items.length === 0) return { count: 0 };
    await this.request('POST', `${this.bankPath(ownerId)}/memories`, { items: items.map((it) => this.toHindsightItem(ownerId, it).payload) });
    return { count: items.length };
  }
  async ingest(ownerId: string, item: SidecarIngestItem): Promise<{ docId: string }> {
    const { docId, payload } = this.toHindsightItem(ownerId, item);
    await this.request('POST', `${this.bankPath(ownerId)}/memories`, { items: [payload] });
    return { docId };
  }

  async recall(ownerId: string, query: string, limit = 10, opts?: SidecarCallOptions): Promise<SidecarCandidate[]> {
    const { data } = await this.request('POST', `${this.bankPath(ownerId)}/memories/recall`, { query, max_tokens: Math.max(256, limit * 256) }, true, opts);
    if (!data) return [];
    const raw = (data.results ?? data.memories ?? data.items ?? []) as Array<Record<string, unknown>>;
    const out: SidecarCandidate[] = [];
    for (const row of Array.isArray(raw) ? raw : []) {
      const meta = (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>;
      const ref = parseDocRef(row.document_id ?? row.doc_id ?? meta.document_id);
      const targetKind = (meta.target_kind ?? row.target_kind ?? ref?.targetKind) as 'event' | 'memory' | undefined;
      const targetId = String(meta.target_id ?? row.target_id ?? ref?.targetId ?? '');
      if ((targetKind !== 'event' && targetKind !== 'memory') || !targetId) continue;
      const revision = parseRevision(meta.revision ?? row.revision ?? ref?.revision);
      out.push({ targetKind, targetId, ...(revision !== undefined ? { revision } : {}), ...extractScores(row) });
      if (out.length >= limit) break;
    }
    return out;
  }

  async reflect(ownerId: string, query: string, maxChars = 2000, opts?: SidecarCallOptions): Promise<SidecarReflectResult | null> {
    const { data } = await this.request('POST', `${this.bankPath(ownerId)}/reflect`, { query, max_tokens: Math.max(256, Math.ceil(maxChars / 4)), include: { facts: {} } }, true, opts);
    if (!data) return null;
    const text = typeof data.text === 'string' ? data.text : (typeof data.summary === 'string' ? data.summary : '');
    return text ? { text: text.slice(0, maxChars), citedIds: extractCitedIds(data) } : null;
  }

  async remove(ownerId: string, targetKind: 'event' | 'memory', targetId: string, revision?: number): Promise<void> {
    const docId = sidecarDocId(targetKind, targetId, revision);
    await this.request('DELETE', `${this.bankPath(ownerId)}/documents/${encodeURIComponent(docId)}`, undefined, true);
  }

  async verifyRemoval(ownerId: string, targetKind: 'event' | 'memory', targetId: string, revision?: number): Promise<SidecarRemovalVerification> {
    const docId = sidecarDocId(targetKind, targetId, revision);
    const residualIds: string[] = [];
    const docCheck = await this.request('GET', `${this.bankPath(ownerId)}/documents/${encodeURIComponent(docId)}`, undefined, true);
    if (docCheck.status === 200) residualIds.push(docId);
    const { data } = await this.request('POST', `${this.bankPath(ownerId)}/memories/recall`, { query: targetId, max_tokens: 4096, include: { source_facts: {} } }, true);
    const raw = (data?.results ?? data?.memories ?? data?.items ?? []) as Array<Record<string, unknown>>;
    for (const row of Array.isArray(raw) ? raw : []) {
      if (itemReferencesTarget(row, targetKind, targetId, docId, revision)) {
        const rid = String(row.id ?? row.document_id ?? row.target_id ?? 'residual_observation');
        if (!residualIds.includes(rid)) residualIds.push(rid);
      }
    }
    return { clean: residualIds.length === 0, residualIds, ...(residualIds.length > 0 ? { detail: `Residual derived observations detected after delete of ${docId}` } : {}) };
  }

  async rebuildBank(ownerId: string, items: readonly SidecarIngestItem[]): Promise<{ rebuiltCount: number }> {
    await this.clearBank(ownerId);
    const { count } = await this.ingestBatch(ownerId, items);
    return { rebuiltCount: count };
  }
}

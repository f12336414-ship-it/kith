import { constraintConflictsWithStatement, listApplicableActiveConstraints } from './constraints.js';
import { directiveConflictsWithMemory, extractTopicTokens, hasTopicOverlap, isPermissiveStatement, isRestrictiveDirective, scopesCompatible } from './directives.js';
import {
  applyBudget, canReadArtifact, canReadEvent, canReadWork,
  computeTimelineFilterHash, constraintToItem, decodeTimelineCursor, dedupRecallItems, effectiveMemorySeq, encodeTimelineCursor,
  eventToItem, isPlaybookKind, lifecycleStatusForKind, memoryToItem, passesSidecarGate,
  type ReflectRequest, type ReflectResponse,
  safeFtsEventsQuery, safeFtsMemoriesQuery, sidecarRankScore, synthesizeLocalReflection, traceProvenanceFromStore,
} from './query-helpers.js';
import type { SidecarEngineAdapter } from './sidecar.js';
import { mapEventRow, mapMemoryRow, type MemoryCoreStore } from './store.js';
import { buildFtsMatchQuery, buildFtsOrQuery, matchesExactQueryTerms } from './tokenizer.js';
import {
  type AuthContext, type EntityKind, type EventRecord, MemoryError,
  type MemoryRecord, type RecallItem, type RecallRequest, type RecallResponse,
  type SidecarCandidate, type SourceRequest, type TimelineRequest,
} from './types.js';

export type { ReflectRequest, ReflectResponse } from './query-helpers.js';

const MAX_TAIL_LAG_SEQ = 2000;

export class MemoryQueryEngine {
  constructor(private readonly store: MemoryCoreStore) {}

  recall(
    req: RecallRequest,
    auth: AuthContext,
    sidecarCandidates: readonly SidecarCandidate[] = [],
    opts?: { sidecarFailed?: boolean }
  ): RecallResponse {
    const ownerId = auth.ownerId;
    const state = this.store.getEngineState(ownerId);
    const committedSeq = this.store.currentSeq(ownerId);
    const indexLagSeq = Math.max(0, committedSeq - state.indexedThrough);
    const tailScanned = indexLagSeq <= MAX_TAIL_LAG_SEQ;
    const degraded = state.engineStatus === 'offline' || state.engineStatus === 'quarantined' || !tailScanned || opts?.sidecarFailed === true;
    const engineStatus = indexLagSeq > 0 && state.engineStatus === 'ok' ? 'lagging' : state.engineStatus;
    if (auth.restrictedNoPrivate) {
      return {
        items: [], activeConstraints: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
        committedSeq, indexedThrough: state.indexedThrough, extractedThrough: state.extractedThrough,
        indexLagSeq, tailScanned: true, engineStatus, degraded,
      };
    }

    const workHint = req.workHint?.trim() || undefined;
    const allowPlaybooks = req.includePlaybookHistory === true && auth.role !== 'work-scoped-reader';
    const limit = Math.max(1, Math.min(20, Math.trunc(req.limit ?? 5)));
    const maxChars = Math.max(100, Math.min(16_000, Math.trunc(req.maxChars ?? 1200)));
    const seen = new Set<string>();
    const collected: Array<{ item: RecallItem; memory?: MemoryRecord; event?: EventRecord }> = [];
    const push = (item: RecallItem, memory?: MemoryRecord, event?: EventRecord) => {
      const k = `${item.targetKind}:${item.id}:${item.revision ?? 0}`;
      if (seen.has(k)) return;
      seen.add(k);
      collected.push({ item, memory, event });
    };
    const matchesMemoryTemporal = (m: MemoryRecord): boolean => {
      if (req.asOf) return m.validFrom <= req.asOf && (!m.validTo || m.validTo > req.asOf) && (!req.knownAt || m.recordedAt <= req.knownAt) && m.status !== 'withdrawn';
      return (!req.knownAt || m.recordedAt <= req.knownAt) && m.status === 'active';
    };
    const scopeMatchesHint = (scope: string | undefined | null) => !workHint || scope === workHint || scope === 'global';

    const matchExpr = buildFtsMatchQuery(req.query) || buildFtsOrQuery(req.query);
    if (matchExpr) {
      const scanLimit = Math.max(limit * 10, 50);
      for (const m of safeFtsMemoriesQuery(this.store, ownerId, matchExpr, scanLimit, mapMemoryRow)) {
        if (!matchesMemoryTemporal(m) || !canReadWork(auth, m.appliesTo) || !scopeMatchesHint(m.appliesTo)) continue;
        if (!matchesExactQueryTerms(`${m.subject} ${m.value}`, req.query)) continue;
        push(memoryToItem(m, m.seq > state.indexedThrough ? 'tail_fts' : 'primary'), m);
      }
      for (const ev of safeFtsEventsQuery(this.store, ownerId, matchExpr, scanLimit, mapEventRow)) {
        if (ev.deletedAt || !ev.body || (!allowPlaybooks && isPlaybookKind(ev.kind))) continue;
        if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
        if (workHint && ev.context?.workId !== workHint && !auth.grantedEventIds?.includes(ev.eventId)) continue;
        if (!matchesExactQueryTerms(ev.body, req.query)) continue;
        push(eventToItem(ev, ev.seq > state.indexedThrough ? 'tail_fts' : 'primary'), undefined, ev);
      }
    }

    if (state.engineStatus !== 'quarantined' && state.engineStatus !== 'offline' && sidecarCandidates.length > 0) {
      for (const cand of sidecarCandidates.filter(passesSidecarGate).sort((a, b) => sidecarRankScore(b) - sidecarRankScore(a))) {
        if (cand.targetKind === 'memory') {
          const m = this.store.getMemoryById(ownerId, cand.targetId, cand.revision);
          if (m && matchesMemoryTemporal(m) && canReadWork(auth, m.appliesTo) && scopeMatchesHint(m.appliesTo)) push(memoryToItem(m, 'sidecar'), m);
        } else {
          const ev = this.store.getEventById(ownerId, cand.targetId);
          if (ev && !ev.deletedAt && ev.body && (allowPlaybooks || !isPlaybookKind(ev.kind)) && canReadEvent(auth, ev.eventId, ev.context?.workId) && (!workHint || ev.context?.workId === workHint || auth.grantedEventIds?.includes(ev.eventId))) {
            push(eventToItem(ev, 'sidecar'), undefined, ev);
          }
        }
      }
    }

    const activeConstraints = listApplicableActiveConstraints(this.store, ownerId, auth, workHint);
    const forbidConstraints = activeConstraints.filter((c) => c.polarity === 'forbid');
    const { recentUnextractedEvents: rawUnextracted, activeDirectives } = this.collectUnextractedTail(ownerId, state.extractedThrough, committedSeq, auth, workHint);
    const isSuppressedEvent = (ev: EventRecord): boolean => {
      if (!ev.body || !isPermissiveStatement(ev.body)) return false;
      const evScope = ev.context?.workId ?? 'global';
      if (forbidConstraints.some((c) => constraintConflictsWithStatement(c, evScope, ev.seq, ev.body!))) return true;
      const evTokens = extractTopicTokens(ev.body);
      return activeDirectives.some((d) => d.seq > ev.seq && scopesCompatible(d.context?.workId, evScope) && isRestrictiveDirective(d.body ?? '') && hasTopicOverlap(extractTopicTokens(d.body ?? ''), evTokens));
    };
    const recentUnextractedEvents = req.asOf ? rawUnextracted : rawUnextracted.filter((it) => {
      if (!isPermissiveStatement(it.text)) return true;
      const ev = this.store.getEventById(ownerId, it.id);
      return ev ? !isSuppressedEvent(ev) : true;
    });
    const suppressedStaleMemoryIds: string[] = [];
    const filteredItems: RecallItem[] = [];
    for (const entry of collected) {
      if (entry.memory && !req.asOf) {
        const memText = `${entry.memory.subject} ${entry.memory.value}`;
        const memSeq = effectiveMemorySeq(this.store, ownerId, entry.memory);
        const hitConstraint = forbidConstraints.some((c) => constraintConflictsWithStatement(c, entry.memory!.appliesTo, memSeq, memText));
        const hitDirective = activeDirectives.some((d) => directiveConflictsWithMemory(d.body ?? '', d.context?.workId, d.seq, { ...entry.memory!, seq: memSeq }));
        if (hitConstraint || hitDirective) { suppressedStaleMemoryIds.push(entry.memory.memoryId); continue; }
      }
      if (entry.event && !req.asOf && isSuppressedEvent(entry.event)) {
        suppressedStaleMemoryIds.push(entry.event.eventId);
        continue;
      }
      filteredItems.push(entry.item);
    }

    return {
      items: applyBudget(dedupRecallItems(filteredItems), limit, maxChars),
      activeConstraints: forbidConstraints.map(constraintToItem),
      recentUnextractedEvents, suppressedStaleMemoryIds,
      committedSeq, indexedThrough: state.indexedThrough, extractedThrough: state.extractedThrough,
      indexLagSeq, tailScanned, engineStatus, degraded,
    };
  }

  private collectUnextractedTail(
    ownerId: string, extractedThrough: number, committedSeq: number, auth: AuthContext, workHint?: string
  ): { recentUnextractedEvents: RecallItem[]; activeDirectives: EventRecord[] } {
    const recentUnextractedEvents: RecallItem[] = [];
    const activeDirectives: EventRecord[] = [];
    if (committedSeq <= extractedThrough) return { recentUnextractedEvents, activeDirectives };
    const baseSql = `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id WHERE e.owner_id = ? AND e.seq > ? AND e.deleted_at IS NULL AND e.body IS NOT NULL`;
    const dirRows = this.store.db.prepare(`${baseSql} AND e.is_directive = 1 ORDER BY e.seq DESC LIMIT 200`).all(ownerId, extractedThrough) as Array<Record<string, unknown>>;
    const seenTopicSets: Array<{ scope: string; tokens: Set<string> }> = [];
    for (const row of dirRows) {
      const ev = mapEventRow(row);
      if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
      if (workHint && ev.context?.workId && ev.context.workId !== workHint && ev.context.workId !== 'global') continue;
      const scope = ev.context?.workId ?? 'global';
      const tokens = extractTopicTokens(ev.body ?? '');
      if (seenTopicSets.some((s) => (s.scope === scope || s.scope === 'global') && hasTopicOverlap(s.tokens, tokens))) continue;
      if (tokens.size > 0) seenTopicSets.push({ scope, tokens });
      activeDirectives.push(ev);
      if (recentUnextractedEvents.length < 16) recentUnextractedEvents.push(eventToItem(ev, 'unextracted_recency'));
    }
    const chatRows = this.store.db.prepare(`${baseSql} AND e.is_directive = 0 AND e.kind IN ('user_message', 'chat.user') ORDER BY e.seq DESC LIMIT 8`).all(ownerId, extractedThrough) as Array<Record<string, unknown>>;
    let chatAdded = 0;
    for (const row of chatRows) {
      const ev = mapEventRow(row);
      if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
      if (workHint && ev.context?.workId && ev.context.workId !== workHint && ev.context.workId !== 'global') continue;
      recentUnextractedEvents.push(eventToItem(ev, 'unextracted_recency'));
      if (++chatAdded >= 4) break;
    }
    return { recentUnextractedEvents, activeDirectives };
  }

  async reflect(req: ReflectRequest, auth: AuthContext, sidecar?: SidecarEngineAdapter): Promise<ReflectResponse> {
    if (auth.restrictedNoPrivate || auth.role === 'work-scoped-reader') {
      throw new MemoryError('FORBIDDEN', 'memory_reflect requires supervisor-reader, mutator, or admin role', 403);
    }
    const maxChars = Math.max(100, Math.min(16_000, Math.trunc(req.maxChars ?? 2000)));
    const limit = Math.max(1, Math.min(20, Math.trunc(req.limit ?? 8)));
    const state = this.store.getEngineState(auth.ownerId);
    let sidecarCandidates: SidecarCandidate[] = [];
    let sidecarFailed = false;
    if (sidecar && state.engineStatus !== 'quarantined' && state.engineStatus !== 'offline') {
      try {
        sidecarCandidates = await sidecar.recall(auth.ownerId, req.query, Math.max(10, limit * 3));
      } catch { sidecarFailed = true; }
    }
    const recalled = this.recall({
      query: req.query, workHint: req.workHint, asOf: req.asOf, knownAt: req.knownAt,
      limit, maxChars, includePlaybookHistory: req.includePlaybookHistory,
    }, auth, sidecarCandidates, { sidecarFailed });
    const allowedIds = new Set<string>([...recalled.items.map((i) => i.id), ...recalled.recentUnextractedEvents.map((i) => i.id)]);
    let summary = synthesizeLocalReflection(recalled.items, recalled.recentUnextractedEvents, maxChars);
    let degraded = recalled.degraded;
    if (sidecar && recalled.engineStatus !== 'quarantined' && recalled.engineStatus !== 'offline' && allowedIds.size > 0) {
      try {
        const res = await sidecar.reflect(auth.ownerId, req.query, maxChars);
        if (res?.text && res.citedIds.length > 0 && res.citedIds.every((cid) => allowedIds.has(cid))) {
          summary = res.text.slice(0, maxChars);
        }
      } catch { degraded = true; }
    }
    return {
      summary, basis: 'model_inferred', saved: false, citations: recalled.items,
      recentUnextractedEvents: recalled.recentUnextractedEvents,
      suppressedStaleMemoryIds: recalled.suppressedStaleMemoryIds,
      engineStatus: recalled.engineStatus, degraded,
    };
  }

  timeline(req: TimelineRequest, auth: AuthContext) {
    if (auth.restrictedNoPrivate) return { events: [], nextCursor: null, snapshotSeq: this.store.currentSeq(auth.ownerId) };
    const limit = Math.max(1, Math.min(100, Math.trunc(req.limit ?? 30)));
    const order: 'ASC' | 'DESC' = req.order === 'asc' ? 'ASC' : 'DESC';
    const allowPlaybooks = req.includePlaybookHistory === true && auth.role !== 'work-scoped-reader';
    const filterHash = computeTimelineFilterHash(auth, req, order, allowPlaybooks);
    const parsedCursor = req.cursor ? decodeTimelineCursor(req.cursor, filterHash) : null;
    const snapshotSeq = parsedCursor ? parsedCursor.snapshotSeq : this.store.currentSeq(auth.ownerId);
    const events: EventRecord[] = [];
    const batchSize = Math.max(limit * 2, 50);
    let anchorAt = parsedCursor?.occurredAt ?? null;
    let anchorId = parsedCursor?.eventId ?? null;
    const cmp = order === 'ASC' ? '>' : '<';
    const stmt = this.store.db.prepare(
      `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt
       FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id
       WHERE e.owner_id = ? AND e.deleted_at IS NULL AND e.seq <= ?
         AND (? IS NULL OR e.occurred_at >= ?) AND (? IS NULL OR e.occurred_at <= ?)
         AND (? IS NULL OR c.conversation_id = ?)
         AND (? IS NULL OR e.occurred_at ${cmp} ? OR (e.occurred_at = ? AND e.event_id ${cmp} ?))
       ORDER BY e.occurred_at ${order}, e.event_id ${order} LIMIT ?`
    );
    while (events.length <= limit) {
      const rows = stmt.all(
        auth.ownerId, snapshotSeq, req.fromIso ?? null, req.fromIso ?? null, req.toIso ?? null, req.toIso ?? null,
        req.conversationId ?? null, req.conversationId ?? null,
        anchorAt, anchorAt, anchorAt, anchorId, batchSize
      ) as Array<Record<string, unknown>>;
      if (rows.length === 0) break;
      for (const row of rows) {
        const ev = mapEventRow(row);
        if (!allowPlaybooks && isPlaybookKind(ev.kind)) continue;
        if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
        if (req.workHint && ev.context?.workId !== req.workHint && !auth.grantedEventIds?.includes(ev.eventId)) continue;
        events.push(ev);
        if (events.length > limit) break;
      }
      const lastRaw = rows[rows.length - 1];
      anchorAt = String(lastRaw.occurred_at);
      anchorId = String(lastRaw.event_id);
      if (rows.length < batchSize) break;
    }
    const hasMore = events.length > limit;
    const page = hasMore ? events.slice(0, limit) : events;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last
      ? encodeTimelineCursor({ snapshotSeq, occurredAt: last.occurredAt, eventId: last.eventId, filterHash }) : null;
    return { events: page, snapshotSeq, nextCursor };
  }

  source(req: SourceRequest, auth: AuthContext) {
    if (auth.restrictedNoPrivate) throw new MemoryError('FORBIDDEN', 'Restricted scope cannot access personal memory', 403);
    if (req.targetKind === 'event') {
      const ev = this.store.getEventById(auth.ownerId, req.targetId);
      if (!ev || ev.deletedAt) throw new MemoryError('NOT_FOUND', 'Event not found or deleted', 404);
      if (auth.role === 'work-scoped-reader' && isPlaybookKind(ev.kind)) throw new MemoryError('FORBIDDEN', 'Active workers cannot read playbook lifecycle events', 403);
      if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) throw new MemoryError('FORBIDDEN', 'Access denied', 403);
      const offset = Math.max(0, Math.trunc(req.offset ?? 0));
      const maxChars = Math.max(100, Math.min(16_000, Math.trunc(req.maxChars ?? 4000)));
      const full = ev.body ?? '';
      let rels = this.store.db.prepare(
        `SELECT from_kind, from_id, type, to_kind, to_id FROM relations WHERE owner_id = ? AND ((from_kind = 'event' AND from_id = ?) OR (to_kind = 'event' AND to_id = ?))`
      ).all(auth.ownerId, ev.eventId, ev.eventId) as Array<{ from_kind: string; from_id: string; type: string; to_kind: string; to_id: string }>;
      if (auth.role === 'work-scoped-reader') {
        rels = rels.filter((r) => {
          const otherId = r.from_kind === 'event' && r.from_id === ev.eventId ? (r.to_kind === 'event' ? r.to_id : null) : (r.from_kind === 'event' ? r.from_id : null);
          const other = otherId ? this.store.getEventById(auth.ownerId, otherId) : null;
          return !other || !isPlaybookKind(other.kind);
        });
      }
      const playbook = isPlaybookKind(ev.kind);
      const metaStatus = typeof ev.metadata?.lifecycleStatus === 'string' ? ev.metadata.lifecycleStatus : lifecycleStatusForKind(ev.kind);
      return {
        event: { ...ev, body: full.slice(offset, offset + maxChars) },
        historicalOnly: playbook, ...(playbook && metaStatus ? { lifecycleStatus: metaStatus } : {}),
        nextOffset: offset + maxChars < full.length ? offset + maxChars : null, relations: rels,
      };
    }
    if (req.targetKind === 'artifact') {
      const art = this.store.getArtifactById(auth.ownerId, req.targetId);
      if (!art || art.deletedAt) throw new MemoryError('NOT_FOUND', 'Artifact not found or deleted', 404);
      if (!canReadArtifact(auth, art.artifactId, auth.ownerId, this.store)) throw new MemoryError('FORBIDDEN', 'Access denied', 403);
      return { artifact: art };
    }
    const mem = this.store.getMemoryById(auth.ownerId, req.targetId);
    if (!mem || mem.status === 'withdrawn') throw new MemoryError('NOT_FOUND', 'Memory not found', 404);
    if (!canReadWork(auth, mem.appliesTo)) throw new MemoryError('FORBIDDEN', 'Access denied', 403);
    return { memory: mem };
  }

  traceProvenance(ownerId: string, startKind: EntityKind, startId: string, maxDepth = 6) {
    return traceProvenanceFromStore(this.store, ownerId, startKind, startId, maxDepth);
  }
}

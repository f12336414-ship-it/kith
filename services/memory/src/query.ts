import { directiveConflictsWithMemory, extractTopicTokens, hasTopicOverlap } from './directives.js';
import { mapEventRow, mapMemoryRow, type MemoryCoreStore } from './store.js';
import { buildFtsMatchQuery, buildFtsOrQuery, matchesExactQueryTerms } from './tokenizer.js';
import {
  type AuthContext, type EntityKind, type EventRecord, MemoryError, type MemoryRecord,
  type RecallItem, type RecallRequest, type RecallResponse, type SidecarCandidate,
  type SourceRequest, type TimelineRequest,
} from './types.js';

const MAX_TAIL_LAG_SEQ = 2000;
const PLAYBOOK_EVENT_PREFIX = 'playbook_';
const isPlaybookKind = (kind: string) => kind.startsWith(PLAYBOOK_EVENT_PREFIX);
const lifecycleStatusForKind = (kind: string) => (isPlaybookKind(kind) ? kind.slice(PLAYBOOK_EVENT_PREFIX.length) : undefined);

function canReadWork(auth: AuthContext, scope: string | undefined | null): boolean {
  if (auth.restrictedNoPrivate) return false;
  if (auth.role === 'supervisor-reader' || auth.role === 'admin' || auth.role === 'mutator') return true;
  return !scope || scope === 'global' || Boolean(auth.workId && scope === auth.workId);
}
function canReadEvent(auth: AuthContext, eventId: string, workId: string | undefined | null): boolean {
  return !auth.restrictedNoPrivate && (Boolean(auth.grantedEventIds?.includes(eventId)) || canReadWork(auth, workId));
}
function canReadArtifact(auth: AuthContext, artifactId: string, ownerId: string, store: MemoryCoreStore): boolean {
  if (auth.restrictedNoPrivate) return false;
  if (auth.role === 'supervisor-reader' || auth.role === 'admin' || auth.role === 'mutator') return true;
  if (auth.grantedArtifactIds?.includes(artifactId)) return true;
  const linked = store.db.prepare(
    `SELECT e.event_id, c.work_id FROM relations r
     JOIN events e ON r.from_kind = 'event' AND e.event_id = r.from_id AND e.deleted_at IS NULL
     LEFT JOIN event_context c ON c.event_id = e.event_id
     WHERE r.owner_id = ? AND r.to_kind = 'artifact' AND r.to_id = ?`
  ).all(ownerId, artifactId) as Array<{ event_id: string; work_id: string | null }>;
  return linked.some((l) => canReadEvent(auth, l.event_id, l.work_id));
}

function memoryToItem(m: MemoryRecord, source: RecallItem['source']): RecallItem {
  return {
    targetKind: 'memory', id: m.memoryId, revision: m.revision, kind: m.kind,
    text: `${m.subject}: ${m.value}`, basis: m.basis, historicalOnly: false,
    sourceEventIds: m.sourceEventIds, artifactIds: m.artifactIds, occurredAt: m.validFrom, source,
  };
}
function eventToItem(e: EventRecord, source: RecallItem['source']): RecallItem {
  const playbook = isPlaybookKind(e.kind);
  const metaStatus = typeof e.metadata?.lifecycleStatus === 'string' ? e.metadata.lifecycleStatus : lifecycleStatusForKind(e.kind);
  return {
    targetKind: 'event', id: e.eventId, kind: e.kind,
    text: e.body ?? '', basis: 'event_record', historicalOnly: playbook,
    ...(playbook && metaStatus ? { lifecycleStatus: metaStatus } : {}),
    sourceEventIds: [e.eventId], artifactIds: [], occurredAt: e.occurredAt, source,
  };
}
function applyBudget(items: RecallItem[], limit: number, maxChars: number): RecallItem[] {
  const out: RecallItem[] = [];
  let used = 0;
  for (const item of items) {
    if (out.length >= limit) break;
    const cost = item.text.length + item.id.length + 24;
    if (out.length > 0 && used + cost > maxChars) continue;
    out.push(item);
    used += cost;
  }
  return out;
}

export class MemoryQueryEngine {
  constructor(private readonly store: MemoryCoreStore) {}

  recall(req: RecallRequest, auth: AuthContext, sidecarCandidates: readonly SidecarCandidate[] = []): RecallResponse {
    const ownerId = auth.ownerId;
    const state = this.store.getEngineState(ownerId);
    const committedSeq = this.store.currentSeq(ownerId);
    const indexLagSeq = Math.max(0, committedSeq - state.indexedThrough);
    const tailScanned = indexLagSeq <= MAX_TAIL_LAG_SEQ;
    const degraded = state.engineStatus === 'offline' || state.engineStatus === 'quarantined' || !tailScanned;
    const engineStatus = indexLagSeq > 0 && state.engineStatus === 'ok' ? 'lagging' : state.engineStatus;
    if (auth.restrictedNoPrivate) return { items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [], committedSeq, indexedThrough: state.indexedThrough, extractedThrough: state.extractedThrough, indexLagSeq, tailScanned: true, engineStatus, degraded };

    const workHint = req.workHint?.trim() || undefined;
    const allowPlaybooks = req.includePlaybookHistory === true && auth.role !== 'work-scoped-reader';
    const limit = Math.max(1, Math.min(20, Math.trunc(req.limit ?? 5)));
    const maxChars = Math.max(100, Math.min(16_000, Math.trunc(req.maxChars ?? 1200)));
    const seen = new Set<string>();
    const collected: Array<{ item: RecallItem; memory?: MemoryRecord }> = [];
    const push = (item: RecallItem, memory?: MemoryRecord) => {
      const k = `${item.targetKind}:${item.id}:${item.revision ?? 0}`;
      if (seen.has(k)) return;
      seen.add(k);
      collected.push({ item, memory });
    };
    const matchesMemoryTemporal = (m: MemoryRecord): boolean => {
      if (req.asOf) return m.validFrom <= req.asOf && (!m.validTo || m.validTo > req.asOf) && (!req.knownAt || m.recordedAt <= req.knownAt) && m.status !== 'withdrawn';
      return (!req.knownAt || m.recordedAt <= req.knownAt) && m.status === 'active';
    };
    const scopeMatchesHint = (scope: string | undefined | null) => !workHint || scope === workHint || scope === 'global';

    // 1. Verify optional sidecar candidates against canonical SQLite state & ACL.
    if (state.engineStatus !== 'quarantined' && state.engineStatus !== 'offline') {
      for (const cand of sidecarCandidates) {
        if (cand.targetKind === 'memory') {
          const m = this.store.getMemoryById(ownerId, cand.targetId, cand.revision);
          if (m && matchesMemoryTemporal(m) && canReadWork(auth, m.appliesTo) && scopeMatchesHint(m.appliesTo)) push(memoryToItem(m, 'sidecar'), m);
        } else {
          const ev = this.store.getEventById(ownerId, cand.targetId);
          if (!ev || ev.deletedAt || !ev.body || (!allowPlaybooks && isPlaybookKind(ev.kind))) continue;
          if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
          if (workHint && ev.context?.workId !== workHint && !auth.grantedEventIds?.includes(ev.eventId)) continue;
          push(eventToItem(ev, 'sidecar'));
        }
      }
    }

    // 2. Canonical SQLite FTS5 search + exact contiguous CJK/word-boundary verification.
    const matchExpr = buildFtsMatchQuery(req.query) || buildFtsOrQuery(req.query);
    if (matchExpr) {
      const scanLimit = Math.max(limit * 10, 50);
      for (const m of this.safeFtsMemories(ownerId, matchExpr, scanLimit)) {
        if (!matchesMemoryTemporal(m) || !canReadWork(auth, m.appliesTo) || !scopeMatchesHint(m.appliesTo)) continue;
        if (!matchesExactQueryTerms(`${m.subject} ${m.value}`, req.query)) continue;
        push(memoryToItem(m, m.seq > state.indexedThrough ? 'tail_fts' : 'primary'), m);
      }
      for (const ev of this.safeFtsEvents(ownerId, matchExpr, scanLimit)) {
        if (ev.deletedAt || !ev.body || (!allowPlaybooks && isPlaybookKind(ev.kind))) continue;
        if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
        if (workHint && ev.context?.workId !== workHint && !auth.grantedEventIds?.includes(ev.eventId)) continue;
        if (!matchesExactQueryTerms(ev.body, req.query)) continue;
        push(eventToItem(ev, ev.seq > state.indexedThrough ? 'tail_fts' : 'primary'));
      }
    }

    // 3. Un-extracted tail: directives NEVER evicted by unrelated chitchat; suppress stale permissive memories.
    const recentUnextractedEvents: RecallItem[] = [];
    const activeDirectives: EventRecord[] = [];
    if (committedSeq > state.extractedThrough) {
      const dirRows = this.store.db.prepare(
        `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt
         FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id
         WHERE e.owner_id = ? AND e.seq > ? AND e.is_directive = 1 AND e.deleted_at IS NULL AND e.body IS NOT NULL
         ORDER BY e.seq DESC LIMIT 200`
      ).all(ownerId, state.extractedThrough) as Array<Record<string, unknown>>;
      const seenTopicSets: Array<{ scope: string; tokens: Set<string> }> = [];
      for (const row of dirRows) {
        const ev = mapEventRow(row);
        if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
        if (workHint && ev.context?.workId && ev.context.workId !== workHint && ev.context.workId !== 'global') continue;
        const scope = ev.context?.workId ?? 'global';
        const tokens = extractTopicTokens(ev.body ?? '');
        const overridden = seenTopicSets.some((s) => (s.scope === scope || s.scope === 'global' || scope === 'global') && hasTopicOverlap(s.tokens, tokens));
        if (overridden) continue;
        if (tokens.size > 0) seenTopicSets.push({ scope, tokens });
        activeDirectives.push(ev);
        if (recentUnextractedEvents.length < 16) recentUnextractedEvents.push(eventToItem(ev, 'unextracted_recency'));
      }
      const chatRows = this.store.db.prepare(
        `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt
         FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id
         WHERE e.owner_id = ? AND e.seq > ? AND e.is_directive = 0 AND e.kind = 'user_message' AND e.deleted_at IS NULL AND e.body IS NOT NULL
         ORDER BY e.seq DESC LIMIT 8`
      ).all(ownerId, state.extractedThrough) as Array<Record<string, unknown>>;
      let chatAdded = 0;
      for (const row of chatRows) {
        const ev = mapEventRow(row);
        if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
        if (workHint && ev.context?.workId && ev.context.workId !== workHint && ev.context.workId !== 'global') continue;
        recentUnextractedEvents.push(eventToItem(ev, 'unextracted_recency'));
        if (++chatAdded >= 4) break;
      }
    }

    const suppressedStaleMemoryIds: string[] = [];
    const filteredItems: RecallItem[] = [];
    for (const entry of collected) {
      if (entry.memory && !req.asOf && activeDirectives.some((d) => directiveConflictsWithMemory(d.body ?? '', d.context?.workId, d.seq, entry.memory!))) {
        suppressedStaleMemoryIds.push(entry.memory.memoryId); continue;
      }
      filteredItems.push(entry.item);
    }

    return {
      items: applyBudget(filteredItems, limit, maxChars), recentUnextractedEvents, suppressedStaleMemoryIds,
      committedSeq, indexedThrough: state.indexedThrough, extractedThrough: state.extractedThrough,
      indexLagSeq, tailScanned, engineStatus, degraded,
    };
  }

  private safeFtsMemories(ownerId: string, expr: string, limit: number) {
    try {
      const rows = this.store.db.prepare(
        `SELECT m.* FROM memories_fts f JOIN memories m ON m.memory_id = f.memory_id AND m.revision = f.revision
         WHERE memories_fts MATCH ? AND m.owner_id = ? ORDER BY bm25(memories_fts) LIMIT ?`
      ).all(expr, ownerId, limit) as Array<Record<string, unknown>>;
      return rows.map(mapMemoryRow);
    } catch { return []; }
  }
  private safeFtsEvents(ownerId: string, expr: string, limit: number) {
    try {
      const rows = this.store.db.prepare(
        `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt
         FROM events_fts f JOIN events e ON e.event_id = f.event_id LEFT JOIN event_context c ON c.event_id = e.event_id
         WHERE events_fts MATCH ? AND e.owner_id = ? ORDER BY bm25(events_fts) LIMIT ?`
      ).all(expr, ownerId, limit) as Array<Record<string, unknown>>;
      return rows.map(mapEventRow);
    } catch { return []; }
  }

  timeline(req: TimelineRequest, auth: AuthContext) {
    if (auth.restrictedNoPrivate) return { events: [], nextCursor: null, snapshotSeq: this.store.currentSeq(auth.ownerId) };
    const limit = Math.max(1, Math.min(100, Math.trunc(req.limit ?? 30)));
    const order = req.order === 'asc' ? 'ASC' : 'DESC';
    const snapshotSeq = this.store.currentSeq(auth.ownerId);
    const allowPlaybooks = req.includePlaybookHistory === true && auth.role !== 'work-scoped-reader';
    const rows = this.store.db.prepare(
      `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt
       FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id
       WHERE e.owner_id = ? AND e.deleted_at IS NULL AND e.seq <= ?
         AND (? IS NULL OR e.occurred_at >= ?) AND (? IS NULL OR e.occurred_at <= ?)
         AND (? IS NULL OR c.conversation_id = ?)
       ORDER BY e.occurred_at ${order}, e.event_id ${order} LIMIT ?`
    ).all(auth.ownerId, snapshotSeq, req.fromIso ?? null, req.fromIso ?? null, req.toIso ?? null, req.toIso ?? null, req.conversationId ?? null, req.conversationId ?? null, limit * 3) as Array<Record<string, unknown>>;
    const events = [];
    for (const row of rows) {
      const ev = mapEventRow(row);
      if (!allowPlaybooks && isPlaybookKind(ev.kind)) continue;
      if (!canReadEvent(auth, ev.eventId, ev.context?.workId)) continue;
      if (req.workHint && ev.context?.workId !== req.workHint && !auth.grantedEventIds?.includes(ev.eventId)) continue;
      events.push(ev);
      if (events.length >= limit) break;
    }
    return { events, snapshotSeq, nextCursor: null };
  }

  source(req: SourceRequest, auth: AuthContext) {
    if (auth.restrictedNoPrivate) throw new MemoryError('FORBIDDEN', 'Restricted scope cannot access personal memory', 403);
    if (req.targetKind === 'event') {
      const ev = this.store.getEventById(auth.ownerId, req.targetId);
      if (!ev || ev.deletedAt) throw new MemoryError('NOT_FOUND', 'Event not found or deleted', 404);
      if (auth.role === 'work-scoped-reader' && isPlaybookKind(ev.kind)) {
        throw new MemoryError('FORBIDDEN', 'Active workers cannot read playbook lifecycle events', 403);
      }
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
          if (!otherId) return true;
          const other = this.store.getEventById(auth.ownerId, otherId);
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
    const visited = new Set<string>([`${startKind}:${startId}`]);
    const edges: Array<{ fromKind: string; fromId: string; type: string; toKind: string; toId: string }> = [];
    let frontier: Array<{ kind: EntityKind; id: string }> = [{ kind: startKind, id: startId }];
    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
      const next: Array<{ kind: EntityKind; id: string }> = [];
      for (const node of frontier) {
        const rows = this.store.db.prepare(`SELECT from_kind, from_id, type, to_kind, to_id FROM relations WHERE owner_id = ? AND from_kind = ? AND from_id = ?`)
          .all(ownerId, node.kind, node.id) as Array<{ from_kind: EntityKind; from_id: string; type: string; to_kind: EntityKind; to_id: string }>;
        for (const r of rows) {
          edges.push({ fromKind: r.from_kind, fromId: r.from_id, type: r.type, toKind: r.to_kind, toId: r.to_id });
          const key = `${r.to_kind}:${r.to_id}`;
          if (!visited.has(key)) { visited.add(key); next.push({ kind: r.to_kind, id: r.to_id }); }
        }
      }
      frontier = next;
    }
    return { root: `${startKind}:${startId}`, nodes: [...visited], edges };
  }
}

import type { ChatMessage } from '../../contracts/types.js';
import {
  AMBIGUOUS_REF_RE,
  GLOBAL_REVOKE_RE,
  REPLACEMENT_RE,
  areAttributesCompatible,
  parseConstraintClause,
  parseRuleClauses,
  type ConstraintClause,
} from './constraint-parser.js';

function parseSavedConstraint(entry: string, idx: number): ConstraintClause | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  const match = /^\[msg:([^\]]+)\](?:\[v(\d+)\])?\s*(.+)$/.exec(trimmed);
  if (!match) return parseConstraintClause(trimmed, undefined, idx, 1);
  const msgId = match[1].trim();
  const version = match[2] ? Number(match[2]) : 1;
  const body = match[3]
    .replace(/\s*\((?:指代不清时|存在多条旧约定)[^)]+\)\s*$/, '')
    .trim();
  if (!body) return null;
  return parseConstraintClause(body, msgId, idx, Number.isFinite(version) && version > 0 ? version : 1);
}

function formatConstraint(clause: ConstraintClause, multiAmbiguous = false): string {
  const clean = clause.body.replace(/\s+/g, ' ').trim().slice(0, 160);
  const msgId = clause.msgId ?? 'unknown';
  const verTag = clause.version > 1 ? `[v${clause.version}]` : '';
  const hint = multiAmbiguous
    ? ` (存在多条旧约定且指代未明确，请用 kith_context_expand 查 msg:${msgId} 原文或向用户确认)`
    : AMBIGUOUS_REF_RE.test(clean)
      ? ` (指代不清时用 kith_context_expand 查 msg:${msgId} 原文)`
      : '';
  return `[msg:${msgId}]${verTag} ${clean}${hint}`;
}

function evictSuperseded(
  active: ConstraintClause[],
  rev: ConstraintClause,
  evictedIds: Set<string>,
  evictedBodies: Map<string, Set<string>>,
): { next: ConstraintClause[]; supersededClauseIds: string[]; ambiguous: boolean; version: number } {
  if (active.length === 0) return { next: active, supersededClauseIds: [], ambiguous: false, version: 1 };

  const recordEvicted = (item: ConstraintClause) => {
    const key = item.msgId ?? '*';
    if (item.msgId) evictedIds.add(item.msgId);
    const set = evictedBodies.get(key) ?? new Set<string>();
    set.add(item.body);
    evictedBodies.set(key, set);
  };

  const matchedIdx: number[] = [];
  if (rev.object) {
    const normVal = (v?: string) => (v ?? '').replace(/\s+/g, '').toLowerCase();
    for (let i = 0; i < active.length; i += 1) {
      const item = active[i];
      if (!item.object || item.object !== rev.object || !areAttributesCompatible(item.attribute, rev.attribute)) continue;
      if (rev.operation === 'deny' && rev.value && item.value && normVal(rev.value) !== normVal(item.value)) continue;
      matchedIdx.push(i);
    }
  } else if (active.length === 1) {
    const single = active[0];
    if (GLOBAL_REVOKE_RE.test(rev.body) || areAttributesCompatible(single.attribute, rev.attribute)) {
      matchedIdx.push(0);
    }
  } else {
    // Multiple active rules without explicit target object: never guess or drop unrelated rules.
    return {
      next: active,
      supersededClauseIds: [],
      ambiguous: true,
      version: 1,
    };
  }

  if (matchedIdx.length === 0) {
    return { next: active, supersededClauseIds: [], ambiguous: false, version: 1 };
  }

  const matchedSet = new Set(matchedIdx);
  const supersededClauseIds: string[] = [];
  let maxPrevVersion = 0;
  const next = active.filter((item, idx) => {
    if (!matchedSet.has(idx)) return true;
    recordEvicted(item);
    supersededClauseIds.push(item.clauseId);
    maxPrevVersion = Math.max(maxPrevVersion, item.version);
    return false;
  });
  return { next, supersededClauseIds, ambiguous: false, version: maxPrevVersion + 1 };
}

function applyMessages(
  initial: readonly string[],
  messages: readonly ChatMessage[],
): { list: ConstraintClause[]; supersededIds: Set<string>; evictedBodies: Map<string, Set<string>> } {
  let active = initial.map((e, i) => {
    const parsed = parseSavedConstraint(e, i);
    if (parsed) parsed.raw = e.trim();
    return parsed;
  }).filter((c): c is ConstraintClause => Boolean(c));
  const evictedIds = new Set<string>();
  const evictedBodies = new Map<string, Set<string>>();

  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const clean = msg.content.replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    const clauses = parseRuleClauses(clean, msg.id);
    for (let idx = 0; idx < clauses.length; idx += 1) {
      const parsed = clauses[idx];
      if (!parsed.isRevision && !parsed.isRule) continue;

      let ambiguous = false;
      let nextVersion = 1;
      let supersedes: string[] = [];
      if (parsed.isRevision) {
        const res = evictSuperseded(active, parsed, evictedIds, evictedBodies);
        active = res.next;
        ambiguous = res.ambiguous;
        nextVersion = res.version;
        supersedes = res.supersededClauseIds;
      }

      const introducesNewRule = parsed.isRule || (parsed.isRevision && (parsed.operation === 'replace' || REPLACEMENT_RE.test(parsed.body)) && !parsed.isPureRevoke);
      if (!introducesNewRule && !ambiguous) continue;

      active = active.filter((item) => !(item.msgId === msg.id && item.body === parsed.body));
      const nextClause: ConstraintClause = { ...parsed, version: nextVersion, supersedes };
      nextClause.raw = formatConstraint(nextClause, ambiguous);
      active.push(nextClause);
    }
  }

  const remainingMsgIds = new Set(active.map((a) => a.msgId).filter((x): x is string => Boolean(x)));
  const supersededIds = new Set([...evictedIds].filter((id) => !remainingMsgIds.has(id)));
  return { list: active.slice(-200), supersededIds, evictedBodies };
}

export function mergeActiveConstraints(
  existing: readonly string[],
  olderMessages: readonly ChatMessage[],
): { constraints: string[]; supersededMessageIds: string[]; rewrittenBodies: Map<string, string>; evictedBodies: Map<string, Set<string>> } {
  const { list, supersededIds, evictedBodies } = applyMessages(existing, olderMessages);
  const rewrittenBodies = new Map<string, string>();
  const byId = new Map<string, string[]>();
  for (const item of list) {
    if (!item.msgId) continue;
    const arr = byId.get(item.msgId) ?? [];
    arr.push(item.body);
    byId.set(item.msgId, arr);
  }
  for (const m of olderMessages) {
    const surviving = byId.get(m.id);
    if (!surviving) continue;
    const joined = surviving.join('、');
    if (joined.length < m.content.replace(/\s+/g, ' ').trim().length) {
      rewrittenBodies.set(m.id, `${joined} (部分旧条款已更新)`);
    }
  }
  return {
    constraints: list.map((c) => c.raw || formatConstraint(c)),
    supersededMessageIds: [...supersededIds],
    rewrittenBodies,
    evictedBodies,
  };
}

export function filterActiveConstraints(
  savedConstraints: readonly string[],
  recentMessages: readonly ChatMessage[],
): { constraints: string[]; supersededIds: Set<string>; evictedBodies: Map<string, Set<string>> } {
  if (savedConstraints.length === 0) return { constraints: [], supersededIds: new Set(), evictedBodies: new Map() };
  const { supersededIds, evictedBodies } = applyMessages(savedConstraints, recentMessages);
  const wildcardEvicted = evictedBodies.get('*');
  const constraints = savedConstraints.filter((entry, idx) => {
    const parsed = parseSavedConstraint(entry, idx);
    if (!parsed) return false;
    if (parsed.msgId && supersededIds.has(parsed.msgId)) return false;
    if (parsed.msgId && evictedBodies.get(parsed.msgId)?.has(parsed.body)) return false;
    if (wildcardEvicted?.has(parsed.body)) return false;
    return true;
  });
  return { constraints, supersededIds, evictedBodies };
}

export function stripSupersededSummaryLines(
  summaryText: string,
  supersededIds: ReadonlySet<string>,
  evictedBodies?: ReadonlyMap<string, ReadonlySet<string>>,
): string {
  if (!summaryText.trim() || (supersededIds.size === 0 && (!evictedBodies || evictedBodies.size === 0))) return summaryText;
  const allBodies = [...new Set([...(evictedBodies?.values() ?? [])].flatMap((s) => [...s]))].filter((b) => b.length >= 2);
  const lines = summaryText.split(/\r?\n/);
  const out: string[] = [];
  for (const rawLine of lines) {
    let line = rawLine;
    let dropped = false;
    for (const id of supersededIds) {
      if (line.includes(`[${id} |`)) { dropped = true; break; }
    }
    if (dropped) continue;
    for (const body of allBodies) {
      if (!line.includes(body)) continue;
      const esc = body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      line = line.replace(
        new RegExp(`(?:([、，,；;])\\s*)?${esc}(?:\\s*([、，,；;]))?`, 'g'),
        (_m, left: string | undefined, right: string | undefined) => (left && right ? left : ''),
      ).replace(/^(\s*-\s*\[[^\]]+\])\s*[、，,；;]+\s*/, '$1 ').replace(/[、，,；;\s]+$/, '').trim();
    }
    if (!line || /^-\s*\[[^\]]+\]\s*$/.test(line) || /^更早背景摘录:\s*$/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

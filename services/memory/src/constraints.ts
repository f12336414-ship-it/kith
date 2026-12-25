import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  classifyActionCategory,
  classifyEnforcement,
  extractTopicTokens,
  hasTopicOverlap,
  isDirectiveEvent,
  isGlobalScopeStatement,
  isPermissiveStatement,
  isRestrictiveDirective,
  PLATFORM_ALIASES,
  scopesCompatible,
  splitExclusionClause,
  textMentionsAlias,
} from './directives.js';
import type { AuthContext, ConstraintActionCategory, ConstraintEnforcement, ConstraintRecord, EntityKind } from './types.js';

interface MemoryCoreStore {
  readonly db: DatabaseSync;
  nextSeq(ownerId: string): number;
  recordChange(ownerId: string, seq: number, targetKind: EntityKind, targetId: string, operation: string, revision: number | null, tombstoneKeyHash: string | null, nowIso: string): void;
}

const GENERIC_SCOPE_TOKENS = new Set(['work', 'ws', 'ops', 'default', 'main', 'global', 'project', 'task', '内容', '运营', '热点', '雷达', '管理', '助手']);

function parseExcludedScopes(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  } catch { return []; }
}

function mapConstraintRow(r: Record<string, unknown>): ConstraintRecord {
  const polarity = r.polarity === 'forbid' ? 'forbid' : 'allow';
  const rawEnf = typeof r.enforcement === 'string' ? r.enforcement : '';
  const enforcement: ConstraintEnforcement =
    rawEnf === 'forbid' || rawEnf === 'require_approval' || rawEnf === 'allow'
      ? rawEnf
      : (polarity === 'allow' ? 'allow' : 'forbid');
  return {
    constraintId: String(r.constraint_id),
    ownerId: String(r.owner_id),
    sourceEventId: String(r.source_event_id),
    originWorkId: typeof r.origin_work_id === 'string' ? r.origin_work_id : null,
    appliesTo: String(r.applies_to),
    actionKey: String(r.action_key),
    actionCategory: (typeof r.action_category === 'string' ? r.action_category : 'general') as ConstraintActionCategory,
    polarity,
    enforcement,
    excludedScopes: parseExcludedScopes(r.excluded_scopes_json),
    summary: String(r.summary),
    status: String(r.status) as ConstraintRecord['status'],
    version: Number(r.version),
    seq: Number(r.seq),
    occurredAt: String(r.occurred_at),
    recordedAt: String(r.recorded_at),
  };
}

export function extractConstraintSummary(body: string, polarity: 'forbid' | 'allow'): string {
  const { excludedText } = splitExclusionClause(body);
  const clauses = body.split(/[，,。；;！!\r\n]+/).map((c) => c.trim()).filter(Boolean);
  const matcher = polarity === 'forbid' ? isRestrictiveDirective : isPermissiveStatement;
  const matched = clauses.filter((c) => matcher(c));
  let text = (matched.length > 0 ? matched.join('；') : body.trim()).replace(/\s+/g, ' ');
  if (excludedText && !text.includes(excludedText)) text = `除了 ${excludedText}，${text}`;
  return text.slice(0, 160);
}

function scopeTokensFor(workId: string, alias?: string | null, title?: string | null): string[] {
  const raw = [workId, alias ?? '', title ?? ''].join(' ').toLowerCase();
  const parts = raw.split(/[:_\-\s/]+/).map((p) => p.trim());
  const out = new Set<string>();
  for (const p of parts) {
    if (!p || GENERIC_SCOPE_TOKENS.has(p)) continue;
    if (p.length >= 2 || p === 'x') out.add(p);
  }
  return [...out];
}

function loadCandidateWorks(db: DatabaseSync, ownerId: string): Map<string, { alias?: string | null; title?: string | null }> {
  const candidates = new Map<string, { alias?: string | null; title?: string | null }>();
  const addWork = (wid: unknown, alias?: unknown, title?: unknown) => {
    const id = typeof wid === 'string' ? wid.trim() : '';
    if (!id || id === 'main' || id === 'global') return;
    if (!candidates.has(id)) {
      candidates.set(id, { alias: typeof alias === 'string' ? alias : null, title: typeof title === 'string' ? title : null });
    }
  };
  for (const r of db.prepare('SELECT work_id, alias, title FROM works WHERE owner_id = ?').all(ownerId) as Array<Record<string, unknown>>) {
    addWork(r.work_id, r.alias, r.title);
  }
  for (const r of db.prepare('SELECT DISTINCT work_id, origin_scope FROM event_context WHERE owner_id = ?').all(ownerId) as Array<Record<string, unknown>>) {
    addWork(r.work_id, r.origin_scope, null);
  }
  for (const r of db.prepare('SELECT DISTINCT applies_to FROM memories WHERE owner_id = ?').all(ownerId) as Array<Record<string, unknown>>) {
    addWork(r.applies_to, null, null);
  }
  return candidates;
}

function matchScopesInText(
  fragment: string,
  candidates: Map<string, { alias?: string | null; title?: string | null }>
): string[] {
  const matched = new Set<string>();
  const matchedPlatforms = new Set<string>();
  for (const [wid, meta] of candidates) {
    const tokens = scopeTokensFor(wid, meta.alias, meta.title);
    const hitDirect = tokens.some((tok) => textMentionsAlias(fragment, tok));
    const hitPlatform = Object.entries(PLATFORM_ALIASES).some(([plat, aliases]) => {
      if (!tokens.includes(plat)) return false;
      const mentioned = aliases.some((a) => textMentionsAlias(fragment, a));
      if (mentioned) matchedPlatforms.add(plat);
      return mentioned;
    });
    if (hitDirect || hitPlatform) matched.add(wid);
  }
  for (const [plat, aliases] of Object.entries(PLATFORM_ALIASES)) {
    if (matchedPlatforms.has(plat) || plat === 'email') continue;
    if (aliases.some((a) => textMentionsAlias(fragment, a))) {
      matched.add(`ws:${plat}-ops`);
    }
  }
  return [...matched];
}

export function resolveDirectiveTargets(
  db: DatabaseSync,
  ownerId: string,
  originWorkId: string | undefined | null,
  body: string
): { targets: string[]; excludedScopes: string[] } {
  const origin = originWorkId?.trim();
  const candidates = loadCandidateWorks(db, ownerId);
  const { excludedText, mainText } = splitExclusionClause(body);
  const excludedScopes = excludedText ? matchScopesInText(excludedText, candidates) : [];
  const excludedSet = new Set(excludedScopes);

  const explicitInMain = matchScopesInText(mainText, candidates).filter((s) => !excludedSet.has(s));
  if (excludedScopes.length > 0) {
    return {
      targets: explicitInMain.length > 0 && !isGlobalScopeStatement(mainText) && !/其他|其余/.test(mainText)
        ? explicitInMain
        : ['global'],
      excludedScopes,
    };
  }
  if (isGlobalScopeStatement(mainText)) return { targets: ['global'], excludedScopes: [] };
  if (explicitInMain.length > 0) return { targets: explicitInMain, excludedScopes: [] };
  if (origin && origin !== 'main' && origin !== 'global') return { targets: [origin], excludedScopes: [] };
  return { targets: ['global'], excludedScopes: [] };
}

export function resolveTargetScopesForDirective(
  db: DatabaseSync,
  ownerId: string,
  originWorkId: string | undefined | null,
  body: string
): string[] {
  return resolveDirectiveTargets(db, ownerId, originWorkId, body).targets;
}

export function materializeConstraintsInTx(
  store: MemoryCoreStore,
  ownerId: string,
  eventId: string,
  workId: string | undefined | null,
  kind: string,
  body: string,
  seq: number,
  occurredAt: string,
  nowIso: string
): void {
  if (!isDirectiveEvent(kind, body)) return;
  const polarity: 'forbid' | 'allow' | null = isRestrictiveDirective(body)
    ? 'forbid'
    : isPermissiveStatement(body) ? 'allow' : null;
  if (!polarity) return;
  const summary = extractConstraintSummary(body, polarity);
  const tokens = extractTopicTokens(summary);
  const actionCategory = classifyActionCategory(summary);
  if (tokens.size === 0 && actionCategory === 'general') return;

  const enforcement = classifyEnforcement(summary, polarity);
  const actionKey = [...tokens].sort().slice(0, 6).join('|') || actionCategory;
  const { targets, excludedScopes } = resolveDirectiveTargets(store.db, ownerId, workId, body);
  for (const appliesTo of targets) {
    const existing = store.db.prepare(
      `SELECT constraint_id, summary, action_category, version FROM constraints WHERE owner_id = ? AND status = 'active' AND applies_to = ?`
    ).all(ownerId, appliesTo) as Array<{ constraint_id: string; summary: string; action_category: string; version: number }>;
    const overlapping = existing.filter((row) =>
      (actionCategory !== 'general' && row.action_category === actionCategory)
      || hasTopicOverlap(extractTopicTokens(row.summary), tokens)
    );
    let nextVersion = 1;
    for (const prev of overlapping) {
      nextVersion = Math.max(nextVersion, Number(prev.version) + 1);
      store.db.prepare(`UPDATE constraints SET status = 'superseded' WHERE owner_id = ? AND constraint_id = ?`)
        .run(ownerId, prev.constraint_id);
    }
    store.db.prepare(
      `INSERT INTO constraints (constraint_id, owner_id, source_event_id, origin_work_id, applies_to, action_key, action_category, polarity, enforcement, excluded_scopes_json, summary, status, version, seq, occurred_at, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`
    ).run(
      `cst_${randomUUID()}`, ownerId, eventId, workId ?? null, appliesTo, actionKey,
      actionCategory, polarity, enforcement, JSON.stringify(excludedScopes),
      summary, nextVersion, seq, occurredAt, nowIso
    );
    const changeSeq = store.nextSeq(ownerId);
    store.recordChange(ownerId, changeSeq, 'event', eventId, 'constraint_updated', nextVersion, null, nowIso);
  }
  for (const excluded of excludedScopes) {
    const prevRows = store.db.prepare(
      `SELECT constraint_id, summary, action_category FROM constraints WHERE owner_id = ? AND status = 'active' AND polarity = 'forbid' AND applies_to = ?`
    ).all(ownerId, excluded) as Array<{ constraint_id: string; summary: string; action_category: string }>;
    for (const prev of prevRows) {
      if ((actionCategory !== 'general' && prev.action_category === actionCategory) || hasTopicOverlap(extractTopicTokens(prev.summary), tokens)) {
        store.db.prepare(`UPDATE constraints SET status = 'superseded' WHERE owner_id = ? AND constraint_id = ?`).run(ownerId, prev.constraint_id);
      }
    }
  }
}

export function listApplicableActiveConstraints(
  store: MemoryCoreStore,
  ownerId: string,
  auth: AuthContext,
  workHint?: string
): ConstraintRecord[] {
  if (auth.restrictedNoPrivate) return [];
  const rows = store.db.prepare(
    `SELECT * FROM constraints WHERE owner_id = ? AND status = 'active' ORDER BY seq DESC LIMIT 100`
  ).all(ownerId) as Array<Record<string, unknown>>;
  const callerWork = auth.role === 'work-scoped-reader' ? auth.workId : workHint;
  return rows.map(mapConstraintRow).filter((c) => {
    if (c.appliesTo === 'global' && callerWork && c.excludedScopes.includes(callerWork)) return false;
    if (auth.role === 'work-scoped-reader') {
      return c.appliesTo === 'global' || Boolean(auth.workId && c.appliesTo === auth.workId);
    }
    if (workHint) return c.appliesTo === 'global' || c.appliesTo === workHint;
    return true;
  });
}

export function constraintConflictsWithStatement(
  constraint: ConstraintRecord,
  scope: string | undefined | null,
  seq: number,
  text: string
): boolean {
  if (constraint.polarity !== 'forbid' || constraint.seq <= seq) return false;
  const effScope = scope ?? 'global';
  if (constraint.appliesTo === 'global' && constraint.excludedScopes.includes(effScope)) return false;
  if (!scopesCompatible(constraint.appliesTo, effScope)) return false;
  if (!isPermissiveStatement(text)) return false;
  if (constraint.actionCategory !== 'general' && classifyActionCategory(text) === constraint.actionCategory) return true;
  return hasTopicOverlap(extractTopicTokens(constraint.summary), extractTopicTokens(text));
}

export function withdrawConstraintsForEvents(store: MemoryCoreStore, ownerId: string, eventIds: readonly string[]): void {
  const stmt = store.db.prepare(`UPDATE constraints SET status = 'withdrawn', summary = '[deleted]' WHERE owner_id = ? AND source_event_id = ?`);
  for (const eid of eventIds) stmt.run(ownerId, eid);
}

export function validateEventArtifactDigestsInTx(
  store: MemoryCoreStore,
  ownerId: string,
  digests: readonly string[] | undefined
): string | null {
  if (!digests || digests.length === 0) return null;
  const check = store.db.prepare('SELECT artifact_id FROM artifacts WHERE owner_id = ? AND digest = ? AND deleted_at IS NULL');
  for (const raw of digests) {
    const clean = raw.trim().toLowerCase();
    if (!clean || !check.get(ownerId, clean)) return `Missing referenced artifact digest: ${raw}`;
  }
  return null;
}

export function bindEventArtifactDigestsInTx(
  store: MemoryCoreStore,
  ownerId: string,
  eventId: string,
  digests: readonly string[] | undefined,
  nowIso: string
): string | null {
  if (!digests || digests.length === 0) return null;
  const find = store.db.prepare('SELECT artifact_id FROM artifacts WHERE owner_id = ? AND digest = ? AND deleted_at IS NULL');
  const ins = store.db.prepare(`INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'event', ?, 'references', 'artifact', ?, ?)`);
  for (const raw of digests) {
    const clean = raw.trim().toLowerCase();
    const row = find.get(ownerId, clean) as { artifact_id: string } | undefined;
    if (!row) return `Missing referenced artifact digest: ${raw}`;
    ins.run(ownerId, eventId, row.artifact_id, nowIso);
  }
  return null;
}

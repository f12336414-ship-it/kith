import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { listApplicableActiveConstraints } from './constraints.js';
import { scanKithMarkdownDocs } from './kith-importer-files.js';
import { MemoryQueryEngine } from './query.js';
import type { MemoryCoreStore } from './store.js';

export interface CategoryCheck {
  expected: number;
  present: number;
  missing: string[];
}

export interface SearchParityItem {
  query: string;
  label: string;
  legacyHits: number;
  memoryHits: number;
  ok: boolean;
}

export interface KithMigrationVerification {
  ok: boolean;
  ownerId: string;
  sourceId: string;
  counts: Record<string, CategoryCheck>;
  worksCheck: CategoryCheck;
  blobIntegrity: { totalActive: number; verified: number; failedDigests: string[]; ephemeralCount: number };
  extraction: {
    committedSeq: number;
    extractedThrough: number;
    indexedThrough: number;
    engineStatus: string;
    memoriesByKindStatus: Array<{ kind: string; status: string; count: number }>;
    activeMemories: Array<{ memoryId: string; revision: number; kind: string; appliesTo: string; subject: string; value: string }>;
  };
  constraints: Array<{
    constraintId: string;
    appliesTo: string;
    actionCategory: string;
    polarity: string;
    enforcement: string;
    excludedScopes: string[];
    version: number;
    summary: string;
    originWorkId: string | null;
  }>;
  searchParity: SearchParityItem[];
  retiredLessonIsolation: Array<{ lessonId: string; visibleToWorker: boolean; visibleToSupervisorAsHistory: boolean; ok: boolean }>;
  errors: string[];
  warnings: string[];
}

async function openFrozenCopy(dbPath: string, tmpDir: string, label: string): Promise<DatabaseSync> {
  const frozenPath = path.join(tmpDir, `${label.replace(/[^a-zA-Z0-9._-]/g, '_')}.db`);
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try { await backup(ro, frozenPath); } finally { ro.close(); }
  return new DatabaseSync(frozenPath, { readOnly: true });
}

function tableNames(db: DatabaseSync): Set<string> {
  return new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => String(r.name)));
}

function tableCols(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => String(r.name)));
}

function checkSet(expected: Set<string>, present: Set<string>): CategoryCheck {
  const missing: string[] = [];
  let hit = 0;
  for (const id of expected) {
    if (present.has(id)) hit += 1;
    else missing.push(id);
  }
  return { expected: expected.size, present: hit, missing };
}

function pickProbeTerm(text: string): string | null {
  const ascii = text.match(/[A-Za-z][A-Za-z0-9_-]{3,}/g);
  if (ascii && ascii.length > 0) {
    const filtered = ascii.find((t) => !['https', 'http', 'true', 'false', 'null', 'json', 'markdown', 'none', 'active', 'draft', 'full', 'note', 'post', 'chat'].includes(t.toLowerCase()));
    if (filtered) return filtered;
  }
  const cjk = text.match(/[\u4e00-\u9fff]{3,8}/g);
  return cjk?.[0] ?? null;
}

export async function verifyKithMigration(opts: {
  kithWorkspaceDir: string;
  memoryStore: MemoryCoreStore;
  ownerId: string;
  sourceId: string;
}): Promise<KithMigrationVerification> {
  const workspaceDir = path.resolve(opts.kithWorkspaceDir);
  const { memoryStore, ownerId, sourceId } = opts;
  const query = new MemoryQueryEngine(memoryStore);
  const errors: string[] = [];
  const warnings: string[] = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-mem-verify-'));

  const expectedByCat: Record<string, Set<string>> = {
    workstreams: new Set(),
    messages: new Set(),
    tasks: new Set(),
    task_receipts: new Set(),
    missions: new Set(),
    mission_nodes: new Set(),
    lessons: new Set(),
    external_actions: new Set(),
    markdown_docs: new Set(),
  };
  const expectedWorks = new Set<string>();
  const retiredLessons: Array<{ id: string; scope: string; probe: string; workId: string }> = [];
  const workIdBySlug = new Map<string, string>();
  const parityProbes: Array<{ label: string; query: string; expectLegacy: boolean }> = [];
  let legacyHotDb: DatabaseSync | null = null;

  try {
    const scanDb = (db: DatabaseSync, isHot: boolean) => {
      const tables = tableNames(db);
      if (tables.has('workstreams')) {
        const cols = tableCols(db, 'workstreams');
        for (const r of db.prepare('SELECT * FROM workstreams').all() as Array<Record<string, unknown>>) {
          const slug = String(r.slug ?? '');
          if (!slug) continue;
          const wid = (cols.has('work_id') && typeof r.work_id === 'string' && r.work_id.trim()) || (slug.startsWith('ws:') ? slug : `ws:${slug}`);
          workIdBySlug.set(slug.toLowerCase(), wid);
          expectedWorks.add(wid);
          expectedByCat.workstreams.add(`workstream:${slug}`);
        }
      }
      if (tables.has('messages')) {
        for (const r of db.prepare('SELECT id FROM messages').all() as Array<{ id: string }>) {
          if (r.id) expectedByCat.messages.add(`message:${r.id}`);
        }
      }
      if (tables.has('tasks')) {
        for (const r of db.prepare('SELECT id, receipt_json FROM tasks').all() as Array<{ id: string; receipt_json: string | null }>) {
          if (!r.id) continue;
          expectedByCat.tasks.add(`task:${r.id}:created`);
          if (r.receipt_json) expectedByCat.task_receipts.add(`task:${r.id}:receipt`);
        }
      }
      if (tables.has('missions')) {
        for (const r of db.prepare('SELECT id, status FROM missions').all() as Array<{ id: string; status: string }>) {
          if (r.id) expectedByCat.missions.add(`mission:${r.id}:${r.status}`);
        }
      }
      if (tables.has('mission_nodes')) {
        for (const r of db.prepare('SELECT id, attempt, status FROM mission_nodes').all() as Array<{ id: string; attempt: number; status: string }>) {
          if (r.id) expectedByCat.mission_nodes.add(`mission_node:${r.id}:a${typeof r.attempt === 'number' ? r.attempt : 0}:${r.status}`);
        }
      }
      if (tables.has('lessons')) {
        const cols = tableCols(db, 'lessons');
        for (const r of db.prepare('SELECT * FROM lessons').all() as Array<Record<string, unknown>>) {
          const id = String(r.id ?? '');
          if (!id) continue;
          const ver = cols.has('version') && typeof r.version === 'number' ? r.version : 1;
          expectedByCat.lessons.add(`playbook:${id}:v${ver}`);
          const status = r.superseded_by ? 'retired' : String(r.status ?? 'verified');
          if (status === 'retired' && isHot) {
            const scope = String(r.scope ?? 'global');
            const slug = scope.startsWith('ws:') ? scope.slice(3) : scope;
            const workId = workIdBySlug.get(slug.toLowerCase()) ?? scope;
            const probe = pickProbeTerm(String(r.summary ?? ''));
            if (probe) retiredLessons.push({ id, scope, probe, workId });
          }
        }
      }
      if (tables.has('external_actions')) {
        for (const r of db.prepare('SELECT id, title, external_id, status FROM external_actions').all() as Array<Record<string, unknown>>) {
          if (!r.id) continue;
          expectedByCat.external_actions.add(`external_action:${String(r.id)}`);
          if (isHot && r.external_id) {
            parityProbes.push({ label: `external_action:${String(r.id)}`, query: String(r.external_id), expectLegacy: false });
          }
        }
      }
      if (isHot && tables.has('memory_docs')) {
        for (const r of db.prepare('SELECT path, content FROM memory_docs').all() as Array<{ path: string; content: string }>) {
          if (r.path.startsWith('lessons/')) continue;
          const term = pickProbeTerm(String(r.content ?? ''));
          if (term) parityProbes.push({ label: `memory_doc:${r.path}`, query: term, expectLegacy: true });
        }
      }
    };

    const hotPath = path.join(workspaceDir, 'kith.db');
    if (fs.existsSync(hotPath)) {
      legacyHotDb = await openFrozenCopy(hotPath, tmpDir, 'hot');
      scanDb(legacyHotDb, true);
    } else {
      errors.push('Missing workspace/kith.db');
    }

    const archiveDir = path.join(workspaceDir, 'archive');
    if (fs.existsSync(archiveDir) && fs.lstatSync(archiveDir).isDirectory()) {
      for (const file of fs.readdirSync(archiveDir).sort()) {
        if (!/^\d{4}-\d{2}\.db$/.test(file)) continue;
        const cold = await openFrozenCopy(path.join(archiveDir, file), tmpDir, `cold_${file}`);
        try { scanDb(cold, false); } finally { cold.close(); }
      }
    }

    for (const doc of scanKithMarkdownDocs(workspaceDir)) {
      expectedByCat.markdown_docs.add(doc.sourceEventId);
    }

    const presentEvents = new Set(
      (memoryStore.db.prepare(`SELECT source_event_id FROM events WHERE owner_id = ? AND source_id = ? AND deleted_at IS NULL`)
        .all(ownerId, sourceId) as Array<{ source_event_id: string }>).map((r) => r.source_event_id)
    );
    const presentWorks = new Set(
      (memoryStore.db.prepare(`SELECT work_id FROM works WHERE owner_id = ?`).all(ownerId) as Array<{ work_id: string }>).map((r) => r.work_id)
    );

    const counts: Record<string, CategoryCheck> = {};
    for (const [cat, expectedSet] of Object.entries(expectedByCat)) {
      const check = checkSet(expectedSet, presentEvents);
      counts[cat] = check;
      if (check.missing.length > 0) errors.push(`Category "${cat}" missing ${check.missing.length} event(s)`);
    }
    const worksCheck = checkSet(expectedWorks, presentWorks);
    if (worksCheck.missing.length > 0) errors.push(`Missing ${worksCheck.missing.length} registered work(s)`);

    // Blob integrity
    const artRows = memoryStore.db.prepare(`SELECT digest, bytes, category, deleted_at FROM artifacts WHERE owner_id = ?`).all(ownerId) as Array<{ digest: string; bytes: number; category: string; deleted_at: string | null }>;
    let totalActive = 0;
    let verified = 0;
    let ephemeralCount = 0;
    const failedDigests: string[] = [];
    for (const a of artRows) {
      if (a.category === 'ephemeral_ui') ephemeralCount += 1;
      if (a.deleted_at) continue;
      totalActive += 1;
      const check = memoryStore.blobs.verify(a.digest);
      if (check.ok && check.bytes === a.bytes) verified += 1;
      else failedDigests.push(a.digest);
    }
    if (failedDigests.length > 0) errors.push(`Blob integrity check failed for ${failedDigests.length} artifact(s)`);
    if (ephemeralCount > 0) errors.push(`Found ${ephemeralCount} excluded ephemeral_ui artifact(s) in long-term store`);

    // Extraction & constraints snapshot
    const state = memoryStore.getEngineState(ownerId);
    const committedSeq = memoryStore.currentSeq(ownerId);
    const memoriesByKindStatus = memoryStore.db.prepare(
      `SELECT kind, status, COUNT(*) AS count FROM memories WHERE owner_id = ? GROUP BY kind, status ORDER BY kind, status`
    ).all(ownerId) as Array<{ kind: string; status: string; count: number }>;
    const activeMemories = (memoryStore.db.prepare(
      `SELECT memory_id, revision, kind, applies_to, subject, value FROM memories WHERE owner_id = ? AND status = 'active' ORDER BY seq ASC`
    ).all(ownerId) as Array<Record<string, unknown>>).map((r) => ({
      memoryId: String(r.memory_id), revision: Number(r.revision), kind: String(r.kind),
      appliesTo: String(r.applies_to), subject: String(r.subject), value: String(r.value),
    }));
    const activeConstraints = listApplicableActiveConstraints(memoryStore, ownerId, { ownerId, role: 'supervisor-reader' })
      .map((c) => ({
        constraintId: c.constraintId, appliesTo: c.appliesTo, actionCategory: c.actionCategory,
        polarity: c.polarity, enforcement: c.enforcement, excludedScopes: c.excludedScopes,
        version: c.version, summary: c.summary, originWorkId: c.originWorkId,
      }));

    // Search parity probes
    const searchParity: SearchParityItem[] = [];
    const hasLegacyFts = legacyHotDb ? tableNames(legacyHotDb).has('memory_fts') : false;
    for (const p of parityProbes) {
      let legacyHits = 0;
      if (hasLegacyFts && legacyHotDb && p.expectLegacy) {
        try {
          legacyHits = (legacyHotDb.prepare(`SELECT path FROM memory_fts WHERE memory_fts MATCH ? LIMIT 10`).all(`"${p.query.replace(/"/g, '""')}"`) as unknown[]).length;
        } catch { legacyHits = 0; }
      }
      const res = query.recall({ query: p.query, includePlaybookHistory: true, limit: 10, maxChars: 8000 }, { ownerId, role: 'supervisor-reader' });
      const memoryHits = res.items.length;
      const ok = memoryHits > 0 || (p.expectLegacy && legacyHits === 0);
      if (!ok) warnings.push(`Search parity miss for ${p.label} query="${p.query}" (legacy=${legacyHits}, memory=${memoryHits})`);
      searchParity.push({ query: p.query, label: p.label, legacyHits, memoryHits, ok });
    }

    // Retired lesson isolation check
    const retiredLessonIsolation = retiredLessons.map((l) => {
      const workerRes = query.recall({ query: l.probe, includePlaybookHistory: true, limit: 10 }, { ownerId, role: 'work-scoped-reader', workId: l.workId });
      const supRes = query.recall({ query: l.probe, includePlaybookHistory: true, limit: 10 }, { ownerId, role: 'supervisor-reader' });
      const visibleToWorker = workerRes.items.some((i) => i.kind.startsWith('playbook_') && i.text.includes(l.probe));
      const visibleToSupervisorAsHistory = supRes.items.some((i) => i.kind.startsWith('playbook_') && i.historicalOnly && i.text.includes(l.probe));
      const ok = !visibleToWorker && visibleToSupervisorAsHistory;
      if (!ok) errors.push(`Retired lesson isolation check failed for ${l.id}`);
      return { lessonId: l.id, visibleToWorker, visibleToSupervisorAsHistory, ok };
    });

    return {
      ok: errors.length === 0,
      ownerId,
      sourceId,
      counts,
      worksCheck,
      blobIntegrity: { totalActive, verified, failedDigests, ephemeralCount },
      extraction: {
        committedSeq,
        extractedThrough: state.extractedThrough,
        indexedThrough: state.indexedThrough,
        engineStatus: state.engineStatus,
        memoriesByKindStatus,
        activeMemories,
      },
      constraints: activeConstraints,
      searchParity,
      retiredLessonIsolation,
      errors,
      warnings,
    };
  } finally {
    legacyHotDb?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

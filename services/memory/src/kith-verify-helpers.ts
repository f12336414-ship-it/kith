import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

export interface CategoryCheck {
  expected: number;
  present: number;
  missing: string[];
}

export interface LegacyVerifyScanState {
  expectedByCat: Record<string, Set<string>>;
  expectedWorks: Set<string>;
  retiredLessons: Array<{ id: string; scope: string; probe: string; workId: string }>;
  workIdBySlug: Map<string, string>;
  parityProbes: Array<{ label: string; query: string; expectLegacy: boolean }>;
}

export function createLegacyVerifyScanState(): LegacyVerifyScanState {
  return {
    expectedByCat: {
      workstreams: new Set(),
      messages: new Set(),
      tasks: new Set(),
      task_receipts: new Set(),
      missions: new Set(),
      mission_nodes: new Set(),
      lessons: new Set(),
      external_actions: new Set(),
      markdown_docs: new Set(),
    },
    expectedWorks: new Set(),
    retiredLessons: [],
    workIdBySlug: new Map(),
    parityProbes: [],
  };
}

export async function openFrozenVerifyDbCopy(dbPath: string, tmpDir: string, label: string): Promise<DatabaseSync> {
  const frozenPath = path.join(tmpDir, `${label.replace(/[^a-zA-Z0-9._-]/g, '_')}.db`);
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try { await backup(ro, frozenPath); } finally { ro.close(); }
  return new DatabaseSync(frozenPath, { readOnly: true });
}

export function verifyTableNames(db: DatabaseSync): Set<string> {
  return new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => String(r.name)));
}

export function verifyTableCols(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => String(r.name)));
}

export function checkIdSet(expected: Set<string>, present: Set<string>): CategoryCheck {
  const missing: string[] = [];
  let hit = 0;
  for (const id of expected) {
    if (present.has(id)) hit += 1;
    else missing.push(id);
  }
  return { expected: expected.size, present: hit, missing };
}

export function pickProbeTerm(text: string): string | null {
  const ascii = text.match(/[A-Za-z][A-Za-z0-9_-]{3,}/g);
  if (ascii && ascii.length > 0) {
    const filtered = ascii.find((t) => !['https', 'http', 'true', 'false', 'null', 'json', 'markdown', 'none', 'active', 'draft', 'full', 'note', 'post', 'chat'].includes(t.toLowerCase()));
    if (filtered) return filtered;
  }
  const cjk = text.match(/[\u4e00-\u9fff]{3,8}/g);
  return cjk?.[0] ?? null;
}

export function scanLegacyDbForVerify(db: DatabaseSync, isHot: boolean, state: LegacyVerifyScanState): void {
  const { expectedByCat, expectedWorks, retiredLessons, workIdBySlug, parityProbes } = state;
  const tables = verifyTableNames(db);
  if (tables.has('workstreams')) {
    const cols = verifyTableCols(db, 'workstreams');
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
    const cols = verifyTableCols(db, 'lessons');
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
}

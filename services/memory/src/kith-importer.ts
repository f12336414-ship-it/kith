import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { collectFromKithDb, type PendingEventItem } from './kith-importer-db.js';
import {
  extractAttachmentRefs,
  type ImporterGaps,
  ingestAttachmentRef,
  scanKithMarkdownDocs,
} from './kith-importer-files.js';
import type { MemoryCoreStore } from './store.js';

export interface ImportKithWorkspaceOptions {
  kithWorkspaceDir: string;
  memoryStore: MemoryCoreStore;
  ownerId: string;
  sourceId: string;
}

export interface ImportKithWorkspaceResult {
  ownerId: string;
  sourceId: string;
  inserted: number;
  deduplicated: number;
  conflicts: number;
  tombstoned: number;
  artifactsImported: number;
  excludedEphemeral: number;
  worksRegistered: number;
  coldArchivesScanned: string[];
  gaps: ImporterGaps;
}

async function openFrozenCopy(dbPath: string, tmpDir: string, label: string): Promise<DatabaseSync> {
  const frozenPath = path.join(tmpDir, `${label.replace(/[^a-zA-Z0-9._-]/g, '_')}.db`);
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    await backup(ro, frozenPath);
  } finally {
    ro.close();
  }
  return new DatabaseSync(frozenPath, { readOnly: true });
}

export async function importKithWorkspace(opts: ImportKithWorkspaceOptions): Promise<ImportKithWorkspaceResult> {
  const workspaceDir = path.resolve(opts.kithWorkspaceDir);
  const { memoryStore, ownerId, sourceId } = opts;
  const gaps: ImporterGaps = { missingFiles: [], missingColumns: [], missingTables: [], rejectedPaths: [] };
  const collected: PendingEventItem[] = [];
  const works: Array<{ workId: string; alias: string; title: string }> = [];
  const workIdBySlug = new Map<string, string>();
  const coldArchivesScanned: string[] = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-mem-imp-'));

  try {
    const hotPath = path.join(workspaceDir, 'kith.db');
    if (fs.existsSync(hotPath)) {
      const hot = await openFrozenCopy(hotPath, tmpDir, 'hot');
      try { collectFromKithDb(hot, 'kith.db', false, sourceId, gaps, collected, works, workIdBySlug); } finally { hot.close(); }
    } else {
      gaps.missingFiles.push({ path: 'kith.db', sourceEventId: 'workspace' });
    }

    const archiveDir = path.join(workspaceDir, 'archive');
    if (fs.existsSync(archiveDir) && fs.lstatSync(archiveDir).isDirectory()) {
      for (const file of fs.readdirSync(archiveDir).sort()) {
        if (!/^\d{4}-\d{2}\.db$/.test(file)) continue;
        coldArchivesScanned.push(file);
        const cold = await openFrozenCopy(path.join(archiveDir, file), tmpDir, `cold_${file}`);
        try { collectFromKithDb(cold, `archive/${file}`, true, sourceId, gaps, collected, works, workIdBySlug); } finally { cold.close(); }
      }
    }

    for (const doc of scanKithMarkdownDocs(workspaceDir)) {
      collected.push({
        event: {
          sourceEventId: doc.sourceEventId, kind: 'memory_doc', actor: 'kith-memory-doc',
          body: doc.body, occurredAt: doc.occurredAt,
          context: { workId: doc.slug ? (workIdBySlug.get(doc.slug.toLowerCase()) ?? `ws:${doc.slug}`) : 'global' },
          metadata: { relPath: doc.relPath, frontmatterStripped: doc.frontmatterStripped },
        },
        artifactRefs: extractAttachmentRefs(doc.body),
      });
    }

    memoryStore.ensureOwner(ownerId);
    memoryStore.registerSource(ownerId, sourceId, 'kith-workspace-import');
    for (const w of works) memoryStore.registerWork(ownerId, w.workId, w.alias, w.title);

    const results = memoryStore.appendEvents(ownerId, sourceId, collected.map((c) => c.event));
    let inserted = 0;
    let deduplicated = 0;
    let conflicts = 0;
    let tombstoned = 0;
    let artifactsImported = 0;
    let excludedEphemeral = 0;
    const seenArtifacts = new Set<string>();
    const insRel = memoryStore.db.prepare(
      `INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'event', ?, 'references', 'artifact', ?, ?)`
    );

    for (let i = 0; i < results.length; i += 1) {
      const r = results[i];
      if (r.status === 'inserted') inserted += 1;
      else if (r.status === 'deduplicated') deduplicated += 1;
      else if (r.status === 'conflict') conflicts += 1;
      else if (r.status === 'tombstoned') tombstoned += 1;
      if (!r.eventId || r.status === 'tombstoned') continue;
      for (const rawRef of collected[i].artifactRefs) {
        const res = ingestAttachmentRef({
          workspaceRoot: workspaceDir, rawRef, sourceEventId: r.sourceEventId, ownerId, store: memoryStore, gaps,
        });
        if (res.status === 'ephemeral') excludedEphemeral += 1;
        else if (res.status === 'imported' && res.artifactId) {
          if (!seenArtifacts.has(res.artifactId)) { seenArtifacts.add(res.artifactId); artifactsImported += 1; }
          insRel.run(ownerId, r.eventId, res.artifactId, new Date().toISOString());
        }
      }
    }

    return {
      ownerId, sourceId, inserted, deduplicated, conflicts, tombstoned,
      artifactsImported, excludedEphemeral, worksRegistered: works.length, coldArchivesScanned, gaps,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

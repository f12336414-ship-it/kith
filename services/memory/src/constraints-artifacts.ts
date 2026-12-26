import type { DatabaseSync } from 'node:sqlite';

interface ArtifactTxStore {
  readonly db: DatabaseSync;
}

export function validateEventArtifactDigestsInTx(
  store: ArtifactTxStore,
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
  store: ArtifactTxStore,
  ownerId: string,
  eventId: string,
  digests: readonly string[] | undefined,
  nowIso: string
): { error: string | null; boundArtifactIds: string[] } {
  const boundArtifactIds: string[] = [];
  if (!digests || digests.length === 0) return { error: null, boundArtifactIds };
  const find = store.db.prepare('SELECT artifact_id FROM artifacts WHERE owner_id = ? AND digest = ? AND deleted_at IS NULL');
  const ins = store.db.prepare(`INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'event', ?, 'references', 'artifact', ?, ?)`);
  for (const raw of digests) {
    const clean = raw.trim().toLowerCase();
    const row = find.get(ownerId, clean) as { artifact_id: string } | undefined;
    if (!row) return { error: `Missing referenced artifact digest: ${raw}`, boundArtifactIds };
    const result = ins.run(ownerId, eventId, row.artifact_id, nowIso);
    if (Number(result.changes ?? 0) > 0) boundArtifactIds.push(row.artifact_id);
  }
  return { error: null, boundArtifactIds };
}

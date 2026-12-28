export interface ArtifactOwner {
  taskId: string;
  missionId?: string;
  nodeKey?: string;
}

const ARTIFACT_SEGMENT_RE = /^[\p{L}\p{N}._-]+$/u;

/** A pure lexical check, never proof of filesystem ownership on its own. */
export function isOwnedArtifactPath(rel: string, owner: ArtifactOwner): boolean {
  if (!rel || rel.includes('\\') || rel.includes('..') || rel.startsWith('/')) return false;
  const parts = rel.split('/');
  if (parts.length < 4 || parts[0] !== 'artifacts' ||
      parts.some(seg => !seg || seg === '.' || seg === '..' || !ARTIFACT_SEGMENT_RE.test(seg))) return false;
  return /^\d{4}-\d{2}$/.test(parts[1]) && parts[2] === owner.taskId ||
    parts[1] === 'missions' && !!owner.missionId && parts[2] === owner.missionId && !!owner.nodeKey && parts[3] === owner.nodeKey && parts.length >= 5;
}

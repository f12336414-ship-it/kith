import path from 'node:path';
import type { TaskCapabilityCeiling, TaskTrustedContext } from '../../contracts/task-control-types.js';
import type { WorkstreamAutonomy } from '../../contracts/workstream-types.js';

const AUTONOMY_RANK: Record<WorkstreamAutonomy, number> = {
  manual: 0,
  draft: 1,
  full: 2,
};

export function normalizeAutonomy(value: unknown, fallback: WorkstreamAutonomy = 'manual'): WorkstreamAutonomy {
  return value === 'full' || value === 'draft' || value === 'manual' ? value : fallback;
}

export function narrowerAutonomy(a: unknown, b: unknown): WorkstreamAutonomy {
  const na = normalizeAutonomy(a, 'manual');
  const nb = normalizeAutonomy(b, 'manual');
  return AUTONOMY_RANK[na] <= AUTONOMY_RANK[nb] ? na : nb;
}

function normalizeRoot(root: string): string {
  return path.resolve(root);
}

function intersectWriteRoots(
  a?: readonly string[],
  b?: readonly string[]
): string[] | undefined {
  if (a !== undefined && a.length === 0) return [];
  if (b !== undefined && b.length === 0) return [];
  if (!a && !b) return undefined;
  if (!a) return b?.map(normalizeRoot);
  if (!b) return a.map(normalizeRoot);
  const resolvedA = a.map(normalizeRoot);
  const resolvedB = b.map(normalizeRoot);
  const out: string[] = [];
  for (const ra of resolvedA) {
    for (const rb of resolvedB) {
      if (ra === rb || ra.startsWith(rb + path.sep)) {
        if (!out.includes(ra)) out.push(ra);
      } else if (rb.startsWith(ra + path.sep)) {
        if (!out.includes(rb)) out.push(rb);
      }
    }
  }
  // Empty intersection rejects all writes rather than falling back to parent roots.
  return out;
}

export function intersectCapabilityCeilings(
  base: TaskCapabilityCeiling,
  narrow?: Partial<TaskCapabilityCeiling>
): TaskCapabilityCeiling {
  if (!narrow) return { ...base, ...(base.allowedWriteRoots ? { allowedWriteRoots: [...base.allowedWriteRoots] } : {}) };
  const autonomy = narrow.autonomy ? narrowerAutonomy(base.autonomy, narrow.autonomy) : base.autonomy;
  const previewOnly = Boolean(base.previewOnly || narrow.previewOnly);
  const readOnly = Boolean(base.readOnly || narrow.readOnly);
  const denyPlatformWrites = Boolean(base.denyPlatformWrites || narrow.denyPlatformWrites || previewOnly || readOnly);
  const allowDiscoveryReadOnly = Boolean(base.allowDiscoveryReadOnly && (narrow.allowDiscoveryReadOnly ?? true));
  const allowedWriteRoots = intersectWriteRoots(base.allowedWriteRoots, narrow.allowedWriteRoots);
  return {
    autonomy,
    ...(previewOnly ? { previewOnly: true } : {}),
    ...(readOnly ? { readOnly: true } : {}),
    ...(denyPlatformWrites ? { denyPlatformWrites: true } : {}),
    ...(allowDiscoveryReadOnly ? { allowDiscoveryReadOnly: true } : {}),
    ...(allowedWriteRoots !== undefined ? { allowedWriteRoots } : {}),
    origin: narrow.origin ?? base.origin,
    ...(narrow.parentTaskId ?? base.parentTaskId ? { parentTaskId: narrow.parentTaskId ?? base.parentTaskId } : {}),
    ...(narrow.workstreamControlRevision ?? base.workstreamControlRevision !== undefined
      ? { workstreamControlRevision: narrow.workstreamControlRevision ?? base.workstreamControlRevision }
      : {}),
  };
}

export function isUserInitiatedOrigin(origin?: TaskTrustedContext['origin']): boolean {
  return origin === 'user_web' || origin === 'user_workstream' || origin === 'user_im' || origin === 'user_chat';
}

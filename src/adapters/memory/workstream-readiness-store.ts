import fs from 'node:fs';
import path from 'node:path';
import type {
  WorkstreamGatewaySyncResult,
  WorkstreamReadinessRecord,
} from '../../contracts/memory-health-types.js';

export interface WorkstreamReadinessTarget {
  slug: string;
  workId?: string;
}

export interface WorkstreamReadinessContext {
  mode: 'gateway' | 'direct';
  gatewayUrl?: string;
  gatewayRoot?: string;
  memoryBaseUrl?: string;
}

export function normalizeEndpointUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${cleanPath}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function checkReadinessRecordForTarget(
  rec: WorkstreamReadinessRecord | undefined,
  target: WorkstreamReadinessTarget,
  ctx: WorkstreamReadinessContext,
): { ready: boolean; reason: string } {
  if (!rec) return { ready: false, reason: 'missing' };
  if (target.workId && rec.workId !== target.workId) {
    return { ready: false, reason: 'work_id_changed' };
  }
  if (ctx.memoryBaseUrl && rec.memoryBaseUrl !== ctx.memoryBaseUrl) {
    return { ready: false, reason: 'memory_url_changed' };
  }
  if (ctx.mode === 'direct') {
    if (rec.mode !== 'direct' || rec.state !== 'skipped_direct') {
      return { ready: false, reason: 'mode_changed' };
    }
    return { ready: true, reason: 'skipped_direct' };
  }
  if (rec.mode !== 'gateway') {
    return { ready: false, reason: rec.state === 'skipped_direct' ? 'skipped_direct' : 'mode_changed' };
  }
  if (ctx.gatewayUrl && rec.gatewayUrl !== ctx.gatewayUrl) {
    return { ready: false, reason: 'gateway_changed' };
  }
  if (ctx.gatewayRoot && rec.gatewayRoot !== ctx.gatewayRoot) {
    return { ready: false, reason: 'gateway_changed' };
  }
  if (rec.state !== 'ready') return { ready: false, reason: rec.state };
  if (rec.verifiedRead !== true) return { ready: false, reason: 'unverified' };
  return { ready: true, reason: 'ready' };
}

export class WorkstreamReadinessStore {
  private readonly filePath: string;

  constructor(workspaceDir: string) {
    this.filePath = path.join(workspaceDir, 'workstream-gateway-readiness.json');
  }

  readAll(): Record<string, WorkstreamReadinessRecord> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      return raw as Record<string, WorkstreamReadinessRecord>;
    } catch {
      return {};
    }
  }

  record(res: WorkstreamGatewaySyncResult): WorkstreamReadinessRecord {
    const all = this.readAll();
    const prev = all[res.slug];
    const now = res.checkedAt ?? new Date().toISOString();
    const next: WorkstreamReadinessRecord = {
      slug: res.slug,
      ...(res.workId ? { workId: res.workId } : prev?.workId ? { workId: prev.workId } : {}),
      ...(res.mode ? { mode: res.mode } : {}),
      ...(res.gatewayUrl ? { gatewayUrl: res.gatewayUrl } : {}),
      ...(res.gatewayRoot ? { gatewayRoot: res.gatewayRoot } : {}),
      ...(res.memoryBaseUrl ? { memoryBaseUrl: res.memoryBaseUrl } : {}),
      state: res.state ?? (res.ok ? 'ready' : 'failed'),
      synced: res.synced,
      verifiedRead: res.verifiedRead,
      detail: res.detail,
      ...(res.error ? { error: res.error } : {}),
      updatedAt: now,
      attempts: (prev?.attempts ?? 0) + 1,
    };
    all[res.slug] = next;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.filePath);
    return next;
  }

  list(): WorkstreamReadinessRecord[] {
    return Object.values(this.readAll()).sort((a, b) => a.slug.localeCompare(b.slug));
  }
}

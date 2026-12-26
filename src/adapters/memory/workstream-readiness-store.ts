import fs from 'node:fs';
import path from 'node:path';
import type {
  WorkstreamGatewaySyncResult,
  WorkstreamReadinessRecord,
} from '../../contracts/memory-health-types.js';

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

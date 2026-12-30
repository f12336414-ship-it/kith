import type { ArchivePort, BackupPort, MaintenancePort, ObservabilityPort, ObservabilityUiPort } from '../../contracts/ports.js';
import type {
  EvolutionRunRecord,
  ProactiveItem,
  ProactiveSignalInput,
  ProactiveStateRecord,
  ResourceLockRecord,
} from '../../contracts/runtime-types.js';
import type { DoctorReport } from '../../contracts/settings-types.js';
import type { UsageSummary } from '../../contracts/types.js';
import { decodePathParam, type WebRouteModule } from './web-http.js';

export interface ProactiveRouteService {
  listState(): { items: ProactiveItem[]; topics: ProactiveStateRecord[] };
  ingestSignal(signal: ProactiveSignalInput): Promise<{ accepted: boolean; delivered: boolean; item?: ProactiveItem }>;
  recordFeedback(topicKey: string, outcome: 'acked' | 'ignored', itemId?: string): void;
}

export interface EvolutionRouteService {
  listRuns(): EvolutionRunRecord[];
  applyL1Skill(name: string, description: string, scope: string, content: string): EvolutionRunRecord | Promise<EvolutionRunRecord>;
  approveAndMergeL3(runId: string): EvolutionRunRecord | Promise<EvolutionRunRecord>;
  rejectL3Run(runId: string): EvolutionRunRecord | Promise<EvolutionRunRecord>;
}

export interface OpsRoutesDeps {
  proactive: ProactiveRouteService;
  evolution: EvolutionRouteService;
  billing: { summary(): UsageSummary };
  getStatus(): { engine: string; activeSessionId: string | null; busy: boolean; activeLocks: ResourceLockRecord[] };
  maintenance: Pick<MaintenancePort, 'runMaintenance'>;
  archive: ArchivePort;
  doctor: { run(): Promise<DoctorReport> };
  backup: BackupPort;
  observability: Pick<ObservabilityPort, 'testConnection'>;
  observabilityUi?: ObservabilityUiPort;
}

export function createOpsRoutes(deps: OpsRoutesDeps): WebRouteModule {
  return {
    name: 'ops',
    async handle({ method, url, req, res, readJson, sendJson }) {
      const p = url.pathname;
      if (method === 'GET' && p === '/api/proactive') {
        sendJson(200, deps.proactive.listState());
        return true;
      }
      if (method === 'POST' && p === '/api/proactive/signal') {
        const body = await readJson();
        sendJson(200, await deps.proactive.ingestSignal(body as unknown as ProactiveSignalInput));
        return true;
      }
      if (method === 'POST' && p === '/api/proactive/ack') {
        const body = await readJson();
        const itemId = typeof body.itemId === 'string' && body.itemId.trim() ? body.itemId.trim() : undefined;
        deps.proactive.recordFeedback(String(body.topicKey ?? ''), body.outcome === 'ignored' ? 'ignored' : 'acked', itemId);
        sendJson(200, { ok: true });
        return true;
      }
      if (method === 'GET' && p === '/api/evolution') {
        sendJson(200, { runs: deps.evolution.listRuns() });
        return true;
      }
      if (method === 'POST' && p === '/api/evolution/l1-skill') {
        const body = await readJson();
        const run = await deps.evolution.applyL1Skill(
          String(body.name ?? ''),
          String(body.description ?? ''),
          String(body.scope ?? 'general'),
          String(body.content ?? '')
        );
        sendJson(200, { run });
        return true;
      }
      if (method === 'POST' && /^\/api\/evolution\/[^/]+\/approve$/.test(p)) {
        sendJson(200, { run: await deps.evolution.approveAndMergeL3(decodePathParam(p.split('/')[3])) });
        return true;
      }
      if (method === 'POST' && /^\/api\/evolution\/[^/]+\/reject$/.test(p)) {
        sendJson(200, { run: await deps.evolution.rejectL3Run(decodePathParam(p.split('/')[3])) });
        return true;
      }
      if (method === 'GET' && p === '/api/usage') {
        sendJson(200, { usage: deps.billing.summary(), status: deps.getStatus() });
        return true;
      }
      if (method === 'POST' && p === '/api/maintenance') {
        sendJson(200, deps.maintenance.runMaintenance());
        return true;
      }
      if (method === 'POST' && p === '/api/archive') {
        const body = await readJson();
        sendJson(200, deps.archive.archiveOlderThan(typeof body.retentionDays === 'number' ? body.retentionDays : 90));
        return true;
      }
      if (method === 'GET' && p === '/api/doctor') {
        sendJson(200, await deps.doctor.run());
        return true;
      }
      if (method === 'POST' && p === '/api/observability/test') {
        sendJson(200, await deps.observability.testConnection());
        return true;
      }
      if (method === 'GET' && p === '/api/observability/open' && deps.observabilityUi) {
        const opened = await deps.observabilityUi.createAutoLoginRedirect(req.headers.host, url.searchParams.get('path') ?? '/');
        if (opened.setCookies.length > 0) res.setHeader('Set-Cookie', opened.setCookies);
        res.setHeader('Cache-Control', 'no-store');
        res.statusCode = 302;
        res.setHeader('Location', opened.location);
        res.end();
        return true;
      }
      if (method === 'GET' && p === '/api/backup/export') {
        const { filename, buffer } = await deps.backup.exportWorkspaceArchive();
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.end(buffer);
        return true;
      }
      return false;
    },
  };
}

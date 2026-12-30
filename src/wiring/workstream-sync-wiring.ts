import { WorkstreamGatewaySync } from '../adapters/memory/workstream-gateway-sync.js';
import type { EventBusPort } from '../contracts/events.js';
import type { SecretsPort, SettingsPort, WorkstreamRepo } from '../contracts/ports.js';
import type { LocalExecutionConstraintRepo } from '../contracts/memory-constraints.js';
import type { PermissionJournal } from '../contracts/permissions.js';
import type { DoctorCheckItem } from '../contracts/settings-types.js';
import { redactSecrets } from '../kernel/dlp.js';
import { auditGoalPolicy } from '../runtime/permissions/permission-audit.js';
import type { MemoryServiceWiring } from './memory-wiring.js';

export interface WorkstreamSyncWiringDeps {
  rootDir: string;
  workspaceDir: string;
  eventBus: EventBusPort;
  memoryService: MemoryServiceWiring;
  localConstraints: Pick<LocalExecutionConstraintRepo,'listActive'>;
  journal?: PermissionJournal;
  workstreamRepo: Pick<WorkstreamRepo, 'list'>;
  settings: Pick<SettingsPort, 'get'>;
  secrets: Pick<SecretsPort, 'get'> & { reload?(): void };
}

export interface WorkstreamSyncWiring {
  syncAllWorkstreams(): Promise<unknown>;
  getPermissionAudit(): ReturnType<typeof auditGoalPolicy>;
  doctorExtraChecks(): Promise<DoctorCheckItem[]>;
  dispose(): void;
}

export function wireWorkstreamSyncAndAudit(deps: WorkstreamSyncWiringDeps): WorkstreamSyncWiring {
  const memCfg = deps.settings.get().memoryService;
  const gatewaySync = deps.memoryService.client
    ? new WorkstreamGatewaySync({
        rootDir: deps.rootDir,
        workspaceDir: deps.workspaceDir,
        gatewayRoot: memCfg?.mcpGatewayRoot,
        gatewayUrl: memCfg?.mcpGatewayUrl,
        memoryBaseUrl: memCfg?.baseUrl,
        gatewayEnabled: Boolean(memCfg?.mcpGatewayUrl),
        client: deps.memoryService.client,
        secrets: deps.secrets,
        redact: redactSecrets,
      })
    : undefined;

  let disposed = false;
  if (gatewaySync && deps.memoryService.enabled) {
    queueMicrotask(() => {
      if (disposed) return;
      const targets = deps.workstreamRepo.list()
        .filter((w) => w.status === 'active')
        .map((w) => ({ slug: w.slug, workId: w.workId, title: w.title, status: w.status }));
      void gatewaySync.retryPending(targets).then((res) => {
        if (!res.ok) console.warn('[kith] Startup workstream gateway retry incomplete:', redactSecrets(res.detail));
      }).catch((err) => {
        console.warn('[kith] Startup workstream gateway retry error:', redactSecrets(err instanceof Error ? err.message : String(err)));
      });
    });
  }

  const unsubscribe = deps.eventBus.on('workstream.lifecycle', (ev) => {
    if (!gatewaySync || !deps.memoryService.enabled) return;
    void gatewaySync.syncWorkstream({
      slug: ev.slug,
      workId: ev.workId,
      title: ev.title,
      status: ev.status,
    }).then((res) => {
      if (!res.ok || (ev.status === 'active' && res.state !== 'skipped_direct' && !res.verifiedRead)) {
        console.warn(`[kith] Workstream gateway sync incomplete (${ev.slug}, state=${res.state ?? 'unknown'}):`, redactSecrets(res.error ?? res.detail));
      }
    }).catch((err) => {
      console.warn(`[kith] Workstream gateway sync error (${ev.slug}):`, redactSecrets(err instanceof Error ? err.message : String(err)));
    });
  });

  const getPermissionAudit = () => auditGoalPolicy(deps.localConstraints.listActive(), deps.journal);

  const syncAllWorkstreams = async () => {
    if (!gatewaySync || !deps.memoryService.enabled) {
      return { ok: false, synced: false, results: [], detail: 'independent memory service disabled' };
    }
    const targets = deps.workstreamRepo.list()
      .filter((w) => w.status === 'active')
      .map((w) => ({ slug: w.slug, workId: w.workId, title: w.title, status: w.status }));
    return gatewaySync.syncAll(targets);
  };

  const doctorExtraChecks = async (): Promise<DoctorCheckItem[]> => {
    const checks: DoctorCheckItem[] = [];
    const client = deps.memoryService.enabled ? deps.memoryService.client : undefined;
    if (client) {
      try {
        const h = await client.health({ role: 'supervisor' });
        const lag = h.indexLagSeq ?? 0;
        checks.push({
          id: 'memory-daemon',
          label: 'Memory Daemon',
          ok: Boolean(h.ok),
          detail: `seq=${h.committedSeq}, lag=${lag}, engine=${h.engineStatus ?? 'unknown'}`,
          actionHint: h.ok ? undefined : 'Run npm run recover:stack to inspect/restart com.kith.memory.',
        });
      } catch (err) {
        checks.push({
          id: 'memory-daemon',
          label: 'Memory Daemon',
          ok: false,
          detail: redactSecrets(err instanceof Error ? err.message : String(err)),
          actionHint: 'Run npm run recover:stack to inspect/restart com.kith.memory.',
        });
      }
      if (client.probeMcp) {
        const probe = await client.probeMcp({ role: 'supervisor' }, { timeoutMs: 1500 });
        checks.push({
          id: 'memory-mcp-gateway',
          label: 'Memory MCP Gateway',
          ok: probe.ok,
          detail: probe.ok
            ? `viaGateway=${probe.viaGateway}, tools=${probe.toolCount}`
            : redactSecrets(probe.error ?? 'probe failed'),
          actionHint: probe.ok ? undefined : 'Run npm run recover:stack to check mcp-gateway-hub and tokens.',
        });
      }
      const outbox = deps.memoryService.getOutboxStats();
      const reconcile = deps.memoryService.syncWorker?.getReconciliationState();
      const reconcileOk = !reconcile || reconcile.status === 'clean';
      const outboxOk = outbox.failed === 0 && outbox.conflict === 0 && reconcileOk;
      checks.push({
        id: 'memory-outbox',
        label: 'Memory Outbox',
        ok: outboxOk,
        detail: `pending=${outbox.pending}, failed=${outbox.failed}, conflict=${outbox.conflict}${reconcile ? `, reconcile=${reconcile.status}(missing=${reconcile.missingCount})` : ''}`,
        actionHint: !reconcileOk
          ? `Memory reconciliation is ${reconcile!.status}; inspect GET /api/memory/reconcile and resolve via POST /api/memory/reconcile.`
          : (outboxOk ? undefined : 'Inspect failed/conflict outbox items and trigger memory sync.'),
      });
      if (gatewaySync) {
        const activeTargets = deps.workstreamRepo.list()
          .filter((w) => w.status === 'active')
          .map((w) => ({ slug: w.slug, workId: w.workId }));
        const unready = gatewaySync.getUnreadyActiveWorkstreams(activeTargets);
        checks.push({
          id: 'workstream-gateway-readiness',
          label: 'Workstream Gateway Readiness',
          ok: unready.length === 0,
          detail: unready.length === 0
            ? `${activeTargets.length} active workstream(s) ready for current mode (${gatewaySync.isGatewayEnabled() ? 'gateway' : 'direct'})`
            : `unready (${gatewaySync.isGatewayEnabled() ? 'gateway' : 'direct'}): ${unready.map((u) => `${u.slug}(${u.state})`).join(', ')}`,
          actionHint: unready.length === 0 ? undefined : 'Run POST /api/memory/v2/sync-workstreams or npm run recover:stack',
        });
      }
    }
    const audit = getPermissionAudit();
    checks.push({
      id: 'permission-audit',
      label: 'Permission Audit',
      ok: audit.warnings.length === 0,
      detail: audit.summary,
      actionHint: audit.warnings.length > 0 ? audit.warnings[0] : undefined,
    });
    return checks;
  };

  return {
    syncAllWorkstreams,
    getPermissionAudit,
    doctorExtraChecks,
    dispose: () => { disposed = true; unsubscribe(); },
  };
}

import type {
  MemoryDaemonHealthDto,
  MemoryHealthSubsystems,
  MemoryMcpProbeResult,
  MemoryReconciliationReport,
  MemoryRoleTelemetry,
  MemoryServiceClientPort,
  MemorySyncStats,
} from '../../contracts/memory-service-ports.js';

const DEGRADED_ENGINE_STATES = new Set(['timeout', 'error', 'quarantined', 'offline', 'degraded']);

export function buildHealthPayload(
  client: MemoryServiceClientPort,
  healthSettled: PromiseSettledResult<MemoryDaemonHealthDto>,
  probeSettled: PromiseSettledResult<MemoryMcpProbeResult> | null,
  outbox: MemorySyncStats | undefined,
  reconciliation?: MemoryReconciliationReport,
) {
  const telemetry = client.getTelemetry?.();
  const daemon = healthSettled.status === 'fulfilled' ? healthSettled.value : null;
  const healthErr = healthSettled.status === 'rejected'
    ? (healthSettled.reason instanceof Error ? healthSettled.reason.message : String(healthSettled.reason))
    : undefined;
  const syncOk = Boolean(daemon?.ok);
  const pending = outbox?.pending ?? 0;
  const failed = outbox?.failed ?? 0;
  const conflict = outbox?.conflict ?? 0;
  const reconcileDegraded = Boolean(reconciliation && reconciliation.status !== 'clean');
  const syncHasErrors = conflict > 0 || failed > 0 || reconcileDegraded;
  const sync = {
    ok: syncOk,
    status: !syncOk
      ? (healthSettled.status === 'rejected' ? 'offline' : 'error')
      : (syncHasErrors ? 'degraded' : 'ok'),
    committedSeq: daemon?.committedSeq ?? 0,
    pending,
    failed,
    conflict,
    lastSuccessAt: telemetry?.sync.lastSuccessAt,
    lastError: healthErr ?? telemetry?.sync.lastError ?? reconciliation?.lastError,
  };

  const roles: Record<string, MemoryRoleTelemetry> = {};
  if (telemetry?.mcpRead) {
    for (const [k, v] of Object.entries(telemetry.mcpRead)) {
      if (k === 'supervisor' || k.startsWith('work:')) roles[k] = { ...v };
    }
  }
  const hasProbe = probeSettled !== null;
  const probe = probeSettled?.status === 'fulfilled' ? probeSettled.value : null;
  const probeErr = probeSettled?.status === 'rejected'
    ? (probeSettled.reason instanceof Error ? probeSettled.reason.message : String(probeSettled.reason))
    : probe?.error;
  const mcpOk = hasProbe ? Boolean(probe?.ok) : syncOk;
  if (hasProbe) {
    roles.supervisor = {
      ...roles.supervisor,
      ok: mcpOk,
      toolCount: probe?.toolCount ?? roles.supervisor?.toolCount,
      lastSuccessAt: probe?.ok ? probe.checkedAt : roles.supervisor?.lastSuccessAt,
      lastErrorAt: !mcpOk ? (probe?.checkedAt ?? new Date().toISOString()) : roles.supervisor?.lastErrorAt,
      lastError: mcpOk ? undefined : probeErr,
    };
  }
  const mcpRead = {
    ok: mcpOk,
    viaGateway: probe?.viaGateway ?? false,
    degraded: !mcpOk || Object.values(roles).some((r) => !r.ok),
    roles,
  };

  const daemonSidecar = daemon?.sidecar;
  const telSemantic = telemetry?.semantic;
  const configured = daemonSidecar?.configured ?? (daemonSidecar ? true : Boolean(telSemantic && telSemantic.status !== 'unknown'));
  const semanticStatus = daemonSidecar?.status
    ?? (telSemantic && telSemantic.status !== 'unknown' ? telSemantic.status : daemon?.engineStatus ?? (syncOk ? 'ok' : 'offline'));
  const engineStatus = daemon?.engineStatus ?? telSemantic?.engineStatus;
  const semanticError = daemonSidecar?.lastError ?? (telSemantic?.ok === false ? telSemantic.lastError : undefined);
  const semanticOk = syncOk
    && (configured ? !DEGRADED_ENGINE_STATES.has(semanticStatus) && semanticStatus !== 'disabled' : true)
    && (!engineStatus || !DEGRADED_ENGINE_STATES.has(engineStatus))
    && !(telSemantic?.ok === false && DEGRADED_ENGINE_STATES.has(telSemantic.status));

  const semantic = {
    ok: semanticOk,
    configured,
    status: semanticStatus,
    engineStatus,
    indexLagSeq: daemon?.indexLagSeq ?? 0,
    lastSuccessAt: daemonSidecar?.lastSuccessAt ?? telSemantic?.lastSuccessAt,
    lastError: semanticOk ? undefined : (semanticError ?? (semanticStatus !== 'ok' ? `status=${semanticStatus}` : undefined)),
    lastLatencyMs: daemonSidecar?.lastLatencyMs ?? telSemantic?.lastLatencyMs,
  };

  const ok = sync.ok && mcpRead.ok;
  const degraded = !ok || mcpRead.degraded || !semantic.ok || syncHasErrors || (daemon?.indexLagSeq ?? 0) > 0;
  const subsystems: MemoryHealthSubsystems = { sync, mcpRead, semantic };
  return {
    enabled: true, ok, degraded, daemon, outbox, subsystems,
    ...(reconciliation ? { reconciliation } : {}),
  };
}

import type { MemoryLineageFields } from './memory-lineage-types.js';

export interface MemoryRoleTelemetry {
  ok: boolean;
  toolCount?: number;
  lastSuccessAt?: string;
  lastErrorAt?: string;
  lastError?: string;
}

export interface MemorySemanticTelemetry {
  ok: boolean;
  configured?: boolean;
  status: string;
  engineStatus?: string;
  indexLagSeq?: number;
  lastSuccessAt?: string;
  lastErrorAt?: string;
  lastError?: string;
  lastLatencyMs?: number;
}

export interface MemorySyncTelemetry {
  ok: boolean;
  status?: string;
  committedSeq?: number;
  pending?: number;
  failed?: number;
  conflict?: number;
  lastSuccessAt?: string;
  lastErrorAt?: string;
  lastError?: string;
}

export interface MemoryMcpProbeResult {
  ok: boolean;
  viaGateway: boolean;
  tools: string[];
  toolCount: number;
  roleKey: string;
  error?: string;
  checkedAt: string;
}

export interface MemoryClientTelemetrySnapshot {
  sync: {
    ok: boolean;
    lastSuccessAt?: string;
    lastErrorAt?: string;
    lastError?: string;
  };
  mcpRead: Record<string, MemoryRoleTelemetry>;
  semantic: {
    ok: boolean;
    status: string;
    engineStatus?: string;
    lastSuccessAt?: string;
    lastErrorAt?: string;
    lastError?: string;
    lastLatencyMs?: number;
  };
}

export interface MemoryDaemonHealthDto extends MemoryLineageFields {
  ok: boolean;
  committedSeq: number;
  indexedThrough?: number;
  extractedThrough?: number;
  indexLagSeq?: number;
  engineStatus?: string;
  sidecar?: {
    configured?: boolean;
    status?: string;
    lastSuccessAt?: string;
    lastErrorAt?: string;
    lastError?: string;
    lastLatencyMs?: number;
  };
}

export interface MemoryHealthSubsystems {
  sync: MemorySyncTelemetry;
  mcpRead: {
    ok: boolean;
    viaGateway: boolean;
    degraded: boolean;
    roles: Record<string, MemoryRoleTelemetry>;
  };
  semantic: MemorySemanticTelemetry;
}

export type WorkstreamReadinessState = 'ready' | 'pending_sync' | 'failed' | 'skipped_direct';

export interface WorkstreamGatewaySyncResult {
  ok: boolean;
  state?: WorkstreamReadinessState;
  mode?: 'gateway' | 'direct';
  gatewayUrl?: string;
  gatewayRoot?: string;
  memoryBaseUrl?: string;
  synced: boolean;
  verifiedRead: boolean;
  slug: string;
  workId?: string;
  detail: string;
  tools?: string[];
  error?: string;
  checkedAt?: string;
}

export interface WorkstreamReadinessRecord {
  slug: string;
  workId?: string;
  mode?: 'gateway' | 'direct';
  gatewayUrl?: string;
  gatewayRoot?: string;
  memoryBaseUrl?: string;
  state: WorkstreamReadinessState;
  synced: boolean;
  verifiedRead: boolean;
  detail: string;
  error?: string;
  updatedAt: string;
  attempts: number;
}

export interface PermissionAuditRiskItem {
  scope: string;
  rule: string;
  label: string;
  decision: string;
  source: string;
  persistsWithoutAllowAll: boolean;
  reason: string;
}

export interface PermissionAuditReport {
  allowAll: boolean;
  protectedAndMemoryHardLimitsApply: boolean;
  highRiskRulesChecked: string[];
  persistentAllowRules: PermissionAuditRiskItem[];
  activeScopeWarnings: PermissionAuditRiskItem[];
  warnings: string[];
  summary: string;
}

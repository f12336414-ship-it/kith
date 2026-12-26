import { clampSidecarBudgetMs, DEFAULT_RECALL_SIDECAR_BUDGET_MS, runSidecarWithBudget } from './query-helpers.js';
import type { MemoryQueryEngine } from './query.js';
import type { SidecarCallStatus, SidecarEngineAdapter, SidecarTelemetryTracker } from './sidecar.js';
import type { MemoryCoreStore } from './store.js';
import type { AuthContext, ForgetResult, SidecarCandidate } from './types.js';

export interface McpToolDef {
  name: string;
  description: string;
  roles: readonly AuthContext['role'][];
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>, auth: AuthContext) => unknown | Promise<unknown>;
}

export class McpParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpParamError';
  }
}

function reqString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== 'string' || val.length === 0) throw new McpParamError(`Parameter "${key}" must be a non-empty string`);
  return val;
}
function optString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'string') throw new McpParamError(`Parameter "${key}" must be a string`);
  return val;
}
function reqInt(args: Record<string, unknown>, key: string): number {
  const val = args[key];
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) throw new McpParamError(`Parameter "${key}" must be a positive integer`);
  return val;
}
function optNumber(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val)) throw new McpParamError(`Parameter "${key}" must be a finite number`);
  return val;
}
function optBool(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') throw new McpParamError(`Parameter "${key}" must be a boolean`);
  return val;
}
function reqEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T {
  const val = reqString(args, key);
  if (!allowed.includes(val as T)) throw new McpParamError(`Parameter "${key}" must be one of: ${allowed.join(', ')}`);
  return val as T;
}
function optEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const val = optString(args, key);
  if (val === undefined) return undefined;
  if (!allowed.includes(val as T)) throw new McpParamError(`Parameter "${key}" must be one of: ${allowed.join(', ')}`);
  return val as T;
}
function reqStringArray(args: Record<string, unknown>, key: string): string[] {
  const val = args[key];
  if (!Array.isArray(val) || !val.every((v) => typeof v === 'string' && v.length > 0)) {
    throw new McpParamError(`Parameter "${key}" must be an array of non-empty strings`);
  }
  return val as string[];
}

export function buildMcpTools(opts: {
  store: MemoryCoreStore;
  query: MemoryQueryEngine;
  sidecar?: SidecarEngineAdapter;
  sidecarTelemetry?: SidecarTelemetryTracker;
  onForget?: (ownerId: string, result: ForgetResult) => void | Promise<void>;
}): McpToolDef[] {
  const { store, query, sidecar, sidecarTelemetry, onForget } = opts;
  return [
    {
      name: 'memory_recall',
      description: 'Search authorized long-term memories and evidence with bitemporal filtering and lag tail merge.',
      roles: ['supervisor-reader', 'work-scoped-reader', 'mutator', 'admin'],
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' }, work_hint: { type: 'string' }, as_of: { type: 'string' },
          known_at: { type: 'string' }, limit: { type: 'number' }, max_chars: { type: 'number' },
          include_playbook_history: { type: 'boolean' }, sidecar_budget_ms: { type: 'number' },
        },
      },
      run: async (args, auth) => {
        const req = {
          query: reqString(args, 'query'),
          workHint: optString(args, 'work_hint'),
          asOf: optString(args, 'as_of'),
          knownAt: optString(args, 'known_at'),
          limit: optNumber(args, 'limit'),
          maxChars: optNumber(args, 'max_chars'),
          includePlaybookHistory: optBool(args, 'include_playbook_history') === true,
        };
        const budgetMs = clampSidecarBudgetMs(optNumber(args, 'sidecar_budget_ms'), DEFAULT_RECALL_SIDECAR_BUDGET_MS);
        const state = store.getEngineState(auth.ownerId);
        let candidates: SidecarCandidate[] = [];
        let sidecarStatus: SidecarCallStatus = sidecar ? 'ok' : 'disabled';
        let sidecarLatencyMs: number | undefined;
        if (!sidecar) {
          sidecarStatus = 'disabled';
        } else if (state.engineStatus === 'quarantined' || state.engineStatus === 'offline') {
          sidecarStatus = 'quarantined';
          sidecarTelemetry?.recordSkipped('quarantined');
        } else if (auth.restrictedNoPrivate || budgetMs === 0) {
          sidecarStatus = 'disabled';
        } else {
          const r = await runSidecarWithBudget(
            (callOpts) => sidecar.recall(auth.ownerId, req.query, Math.max(10, Math.trunc((req.limit ?? 5) * 3)), callOpts),
            budgetMs,
            sidecarTelemetry
          );
          sidecarStatus = r.status;
          sidecarLatencyMs = r.latencyMs;
          if (r.ok && r.value) candidates = r.value;
        }
        const sidecarFailed = sidecarStatus === 'timeout' || sidecarStatus === 'error';
        return query.recall(req, auth, candidates, { sidecarFailed, sidecarStatus, sidecarLatencyMs });
      },
    },
    {
      name: 'memory_timeline',
      description: 'Browse authorized events by occurred_at timeline order with snapshot-bound cursor pagination.',
      roles: ['supervisor-reader', 'work-scoped-reader', 'mutator', 'admin'],
      inputSchema: {
        type: 'object',
        properties: {
          work_hint: { type: 'string' }, conversation_id: { type: 'string' }, from_iso: { type: 'string' },
          to_iso: { type: 'string' }, order: { type: 'string', enum: ['asc', 'desc'] },
          limit: { type: 'number' }, cursor: { type: 'string' }, include_playbook_history: { type: 'boolean' },
        },
      },
      run: (args, auth) => query.timeline({
        workHint: optString(args, 'work_hint'),
        conversationId: optString(args, 'conversation_id'),
        fromIso: optString(args, 'from_iso'),
        toIso: optString(args, 'to_iso'),
        order: optEnum(args, 'order', ['asc', 'desc'] as const) ?? 'desc',
        limit: optNumber(args, 'limit'),
        cursor: optString(args, 'cursor'),
        includePlaybookHistory: optBool(args, 'include_playbook_history') === true,
      }, auth),
    },
    {
      name: 'memory_source',
      description: 'Read authorized verbatim event, memory, or artifact metadata.',
      roles: ['supervisor-reader', 'work-scoped-reader', 'mutator', 'admin'],
      inputSchema: {
        type: 'object',
        required: ['target_kind', 'target_id'],
        properties: {
          target_kind: { type: 'string', enum: ['event', 'memory', 'artifact'] },
          target_id: { type: 'string' }, offset: { type: 'number' }, max_chars: { type: 'number' },
        },
      },
      run: (args, auth) => query.source({
        targetKind: reqEnum(args, 'target_kind', ['event', 'memory', 'artifact'] as const),
        targetId: reqString(args, 'target_id'),
        offset: optNumber(args, 'offset'),
        maxChars: optNumber(args, 'max_chars'),
      }, auth),
    },
    {
      name: 'memory_reflect',
      description: 'Synthesize cited reflection from authorized canonical evidence (model_inferred, never persisted).',
      roles: ['supervisor-reader', 'mutator', 'admin'],
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' }, work_hint: { type: 'string' }, as_of: { type: 'string' },
          known_at: { type: 'string' }, limit: { type: 'number' }, max_chars: { type: 'number' },
          include_playbook_history: { type: 'boolean' }, sidecar_budget_ms: { type: 'number' },
        },
      },
      run: (args, auth) => query.reflect({
        query: reqString(args, 'query'),
        workHint: optString(args, 'work_hint'),
        asOf: optString(args, 'as_of'),
        knownAt: optString(args, 'known_at'),
        limit: optNumber(args, 'limit'),
        maxChars: optNumber(args, 'max_chars'),
        includePlaybookHistory: optBool(args, 'include_playbook_history') === true,
        sidecarBudgetMs: optNumber(args, 'sidecar_budget_ms'),
      }, auth, sidecar, sidecarTelemetry),
    },
    {
      name: 'memory_correct',
      description: 'Create a new revision superseding an existing memory.',
      roles: ['mutator', 'admin'],
      inputSchema: {
        type: 'object',
        required: ['memory_id', 'expected_revision', 'value', 'source_event_ids'],
        properties: {
          memory_id: { type: 'string' }, expected_revision: { type: 'number' }, value: { type: 'string' },
          basis: { type: 'string', enum: ['user_explicit', 'verified_receipt', 'model_inferred'] },
          effective_from: { type: 'string' }, retroactive: { type: 'boolean' },
          source_event_ids: { type: 'array', items: { type: 'string' } },
        },
      },
      run: (args, auth) => store.correctMemory(auth.ownerId, {
        memoryId: reqString(args, 'memory_id'),
        expectedRevision: reqInt(args, 'expected_revision'),
        value: reqString(args, 'value'),
        basis: optEnum(args, 'basis', ['user_explicit', 'verified_receipt', 'model_inferred'] as const) ?? 'user_explicit',
        effectiveFrom: optString(args, 'effective_from') ?? new Date().toISOString(),
        retroactive: optBool(args, 'retroactive') === true,
        sourceEventIds: reqStringArray(args, 'source_event_ids'),
      }),
    },
    {
      name: 'memory_forget',
      description: 'Delete/tombstone a source event, memory, or artifact with cascade cleanup.',
      roles: ['mutator', 'admin'],
      inputSchema: {
        type: 'object',
        required: ['target_kind', 'target_id', 'operation_id'],
        properties: {
          target_kind: { type: 'string', enum: ['event', 'memory', 'artifact'] },
          target_id: { type: 'string' }, operation_id: { type: 'string' }, reason: { type: 'string' },
        },
      },
      run: async (args, auth) => {
        const result = store.forgetSource(auth.ownerId, {
          targetKind: reqEnum(args, 'target_kind', ['event', 'memory', 'artifact'] as const),
          targetId: reqString(args, 'target_id'),
          operationId: reqString(args, 'operation_id'),
          reason: optString(args, 'reason'),
        });
        if (onForget) await onForget(auth.ownerId, result);
        return result;
      },
    },
  ];
}

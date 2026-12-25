import type { DefineToolFn, InternalToolSpec, ToolExecutionContext } from '../../contracts/runtime-ports.js';

export interface MemoryToolHandlers {
  memoryRecall?: (input: {
    query: string;
    workHint?: string;
    asOf?: string;
    knownAt?: string;
    limit?: number;
    maxChars?: number;
    includePlaybookHistory?: boolean;
  }, context?: ToolExecutionContext) => Promise<unknown>;
  memoryTimeline?: (input: {
    workHint?: string;
    conversationId?: string;
    fromIso?: string;
    toIso?: string;
    order?: 'asc' | 'desc';
    limit?: number;
    cursor?: string;
    includePlaybookHistory?: boolean;
  }, context?: ToolExecutionContext) => Promise<unknown>;
  memorySource?: (input: {
    targetKind: 'event' | 'memory' | 'artifact';
    targetId: string;
    offset?: number;
    maxChars?: number;
  }, context?: ToolExecutionContext) => Promise<unknown>;
  memoryReflect?: (input: {
    query: string;
    workHint?: string;
    asOf?: string;
    knownAt?: string;
    limit?: number;
    maxChars?: number;
  }, context?: ToolExecutionContext) => Promise<unknown>;
  memoryCorrect?: (input: {
    memoryId: string;
    expectedRevision: number;
    value: string;
    basis?: 'user_explicit' | 'verified_receipt' | 'model_inferred';
    effectiveFrom?: string;
    retroactive?: boolean;
    sourceEventIds?: string[];
  }, context?: ToolExecutionContext) => Promise<unknown>;
  memoryForget?: (input: {
    targetKind: 'event' | 'memory' | 'artifact';
    targetId: string;
    operationId: string;
    reason?: string;
  }, context?: ToolExecutionContext) => Promise<unknown>;
}

export function createMemoryToolSpecs(handlers: MemoryToolHandlers, defineTool: DefineToolFn): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [];
  if (handlers.memoryRecall) {
    const fn = handlers.memoryRecall;
    specs.push(
      defineTool(
        'kith_memory_recall',
        'Search authorized long-term memories and evidence with bitemporal filtering and lag-tail merge.',
        {
          query: { type: 'string', min: 1, max: 500, description: 'Topic, entity, or question to recall' },
          workHint: { type: 'string', min: 1, max: 96, optional: true, description: 'Optional workstream/work hint' },
          asOf: { type: 'string', min: 1, max: 64, optional: true, description: 'ISO-8601 validity timestamp' },
          knownAt: { type: 'string', min: 1, max: 64, optional: true, description: 'ISO-8601 knowledge timestamp' },
          limit: { type: 'number', integer: true, min: 1, max: 20, optional: true, description: 'Max memories/events' },
          maxChars: { type: 'number', integer: true, min: 100, max: 8000, optional: true, description: 'Max response chars' },
          includePlaybookHistory: { type: 'boolean', optional: true, description: 'Include retired/superseded playbook history' },
        },
        (p, ctx) => fn(p as Parameters<typeof fn>[0], ctx),
      ),
    );
  }
  if (handlers.memoryTimeline) {
    const fn = handlers.memoryTimeline;
    specs.push(
      defineTool(
        'kith_memory_timeline',
        'Browse authorized long-term memory events chronologically with snapshot-bound cursor pagination.',
        {
          workHint: { type: 'string', min: 1, max: 96, optional: true, description: 'Optional workstream/work hint' },
          conversationId: { type: 'string', min: 1, max: 128, optional: true, description: 'Filter by conversation ID' },
          fromIso: { type: 'string', min: 1, max: 64, optional: true, description: 'Start ISO-8601 timestamp' },
          toIso: { type: 'string', min: 1, max: 64, optional: true, description: 'End ISO-8601 timestamp' },
          order: { type: 'enum', values: ['asc', 'desc'], optional: true, description: 'Sort direction' },
          limit: { type: 'number', integer: true, min: 1, max: 50, optional: true, description: 'Page size' },
          cursor: { type: 'string', min: 1, max: 512, optional: true, description: 'Opaque snapshot-bound pagination cursor' },
          includePlaybookHistory: { type: 'boolean', optional: true, description: 'Include playbook history events' },
        },
        (p, ctx) => fn(p as Parameters<typeof fn>[0], ctx),
      ),
    );
  }
  if (handlers.memorySource) {
    const fn = handlers.memorySource;
    specs.push(
      defineTool(
        'kith_memory_source',
        'Read authorized verbatim source event, memory revision, or artifact metadata.',
        {
          targetKind: { type: 'enum', values: ['event', 'memory', 'artifact'], description: 'Entity kind' },
          targetId: { type: 'string', min: 1, max: 160, description: 'Canonical event/memory/artifact ID' },
          offset: { type: 'number', integer: true, min: 0, optional: true, description: 'Character offset for paging' },
          maxChars: { type: 'number', integer: true, min: 100, max: 16000, optional: true, description: 'Max chars returned' },
        },
        (p, ctx) => fn(p as Parameters<typeof fn>[0], ctx),
      ),
    );
  }
  if (handlers.memoryReflect) {
    const fn = handlers.memoryReflect;
    specs.push(
      defineTool(
        'kith_memory_reflect',
        'Produce a cited, non-persisted synthesis over authorized long-term memories.',
        {
          query: { type: 'string', min: 1, max: 500, description: 'Synthesis question or topic' },
          workHint: { type: 'string', min: 1, max: 96, optional: true, description: 'Optional workstream/work hint' },
          asOf: { type: 'string', min: 1, max: 64, optional: true, description: 'ISO-8601 validity timestamp' },
          knownAt: { type: 'string', min: 1, max: 64, optional: true, description: 'ISO-8601 knowledge timestamp' },
          limit: { type: 'number', integer: true, min: 1, max: 20, optional: true, description: 'Max cited items' },
          maxChars: { type: 'number', integer: true, min: 100, max: 8000, optional: true, description: 'Max synthesis chars' },
        },
        (p, ctx) => fn(p as Parameters<typeof fn>[0], ctx),
      ),
    );
  }
  if (handlers.memoryCorrect) {
    const fn = handlers.memoryCorrect;
    specs.push(
      defineTool(
        'kith_memory_correct',
        'Create a new revision superseding an existing long-term memory (requires human approval).',
        {
          memoryId: { type: 'string', min: 1, max: 160, description: 'Existing memory ID' },
          expectedRevision: { type: 'number', integer: true, min: 1, description: 'Current revision for optimistic locking' },
          value: { type: 'string', min: 1, max: 8000, description: 'Corrected memory value' },
          basis: { type: 'enum', values: ['user_explicit', 'verified_receipt', 'model_inferred'], optional: true, description: 'Evidence basis' },
          effectiveFrom: { type: 'string', min: 1, max: 64, optional: true, description: 'ISO-8601 effective timestamp' },
          retroactive: { type: 'boolean', optional: true, description: 'Apply retroactively across valid timeline' },
          sourceEventIds: { type: 'string_array', min: 1, optional: true, description: 'Supporting source event IDs' },
        },
        (p, ctx) => fn(p as Parameters<typeof fn>[0], ctx),
      ),
    );
  }
  if (handlers.memoryForget) {
    const fn = handlers.memoryForget;
    specs.push(
      defineTool(
        'kith_memory_forget',
        'Permanently delete and tombstone a long-term memory, event, or artifact with cascade cleanup (requires human approval).',
        {
          targetKind: { type: 'enum', values: ['event', 'memory', 'artifact'], description: 'Entity kind to forget' },
          targetId: { type: 'string', min: 1, max: 160, description: 'Target canonical ID' },
          operationId: { type: 'string', min: 1, max: 128, description: 'Idempotency key for forget operation' },
          reason: { type: 'string', min: 1, max: 400, optional: true, description: 'Optional deletion reason' },
        },
        (p, ctx) => fn(p as Parameters<typeof fn>[0], ctx),
      ),
    );
  }
  return specs;
}

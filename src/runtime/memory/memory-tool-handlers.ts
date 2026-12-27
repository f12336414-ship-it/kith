import type { MemoryRecallResultDto } from '../../contracts/memory-service-ports.js';
import type {
  InternalToolHandlers,
  MemoryServiceClientAuth,
  MemoryServiceClientPort,
  ToolExecutionContext,
} from '../../contracts/ports.js';
import type { MemorySearchHit, TaskRecord } from '../../contracts/types.js';

export function mapRecallToSearchHits(res: MemoryRecallResultDto, limit?: number): MemorySearchHit[] {
  const items = limit !== undefined && limit > 0 ? res.items.slice(0, limit) : res.items;
  return items.map((item, idx) => ({
    path: item.targetKind === 'memory' ? `memory:${item.id}` : `event:${item.id}`,
    title: item.kind,
    snippet: item.text,
    rank: idx,
  }));
}

export interface MemoryToolHandlerDeps {
  client: MemoryServiceClientPort;
  resolveScope: (ctx?: ToolExecutionContext) => string;
  inspectTask: (taskId: string) => TaskRecord | null;
  resolveWorkId?: (slug: string) => string | undefined;
  getTaskMemoryDenialReason?: (taskId: string) => string | undefined;
  authorized: <T>(
    ctx: ToolExecutionContext | undefined,
    name: string,
    input: object,
    execute: (signal?: AbortSignal) => Promise<T>,
  ) => Promise<T>;
}

interface ResolvedMemoryCaller {
  auth: MemoryServiceClientAuth;
  isWork: boolean;
  workId?: string;
}

function assertNotRestrictedTask(task: TaskRecord | null): void {
  if (!task) throw new Error('Unknown task');
  const cap = task.capabilityCeiling;
  if (cap?.ephemeralWorker || cap?.previewOnly || cap?.readOnly) {
    throw new Error('Forbidden: restricted task cannot access long-term memory');
  }
}

export function createMemoryToolHandlers(
  deps: MemoryToolHandlerDeps,
): Pick<
  InternalToolHandlers,
  'memoryRecall' | 'memoryTimeline' | 'memorySource' | 'memoryReflect' | 'memoryCorrect' | 'memoryForget'
> {
  function resolveCaller(ctx?: ToolExecutionContext): ResolvedMemoryCaller {
    if (ctx?.taskId) {
      assertNotRestrictedTask(deps.inspectTask(ctx.taskId));
      const deniedReason = deps.getTaskMemoryDenialReason?.(ctx.taskId);
      if (deniedReason) {
        throw new Error(`Forbidden: task delegated memory access denied (${deniedReason})`);
      }
    }
    const origin = deps.resolveScope(ctx);
    if (origin === 'ws:discovery') {
      throw new Error('Forbidden: ws:discovery cannot access private long-term memory');
    }
    if (origin === 'main') {
      return { auth: { role: 'supervisor' }, isWork: false };
    }
    if (origin.startsWith('ws:') && origin.length > 3) {
      const slug = origin.slice(3);
      const workId = deps.resolveWorkId?.(slug);
      return { auth: { role: 'work', workSlug: slug }, isWork: true, workId };
    }
    throw new Error(`Forbidden: unsupported scope for long-term memory (${origin})`);
  }

  return {
    memoryRecall: async (input, ctx) => {
      const caller = resolveCaller(ctx);
      return deps.client.recall(
        {
          query: input.query,
          workHint: caller.isWork ? caller.workId : input.workHint,
          asOf: input.asOf,
          knownAt: input.knownAt,
          limit: input.limit,
          maxChars: input.maxChars,
          includePlaybookHistory: caller.isWork ? false : input.includePlaybookHistory,
        },
        caller.auth,
      );
    },

    memoryTimeline: async (input, ctx) => {
      const caller = resolveCaller(ctx);
      return deps.client.timeline(
        {
          workHint: caller.isWork ? caller.workId : input.workHint,
          conversationId: input.conversationId,
          fromIso: input.fromIso,
          toIso: input.toIso,
          order: input.order,
          limit: input.limit,
          cursor: input.cursor,
          includePlaybookHistory: caller.isWork ? false : input.includePlaybookHistory,
        },
        caller.auth,
      );
    },

    memorySource: async (input, ctx) => {
      const caller = resolveCaller(ctx);
      return deps.client.source(
        {
          targetKind: input.targetKind,
          targetId: input.targetId,
          offset: input.offset,
          maxChars: input.maxChars,
        },
        caller.auth,
      );
    },

    memoryReflect: async (input, ctx) => {
      const caller = resolveCaller(ctx);
      if (caller.isWork) {
        throw new Error('Forbidden: work-scoped tasks cannot invoke kith_memory_reflect');
      }
      return deps.client.reflect(
        {
          query: input.query,
          workHint: input.workHint,
          maxChars: input.maxChars,
        },
        caller.auth,
      );
    },

    memoryCorrect: async (input, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task') {
        throw new Error('Forbidden: kith_memory_correct requires an approved Task Lane execution');
      }
      const caller = resolveCaller(ctx);
      if (caller.isWork) {
        throw new Error('Forbidden: work-scoped tasks cannot mutate global long-term memories');
      }
      return deps.authorized(ctx, 'kith_memory_correct', input, async () =>
        deps.client.correct(
          {
            memoryId: input.memoryId,
            expectedRevision: input.expectedRevision,
            value: input.value,
            basis: input.basis ?? 'model_inferred',
            effectiveFrom: input.effectiveFrom ?? new Date().toISOString(),
            retroactive: input.retroactive,
            sourceEventIds: input.sourceEventIds ?? [],
          },
          { role: 'mutator' },
        ),
      );
    },

    memoryForget: async (input, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task') {
        throw new Error('Forbidden: kith_memory_forget requires an approved Task Lane execution');
      }
      const caller = resolveCaller(ctx);
      if (caller.isWork) {
        throw new Error('Forbidden: work-scoped tasks cannot delete global long-term memories');
      }
      return deps.authorized(ctx, 'kith_memory_forget', input, async () =>
        deps.client.forget(
          {
            targetKind: input.targetKind,
            targetId: input.targetId,
            operationId: input.operationId,
            reason: input.reason,
          },
          { role: 'mutator' },
        ),
      );
    },
  };
}

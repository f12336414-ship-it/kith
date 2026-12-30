import { lessonVisibleToScope } from '../../contracts/lesson-scope.js';
import {
  MemoryHttpError,
  type ChatDelegatedGrantAuth,
  type MemoryDelegationLineage,
  type MemoryRecallResultDto,
  type TaskDelegatedGrantAuth,
} from '../../contracts/memory-service-ports.js';
import type {
  InternalToolHandlers,
  MemoryServiceClientAuth,
  MemoryServiceClientPort,
  MemoryToolPort,
  ToolExecutionContext,
} from '../../contracts/ports.js';
import type { MemorySearchHit, TaskRecord } from '../../contracts/types.js';
import type { MemoryDelegationManager } from './memory-delegation-manager.js';

export type MemoryDelegationToolSource = Pick<
  MemoryDelegationManager,
  'getTaskGrantAuth' | 'getChatGrantAuth' | 'getTaskMemoryDenialReason' | 'getTaskExecutionLineage' | 'markTaskGrantInvalid'
>;

export interface MemoryDelegationToolCallbacks {
  memoryDelegation?: MemoryDelegationToolSource;
  getTaskMemoryDenialReason?: (taskId: string) => string | undefined;
  getTaskGrantAuth?: (taskId: string) => TaskDelegatedGrantAuth | null;
  getChatGrantAuth?: (scopeId: string) => ChatDelegatedGrantAuth | null;
  onTaskGrantInvalid?: (taskId: string, reason: string) => void;
  getTaskExecutionLineage?: (taskId: string) => MemoryDelegationLineage | undefined;
}

export function resolveMemoryDelegationCallbacks(src: MemoryDelegationToolCallbacks) {
  const mgr = src.memoryDelegation;
  return {
    getTaskGrantAuth: src.getTaskGrantAuth ?? (mgr ? (id: string) => mgr.getTaskGrantAuth(id) : undefined),
    getChatGrantAuth: src.getChatGrantAuth ?? (mgr ? (s: string) => mgr.getChatGrantAuth(s) : undefined),
    getTaskMemoryDenialReason: src.getTaskMemoryDenialReason ?? (mgr ? (id: string) => mgr.getTaskMemoryDenialReason(id) : undefined),
    onTaskGrantInvalid: src.onTaskGrantInvalid ?? (mgr ? (id: string, r: string) => mgr.markTaskGrantInvalid(id, r) : undefined),
    getTaskExecutionLineage: src.getTaskExecutionLineage ?? (mgr ? (id: string) => mgr.getTaskExecutionLineage(id) : undefined),
  };
}

export async function executeUnifiedMemorySearch(
  deps: {
    memory: Pick<MemoryToolPort, 'search'>;
    memSvcEnabled: () => boolean;
    memoryRecall?: InternalToolHandlers['memoryRecall'];
    getTaskGrantAuth?: (taskId: string) => TaskDelegatedGrantAuth | null;
    getTaskMemoryDenialReason?: (taskId: string) => string | undefined;
    taskScope?: (taskId: string) => string;
  },
  query: string,
  limit: number,
  ctx?: ToolExecutionContext,
) {
  if (ctx?.taskId && deps.getTaskGrantAuth) {
    const gs = deps.getTaskGrantAuth(ctx.taskId);
    if (gs && !gs.ok) throw new Error(`Forbidden: task delegated memory access denied (${gs.reason})`);
    if (gs === null && deps.memSvcEnabled()) throw new Error('Forbidden: task has no active delegated memory grant');
  } else if (ctx?.taskId) {
    const denied = deps.getTaskMemoryDenialReason?.(ctx.taskId);
    if (denied) throw new Error(`Forbidden: task delegated memory access denied (${denied})`);
  }
  const trimmed = query.trim();
  const scopeId = ctx?.taskId ? deps.taskScope?.(ctx.taskId) : undefined;
  if (ctx?.taskId && !scopeId) throw new Error('Forbidden: task goal scope unavailable');
  const local = deps.memory.search(trimmed, limit, scopeId);
  if (scopeId !== undefined) { local.lessons=local.lessons.filter(l=>lessonVisibleToScope(l.scope,scopeId)); local.memories=[]; }
  if (!trimmed || !deps.memSvcEnabled() || !deps.memoryRecall) return local;
  const recalled = await deps.memoryRecall({ query: trimmed, limit }, ctx) as MemoryRecallResultDto;
  return { memories: mapRecallToSearchHits(recalled, limit), lessons: local.lessons };
}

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
  getTaskGrantAuth?: (taskId: string) => TaskDelegatedGrantAuth | null;
  getChatGrantAuth?: (scopeId: string) => ChatDelegatedGrantAuth | null;
  onTaskGrantInvalid?: (taskId: string, reason: string) => void;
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
      if (deps.getTaskGrantAuth) {
        const grantState = deps.getTaskGrantAuth(ctx.taskId);
        if (grantState === null) {
          throw new Error('Forbidden: task has no active delegated memory grant');
        }
        if (!grantState.ok) {
          throw new Error(`Forbidden: task delegated memory access denied (${grantState.reason})`);
        }
        return { auth: grantState.auth, isWork: grantState.isWork, workId: grantState.workId };
      }
      const deniedReason = deps.getTaskMemoryDenialReason?.(ctx.taskId);
      throw new Error(`Forbidden: task delegated memory access denied (${deniedReason ?? 'grant_service_unavailable'})`);
    }
    const origin = deps.resolveScope(ctx);
    if (origin === 'ws:discovery') {
      throw new Error('Forbidden: ws:discovery cannot access private long-term memory');
    }
    const chatAuth = !ctx?.taskId ? deps.getChatGrantAuth?.(origin) : null;
    if (origin === 'main') {
      return { auth: chatAuth ?? { role: 'supervisor' }, isWork: false };
    }
    if (origin.startsWith('ws:') && origin.length > 3) {
      const slug = origin.slice(3);
      const workId = deps.resolveWorkId?.(slug);
      return { auth: chatAuth ?? { role: 'work', workSlug: slug }, isWork: true, workId };
    }
    throw new Error(`Forbidden: unsupported scope for long-term memory (${origin})`);
  }

  async function runWithGrantCheck<T>(ctx: ToolExecutionContext | undefined, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (ctx?.taskId && err instanceof MemoryHttpError && err.statusCode === 401) {
        deps.onTaskGrantInvalid?.(ctx.taskId, err.code ?? 'grant_unauthorized');
      }
      throw err;
    }
  }

  return {
    memoryRecall: async (input, ctx) => {
      const caller = resolveCaller(ctx);
      return runWithGrantCheck(ctx, () => deps.client.recall(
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
      ));
    },

    memoryTimeline: async (input, ctx) => {
      const caller = resolveCaller(ctx);
      return runWithGrantCheck(ctx, () => deps.client.timeline(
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
      ));
    },

    memorySource: async (input, ctx) => {
      const caller = resolveCaller(ctx);
      return runWithGrantCheck(ctx, () => deps.client.source(
        {
          targetKind: input.targetKind,
          targetId: input.targetId,
          offset: input.offset,
          maxChars: input.maxChars,
        },
        caller.auth,
      ));
    },

    memoryReflect: async (input, ctx) => {
      const caller = resolveCaller(ctx);
      if (caller.isWork) {
        throw new Error('Forbidden: work-scoped tasks cannot invoke kith_memory_reflect');
      }
      return runWithGrantCheck(ctx, () => deps.client.reflect(
        {
          query: input.query,
          workHint: input.workHint,
          maxChars: input.maxChars,
        },
        caller.auth,
      ));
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

import {
  MemoryHttpError,
  type ChatDelegatedGrantAuth,
  type MemoryServiceClientAuth,
  type TaskDelegatedGrantAuth,
} from '../../contracts/memory-service-ports.js';
import type { MemoryServiceSettings } from '../../contracts/settings-types.js';
import {
  formatRecallBlock,
  MEMORY_REFERENCE_HEADER,
  type RecallItemLike,
  type RecallResponseLike,
  type SessionInjectState,
} from './memory-recall-format.js';
import {
  extractTopicWithoutRelativeDate, filterItemsInWindow, isContinuationQuery, isTaskContinuationIntent,
  mergeTaskAndRecallBlocks, openTaskKey, prepareOpenTasksSection, resolveRelativeDateWindow,
  shouldPreferTemporalWindow,
  type OpenTaskSummary, type TimelineEventLike,
} from './recall-continuation.js';
import { shouldAutoRecallForChat } from './recall-entry-gate.js';

export { MEMORY_REFERENCE_HEADER, type RecallItemLike, type RecallResponseLike };

export interface RecallQueryInput {
  query: string; workHint?: string; occurredFrom?: string; occurredTo?: string; preferTaskEvents?: boolean;
  limit?: number; maxChars?: number; includePlaybookHistory?: boolean;
  callerScopeId?: string; sidecarBudgetMs?: number; auth?: MemoryServiceClientAuth;
}

export interface TimelineQueryInput {
  workHint?: string; fromIso?: string; toIso?: string; order?: 'asc' | 'desc';
  limit?: number; callerScopeId?: string; auth?: MemoryServiceClientAuth;
}

export interface MemoryRecallClientLike {
  recall(req: RecallQueryInput, opts?: { signal?: AbortSignal; auth?: MemoryServiceClientAuth }): Promise<RecallResponseLike | null>;
  timeline?(req: TimelineQueryInput, opts?: { signal?: AbortSignal; auth?: MemoryServiceClientAuth }): Promise<{ events: TimelineEventLike[] } | null>;
}

export interface ChatRecallRequest {
  scopeId: string;
  sessionId: string;
  query: string;
  isWarmSession?: boolean;
  isAcpEngine?: boolean;
  excludeTaskIds?: readonly string[];
  workId?: string;
  delegatedAuth?: { role: 'delegated'; token: string; workSlug?: string };
}

export interface WorkerRecallRequest {
  taskId?: string;
  scopeId: string;
  workId?: string;
  query: string;
  ephemeralWorker?: boolean;
  previewOnly?: boolean;
  readOnly?: boolean;
  memoryAccessDenied?: boolean;
  delegatedAuth?: { role: 'delegated'; token: string; workSlug?: string };
}

export interface MemoryRecallBridgeDeps {
  client: MemoryRecallClientLike;
  getSettings: () => MemoryServiceSettings;
  isTaskMemoryDenied?: (taskId: string) => boolean;
  getTaskGrantAuth?: (taskId: string) => TaskDelegatedGrantAuth | null;
  getChatGrantAuth?: (scopeId: string) => ChatDelegatedGrantAuth | null;
  onTaskGrantInvalid?: (taskId: string, reason: string) => void;
  listOpenTasks?: (scopeId: string) => readonly OpenTaskSummary[];
  now?: () => Date;
}

function workHintFrom(scopeId: string, workId?: string): string | undefined {
  if (workId && workId.trim()) return workId.trim();
  if (scopeId.startsWith('ws:') && scopeId.length > 3) return scopeId.slice(3);
  return undefined;
}

function computeSidecarBudgetMs(primaryTimeoutMs: number, timeoutMs: number): number {
  return timeoutMs > primaryTimeoutMs
    ? Math.max(50, Math.min(450, timeoutMs - Math.max(150, primaryTimeoutMs)))
    : 0;
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  onError?: (err: unknown) => void,
): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
  });
  let task: Promise<T | null>;
  try {
    task = Promise.resolve(fn(controller.signal)).catch((err) => {
      onError?.(err);
      return null;
    });
  } catch (err) {
    onError?.(err);
    if (timer) clearTimeout(timer);
    return null;
  }
  try {
    return await Promise.race([task, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class MemoryRecallBridge {
  private readonly client: MemoryRecallClientLike;
  private readonly getSettings: () => MemoryServiceSettings;
  private readonly isTaskMemoryDenied?: (taskId: string) => boolean;
  private readonly getTaskGrantAuth?: (taskId: string) => TaskDelegatedGrantAuth | null;
  private readonly getChatGrantAuth?: (scopeId: string) => ChatDelegatedGrantAuth | null;
  private readonly onTaskGrantInvalid?: (taskId: string, reason: string) => void;
  private readonly listOpenTasks?: (scopeId: string) => readonly OpenTaskSummary[];
  private readonly now: () => Date;
  private readonly sessions = new Map<string, SessionInjectState>();
  private cacheGeneration = 0;
  private skippedGateCount = 0;

  constructor(deps: MemoryRecallBridgeDeps) {
    this.client = deps.client;
    this.getSettings = deps.getSettings;
    this.isTaskMemoryDenied = deps.isTaskMemoryDenied;
    this.getTaskGrantAuth = deps.getTaskGrantAuth;
    this.getChatGrantAuth = deps.getChatGrantAuth;
    this.onTaskGrantInvalid = deps.onTaskGrantInvalid;
    this.listOpenTasks = deps.listOpenTasks;
    this.now = deps.now ?? (() => new Date());
  }

  clearSession(sessionId: string): void { this.sessions.delete(sessionId); }
  clearAll(): void {
    this.cacheGeneration += 1;
    this.sessions.clear();
  }

  getSessionStats(sessionId: string): { injectedCount: number; totalChars: number } {
    const state = this.sessions.get(sessionId);
    return state
      ? { injectedCount: state.injectedKeys.size, totalChars: state.totalChars }
      : { injectedCount: 0, totalChars: 0 };
  }

  getSkippedGateCount(): number { return this.skippedGateCount; }

  async recallForChatTurn(req: ChatRecallRequest): Promise<string | null> {
    const settings = this.getSettings();
    if (!settings.enabled || !settings.autoRecall) return null;
    if (req.scopeId === 'ws:discovery') return null;
    const query = req.query.trim();
    if (!query) return null;
    const gate = shouldAutoRecallForChat(query, { isWarmSession: req.isWarmSession });
    const isCont = isContinuationQuery(query);
    const excludeSet = req.excludeTaskIds?.length ? new Set(req.excludeTaskIds) : null;
    const trackAcp = Boolean(req.isAcpEngine);
    const prevState = trackAcp ? this.sessions.get(req.sessionId) : undefined;
    const openTasks = isCont ? (this.listOpenTasks?.(req.scopeId) ?? []).filter((t) => !excludeSet?.has(t.id)) : [];
    const hasUninjectedTask = openTasks.some((t) => !prevState?.injectedKeys.has(openTaskKey(t)));
    if (!gate.allow && !(gate.reason === 'warm_control' && isCont && hasUninjectedTask)) {
      this.skippedGateCount += 1;
      return null;
    }

    const auth: MemoryServiceClientAuth | undefined = req.delegatedAuth ?? this.getChatGrantAuth?.(req.scopeId) ?? undefined;
    const startGen = this.cacheGeneration;
    const timeoutMs = Math.max(settings.primaryTimeoutMs, settings.semanticTimeoutMs);
    const sidecarBudgetMs = computeSidecarBudgetMs(settings.primaryTimeoutMs, timeoutMs);
    const workHint = workHintFrom(req.scopeId, req.workId);
    const now = this.now();
    const relWin = resolveRelativeDateWindow(query, now);
    const preferTemporal = shouldPreferTemporalWindow(query, now);
    const preferTaskEvents = isTaskContinuationIntent(query);
    const isItem = (x: unknown): x is RecallItemLike => Boolean(x && typeof x === 'object' && typeof (x as RecallItemLike).text === 'string');
    const isValidRecall = (r: RecallResponseLike | null): r is RecallResponseLike =>
      Boolean(r && Array.isArray(r.items) && r.items.every(isItem)
        && (r.recentUnextractedEvents === undefined || (Array.isArray(r.recentUnextractedEvents) && r.recentUnextractedEvents.every(isItem)))
        && (r.activeConstraints === undefined || (Array.isArray(r.activeConstraints) && r.activeConstraints.every(isItem)))
        && (r.suppressedStaleMemoryIds === undefined || Array.isArray(r.suppressedStaleMemoryIds)));
    const callRecall = async (q: string, win: typeof relWin, preferTasks = preferTaskEvents) => {
      const res = await runWithTimeout((signal) => this.client.recall({
        query: q, workHint, ...(win ? { occurredFrom: win.fromIso, occurredTo: win.toIso } : {}),
        ...(preferTasks ? { preferTaskEvents: true } : {}),
        limit: settings.maxItemsPerTurn, maxChars: settings.maxCharsPerTurn,
        callerScopeId: req.scopeId, sidecarBudgetMs, ...(auth ? { auth } : {}),
      }, { signal, ...(auth ? { auth } : {}) }), timeoutMs);
      return isValidRecall(res) ? res : null;
    };

    let response: RecallResponseLike | null = null;
    if (preferTemporal && relWin) {
      response = await callRecall('', relWin, preferTaskEvents);
      if (response) response = { ...response, items: filterItemsInWindow(response.items, relWin) };
    } else {
      const recallQuery = relWin ? (extractTopicWithoutRelativeDate(query) || query) : query;
      response = await callRecall(recallQuery, relWin, preferTaskEvents);
      if (response && relWin) response = { ...response, items: filterItemsInWindow(response.items, relWin) };
      else if (response && response.items.length === 0 && isCont && !req.isWarmSession) {
        const last7 = { label: 'last_7_days', fromIso: new Date(now.getTime() - 7 * 86_400_000).toISOString(), toIso: now.toISOString() };
        const winRes = await callRecall('', last7, true);
        if (winRes) {
          response = {
            ...winRes,
            activeConstraints: winRes.activeConstraints?.length ? winRes.activeConstraints : response.activeConstraints,
          };
        }
      }
    }
    if (this.cacheGeneration !== startGen) return null;

    const state = trackAcp ? this.ensureSession(req.sessionId) : undefined;
    const remainingBudget = state ? Math.max(0, settings.acpCumulativeMaxChars - state.totalChars) : settings.maxCharsPerTurn;
    const constraintPreview = response?.activeConstraints?.length
      ? formatRecallBlock({ items: [], activeConstraints: response.activeConstraints, recentUnextractedEvents: [], suppressedStaleMemoryIds: [] }, { turnMaxChars: settings.maxCharsPerTurn, nonConstraintMaxChars: 0, maxItems: settings.maxItemsPerTurn, state })
      : null;
    const constraintReservedChars = constraintPreview ? Math.max(0, constraintPreview.text.length - MEMORY_REFERENCE_HEADER.length) : 0;
    const taskPrep = prepareOpenTasksSection(openTasks, { maxItems: settings.maxItemsPerTurn, maxChars: Math.max(0, Math.min(settings.maxCharsPerTurn - constraintReservedChars, remainingBudget)), state });
    const taskOverhead = taskPrep.section ? taskPrep.section.length + 1 : 0;
    const turnRecallBudget = Math.max(0, settings.maxCharsPerTurn - taskOverhead);
    const nonConstraintRecallBudget = Math.max(0, Math.min(settings.maxCharsPerTurn, remainingBudget) - taskOverhead);
    const formatted = response && (nonConstraintRecallBudget > 0 || (response.activeConstraints?.length && turnRecallBudget > 0))
      ? formatRecallBlock(response, { turnMaxChars: turnRecallBudget, nonConstraintMaxChars: nonConstraintRecallBudget, maxItems: settings.maxItemsPerTurn, state })
      : null;
    const merged = mergeTaskAndRecallBlocks(taskPrep.section, formatted?.text ?? null, settings.maxCharsPerTurn);
    if (!merged.text) return null;
    if (state) {
      if (merged.includedTask) for (const key of taskPrep.addedKeys) state.injectedKeys.add(key);
      if (merged.includedRecall) for (const key of formatted?.addedKeys ?? []) state.injectedKeys.add(key);
      state.totalChars += merged.text.length;
    }
    return merged.text;
  }

  async recallForWorkerTask(req: WorkerRecallRequest): Promise<string | null> {
    if (req.memoryAccessDenied || (req.taskId && this.isTaskMemoryDenied?.(req.taskId)) || req.ephemeralWorker || req.previewOnly || req.readOnly || req.scopeId === 'ws:discovery') return null;
    const settings = this.getSettings();
    if (!settings.enabled || !settings.autoRecall) return null;
    const query = req.query.trim();
    if (!query) return null;

    let auth: MemoryServiceClientAuth | undefined = req.delegatedAuth;
    if (req.taskId && this.getTaskGrantAuth) {
      const grantState = this.getTaskGrantAuth(req.taskId);
      if (!grantState || !grantState.ok) return null;
      auth = grantState.auth;
    }

    const timeoutMs = Math.max(settings.primaryTimeoutMs, settings.semanticTimeoutMs);
    const sidecarBudgetMs = computeSidecarBudgetMs(settings.primaryTimeoutMs, timeoutMs);
    const response = await runWithTimeout(
      (signal) => this.client.recall(
        {
          query,
          workHint: workHintFrom(req.scopeId, req.workId),
          limit: settings.maxItemsPerTurn,
          maxChars: settings.maxCharsPerTurn,
          includePlaybookHistory: false,
          callerScopeId: req.scopeId,
          sidecarBudgetMs,
          ...(auth ? { auth } : {}),
        },
        { signal, ...(auth ? { auth } : {}) },
      ),
      timeoutMs,
      (err) => {
        if (req.taskId && err instanceof MemoryHttpError && err.statusCode === 401) {
          this.onTaskGrantInvalid?.(req.taskId, err.code ?? 'grant_unauthorized');
        }
      },
    );
    if (!response || !Array.isArray(response.items)) return null;
    const formatted = formatRecallBlock(response, {
      turnMaxChars: settings.maxCharsPerTurn,
      maxItems: settings.maxItemsPerTurn,
      constraintFilterQuery: query,
    });
    return formatted ? formatted.text : null;
  }

  private ensureSession(sessionId: string): SessionInjectState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { injectedKeys: new Set(), totalChars: 0 };
      this.sessions.set(sessionId, state);
    }
    return state;
  }
}

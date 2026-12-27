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
import { shouldAutoRecallForChat } from './recall-entry-gate.js';

export { MEMORY_REFERENCE_HEADER, type RecallItemLike, type RecallResponseLike };

export interface RecallQueryInput {
  query: string;
  workHint?: string;
  limit?: number;
  maxChars?: number;
  includePlaybookHistory?: boolean;
  callerScopeId?: string;
  sidecarBudgetMs?: number;
  auth?: MemoryServiceClientAuth;
}

export interface MemoryRecallClientLike {
  recall(
    req: RecallQueryInput,
    opts?: { signal?: AbortSignal; auth?: MemoryServiceClientAuth },
  ): Promise<RecallResponseLike | null>;
}

export interface ChatRecallRequest {
  scopeId: string;
  sessionId: string;
  query: string;
  isWarmSession?: boolean;
  isAcpEngine?: boolean;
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
    if (!shouldAutoRecallForChat(query).allow) {
      this.skippedGateCount += 1;
      return null;
    }

    const auth: MemoryServiceClientAuth | undefined = req.delegatedAuth ?? this.getChatGrantAuth?.(req.scopeId) ?? undefined;
    const startGen = this.cacheGeneration;
    const timeoutMs = Math.max(settings.primaryTimeoutMs, settings.semanticTimeoutMs);
    const sidecarBudgetMs = computeSidecarBudgetMs(settings.primaryTimeoutMs, timeoutMs);
    const response = await runWithTimeout(
      (signal) => this.client.recall(
        {
          query,
          workHint: workHintFrom(req.scopeId, req.workId),
          limit: settings.maxItemsPerTurn,
          maxChars: settings.maxCharsPerTurn,
          callerScopeId: req.scopeId,
          sidecarBudgetMs,
          ...(auth ? { auth } : {}),
        },
        { signal, ...(auth ? { auth } : {}) },
      ),
      timeoutMs,
    );
    if (!response || this.cacheGeneration !== startGen) return null;

    const trackAcp = Boolean(req.isAcpEngine && req.isWarmSession);
    const state = trackAcp ? this.ensureSession(req.sessionId) : undefined;
    const remainingBudget = state
      ? Math.max(0, settings.acpCumulativeMaxChars - state.totalChars)
      : settings.maxCharsPerTurn;

    if (state && remainingBudget <= 0 && !response.activeConstraints?.length) return null;

    const formatted = formatRecallBlock(response, {
      turnMaxChars: settings.maxCharsPerTurn,
      nonConstraintMaxChars: Math.min(settings.maxCharsPerTurn, remainingBudget),
      maxItems: settings.maxItemsPerTurn,
      state,
    });
    if (!formatted) return null;

    if (state) {
      for (const key of formatted.addedKeys) state.injectedKeys.add(key);
      state.totalChars += formatted.text.length;
    }
    return formatted.text;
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
    if (!response) return null;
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

import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../../contracts/events.js';
import type { ArtifactStorePort } from '../../contracts/ports.js';
import type { TaskTraceView } from '../../contracts/runtime-types.js';
import type { WorkstreamActivityItem, WorkstreamActivityKind } from '../../contracts/workstream-types.js';
import type { TaskRecord, TaskStatus } from '../../contracts/types.js';

export interface WorkstreamActivityDeps {
  eventBus: EventBusPort;
  findWorkstreamByTaskId: (taskId: string) => string | null;
  artifacts?: ArtifactStorePort;
  maxPerSlug?: number;
}

export interface MonitorTickInfo {
  script: string;
  ok: boolean;
  triggered: boolean;
  summary: string;
  durationMs: number;
  at: string;
}

function mapTaskStatus(status: TaskStatus): WorkstreamActivityItem['status'] {
  if (status === 'done') return 'ok';
  if (status === 'failed') return 'error';
  if (status === 'waiting_approval' || status === 'needs_human_check') return 'warn';
  return 'running';
}

export class WorkstreamActivityTracker {
  private readonly itemsBySlug = new Map<string, WorkstreamActivityItem[]>();
  private readonly lastMonitorBySlug = new Map<string, WorkstreamActivityItem>();
  private readonly maxPerSlug: number;
  private unsubs: Array<() => void> = [];

  constructor(private readonly deps: WorkstreamActivityDeps) {
    this.maxPerSlug = Math.max(10, deps.maxPerSlug ?? 60);
  }

  start(): void {
    if (this.unsubs.length > 0) return;
    this.unsubs = [
      this.deps.eventBus.on('task.progress', (ev) => {
        const slug = this.deps.findWorkstreamByTaskId(ev.taskId);
        if (!slug) return;
        this.pushItem(slug, {
          kind: ev.stage === 'thought' ? 'task_status' : 'tool',
          status: ev.platformStep?.status === 'failed' || ev.platformStep?.status === 'blocked' ? 'error'
            : ev.platformStep?.status === 'done' ? 'ok' : 'running',
          taskId: ev.taskId,
          platform: ev.platformStep?.platform,
          summary: ev.stage === 'thought' ? '正在处理当前任务' : ev.stage === 'tool' ? '正在调用工具' : '已记录任务执行状态',
          detail: ev.stage,
        });
      }),
      this.deps.eventBus.on('task.updated', (ev) => {
        const slug = this.deps.findWorkstreamByTaskId(ev.taskId);
        if (!slug) return;
        this.pushItem(slug, {
          kind: 'task_status',
          status: mapTaskStatus(ev.status),
          taskId: ev.taskId,
          summary: (ev.summary || ev.status).slice(0, 160),
        });
      }),
      this.deps.eventBus.on('task.completed', ({ receipt }) => {
        const slug = this.deps.findWorkstreamByTaskId(receipt.taskId);
        if (!slug) return;
        this.pushItem(slug, {
          kind: 'receipt',
          status: receipt.status === 'done' && !receipt.platformIssues?.length ? 'ok' : 'error',
          taskId: receipt.taskId,
          summary: receipt.summary.replace(/\s+/g, ' ').slice(0, 180),
          detail: receipt.artifactPath,
        });
      }),
      this.deps.eventBus.on('chat.done', (ev) => {
        if (!ev.scopeId?.startsWith('ws:')) return;
        const slug = ev.scopeId.slice(3).trim();
        if (!slug) return;
        const snippet = ev.content.replace(/\s+/g, ' ').slice(0, 90);
        this.pushItem(slug, {
          kind: 'chat',
          status: 'ok',
          summary: `回复了作业对话：${snippet}`,
        });
      }),
    ];
  }

  dispose(): void {
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
  }

  recordMonitorTick(slug: string, info: MonitorTickInfo): WorkstreamActivityItem {
    const item = this.pushItem(slug, {
      kind: 'monitor',
      status: info.ok ? (info.triggered ? 'running' : 'ok') : 'error',
      summary: info.summary.slice(0, 160),
      detail: `${info.script} (${info.durationMs}ms)`,
      at: info.at,
    });
    this.lastMonitorBySlug.set(slug, item);
    return item;
  }

  recordTrigger(slug: string, source: string, summary: string, taskId?: string): WorkstreamActivityItem {
    const isRetry = source === 'retry';
    const isHalfOpen = source === 'half_open';
    return this.pushItem(slug, {
      kind: isRetry || isHalfOpen ? 'recovery' : 'trigger',
      status: isRetry || isHalfOpen ? 'warn' : 'running',
      taskId,
      summary: (isHalfOpen ? `半开探活自动恢复：${summary}` : isRetry ? `自动退避重试：${summary}` : `[${source}] ${summary}`).slice(0, 160),
    });
  }

  recordRecovery(slug: string, summary: string, status: 'ok' | 'warn' | 'error' = 'warn', taskId?: string): WorkstreamActivityItem {
    return this.pushItem(slug, { kind: 'recovery', status, taskId, summary: summary.slice(0, 160) });
  }

  listForSlug(slug: string, limit = 40): WorkstreamActivityItem[] {
    return (this.itemsBySlug.get(slug) ?? []).slice(0, limit);
  }

  getLatest(slug: string): WorkstreamActivityItem | undefined {
    return this.itemsBySlug.get(slug)?.[0];
  }

  getLastMonitor(slug: string): WorkstreamActivityItem | null {
    return this.lastMonitorBySlug.get(slug) ?? null;
  }

  clearLastMonitor(slug: string): void {
    this.lastMonitorBySlug.delete(slug);
  }

  readTaskTrace(task: TaskRecord, includeStoredTrace = true): TaskTraceView {
    let checkpoint: TaskTraceView['checkpoint'];
    if (task.checkpointJson) {
      try {
        const parsed = JSON.parse(task.checkpointJson) as Record<string, unknown>;
        checkpoint = {
          stage: typeof parsed.stage === 'string' ? parsed.stage : undefined,
          detail: typeof parsed.detail === 'string' ? parsed.detail : undefined,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
        };
      } catch {
        // Ignore malformed checkpoint JSON.
      }
    }

    if (!includeStoredTrace) return { taskId: task.id, checkpoint, traceEvents: [] };
    const safeId = task.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const months = [...new Set([task.updatedAt.slice(0, 7), task.createdAt.slice(0, 7), new Date().toISOString().slice(0, 7)].filter(Boolean))];
    for (const ym of months) {
      const raw = this.deps.artifacts?.readArtifact(`artifacts/${ym}/${safeId}/trace.json`, { includeDiagnostics: true });
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { taskId?:unknown; durationMs?: unknown; traceEvents?: unknown };
        if(parsed.taskId!==task.id)continue;
        return {
          taskId: task.id,
          durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : undefined,
          checkpoint,
          traceEvents: Array.isArray(parsed.traceEvents) ? parsed.traceEvents.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && !Array.isArray(e))) : [],
        };
      } catch {
        break;
      }
    }
    return { taskId: task.id, checkpoint, traceEvents: [] };
  }

  private pushItem(
    slug: string,
    input: {
      kind: WorkstreamActivityKind; summary: string; detail?: string; taskId?: string;
      platform?: string; status?: WorkstreamActivityItem['status']; at?: string;
    }
  ): WorkstreamActivityItem {
    const item: WorkstreamActivityItem = {
      id: randomUUID(),
      slug,
      kind: input.kind,
      summary: input.summary,
      detail: input.detail,
      taskId: input.taskId,
      platform: input.platform,
      status: input.status,
      at: input.at ?? new Date().toISOString(),
    };
    const list = this.itemsBySlug.get(slug) ?? [];
    list.unshift(item);
    if (list.length > this.maxPerSlug) list.length = this.maxPerSlug;
    this.itemsBySlug.set(slug, list);
    this.deps.eventBus.emit('workstream.activity', { slug, item });
    return item;
  }
}

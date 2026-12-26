import type { LoginRequestRecord, ProactiveUrgency } from './runtime-types.js';
import type { WorkstreamActivityItem } from './workstream-types.js';
import type { TaskReceipt, TaskStatus, PlatformStep } from './types.js';

export interface KithEventMap {
  'chat.delta': {
    sessionId: string;
    scopeId?: string;
    messageId: string;
    delta: string;
  };
  'chat.thought': {
    sessionId: string;
    scopeId?: string;
    messageId: string;
    delta: string;
  };
  'chat.tool': {
    sessionId: string;
    scopeId?: string;
    messageId: string;
    toolCallId: string;
    title: string;
    status: string;
  };
  'chat.route': {
    sessionId: string;
    scopeId?: string;
    messageId: string;
    traceId: string;
    stage: string;
    label: string;
    status: 'running' | 'done' | 'error';
    durationMs?: number;
    detail?: string;
  };
  'chat.done': {
    taskId?: string;
    sessionId: string;
    scopeId?: string;
    messageId: string;
    content: string;
    stopReason: string;
    traceId?: string;
    traceUrl?: string;
    durationMs?: number;
    ttftMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number;
    model?: string;
  };
  'chat.error': {
    sessionId?: string;
    scopeId?: string;
    error: string;
  };
  'chat.rotated': {
    oldSessionId: string;
    newSessionId: string;
    scopeId?: string;
    reason: string;
  };
  'task.created': {
    scopeId?: string;
    taskId: string;
    kind: string;
    title: string;
    queueProfile: string;
    deduplicated: boolean;
  };
  'task.progress': {
    platformStep?: PlatformStep;
    scopeId?: string;
    taskId: string;
    stage: string;
    detail: string;
  };
  'task.approval_needed': {
    approvalId: string;
    taskId: string;
    toolName: string;
    title: string;
  };
  'task.approval_resolved': {
    approvalId: string;
    taskId: string;
    decision: 'approved' | 'denied';
  };
  'task.updated': {
    scopeId?: string;
    taskId: string;
    status: TaskStatus;
    summary?: string;
  };
  'task.completed': {
    receipt: TaskReceipt;
    rawOutput?: string;
  };
  'task.cancelled': {
    taskId: string;
  };
  'memory.updated':
    | { target: 'core' | 'inbox' | 'forget' | 'restore'; detail: string }
    | { target: 'project'; slug: string; detail: string }
    | { target: 'lesson'; scope: string; detail: string };
  'proactive.notify': {
    id: string;
    topicKey: string;
    title: string;
    body: string;
    urgency: ProactiveUrgency;
  };
  'proactive.drafted': {
    topicKey: string;
    title: string;
    reason: string;
  };
  'evolution.updated': {
    runId: string;
    tier: 'L1' | 'L2' | 'L3';
    status: string;
    summary: string;
  };
  'system.emergency_stop': {
    reason: string;
    stopGeneration?: number;
  };
  'login.requested': LoginRequestRecord;
  'login.resolved': {
    scopeId?: string;
    id: string;
    site: string;
    url: string;
    status: 'completed' | 'cancelled' | 'timed_out';
    method?: 'browser' | 'credentials';
    savedSecretKeys?: string[];
    browserConnected?: boolean;
    awaited?: boolean;
  };
  'workstream.activity': {
    slug: string;
    item: WorkstreamActivityItem;
  };
  'workstream.lifecycle': {
    action: 'created' | 'updated';
    slug: string;
    workId?: string;
    title?: string;
    status: string;
  };
  'mission.updated': {
    missionId: string;
    status: string;
    summary?: string;
  };
}

export type KithEventName = keyof KithEventMap;

export type EventListener<K extends KithEventName> = (payload: KithEventMap[K]) => void;

export interface EventBusPort {
  emit<K extends KithEventName>(event: K, payload: KithEventMap[K]): void;
  on<K extends KithEventName>(event: K, listener: EventListener<K>): () => void;
}

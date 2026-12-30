import {visibleApproval, type PendingApproval} from './web-mail-approval-view.js';
import { ApprovalConfigError, type Grant } from '../../contracts/permissions.js';
import type { ModelChoice } from '../../contracts/model-types.js';
import { z } from 'zod';
import { DEFAULT_CHAT_SCOPE, normalizeScopeId, type ChatScopeSummary, type CompactScopeResult, type ScopeContextState } from '../../contracts/context-types.js';
import { CHAT_ATTACHMENT_LIMITS, chatAttachmentByteLength, chatAttachmentMimeType } from '../../contracts/chat-attachment-policy.js';
import type {
  ApprovalRecord,
  LoginCompleteInput,
  LoginRequestInput,
  LoginRequestRecord,
  LoginResolveResult,
  TaskTraceView,
} from '../../contracts/runtime-types.js';
import type { SchedulerControlState, TaskCancellation } from '../../contracts/ports.js';
import type { ChatAttachmentInput, ChatMessage, DispatchTaskInput, DispatchTaskResult, TaskRecord } from '../../contracts/types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

export interface ChatRouteService {
  getHistory(limit?: number, scopeId?: string): ChatMessage[];
  sendMessage(text: string, options?: { scopeId?: string; attachments?: ChatAttachmentInput[]; requestId?: string; ownerInput?: boolean }): Promise<{ messageId: string; scopeId?: string }>;
  stopActive(scopeId?: string): Promise<{ stopped: boolean }>;
  listScopes?(): ChatScopeSummary[];
  getScopeContext?(scopeId?: string): ScopeContextState | null;
  startNewTopic?(scopeId?: string): Promise<{ scopeId: string; windowStartAt: string }>;
  compactScope?(scopeId?: string, forceAllBeforeLast?: boolean): Promise<CompactScopeResult>;
  clearScopeSummary?(scopeId?: string): { scopeId: string; cleared: boolean };
}

export interface TaskRouteService {
  listTasks(limit?: number): TaskRecord[];
  listProgressTasks?: () => TaskRecord[];
  dispatchTask(input: DispatchTaskInput, once?: ModelChoice, trusted?: { origin: 'user_web' }): DispatchTaskResult | Promise<DispatchTaskResult>;
  cancelTask(taskId: string): Promise<TaskCancellation>;
  getTaskTrace?: (taskId: string) => TaskTraceView | null;
}

export interface ApprovalRouteService {
  listPending(): PendingApproval[];
  resolve(id: string, decision: 'approved' | 'denied', reason?: string, grant?: Grant): Promise<ApprovalRecord | null>;
}

export interface LoginRouteService {
  listPending(): LoginRequestRecord[];
  request(input: LoginRequestInput): Promise<LoginResolveResult>;
  relaunchBrowser(id: string): Promise<LoginRequestRecord | null>;
  complete(id: string, input: LoginCompleteInput): Promise<LoginResolveResult | null>;
  cancel(id: string): LoginRequestRecord | null;
}

export interface SchedulerStatusView extends SchedulerControlState {
  finishingCount: number;
  needsCheckCount: number;
  queuedCount: number;
}

export interface ChatTaskRoutesDeps {
  chat: ChatRouteService;
  tasks: TaskRouteService;
  approvals: ApprovalRouteService;
  emergencyStopAll(): Promise<{ stoppedChat: boolean; cancelledTasks: number; stopGeneration?: number; finishingCount?: number; needsCheckCount?: number; state?: 'stopped' }>;
  resumeScheduler?(): SchedulerStatusView;
  getSchedulerStatus?(): SchedulerStatusView;
  loginPrompts?: LoginRouteService;
}

const taskOptions = {
  project: z.string().trim().min(1).regex(/^[^\\/]+$/).refine((s) => !/^\.md$/i.test(s)).optional(),
  cwd: z.string().optional(), allowNetwork: z.boolean().optional(),
  sandboxCommand: z.string().min(1).optional(), skillIds: z.array(z.string()).optional(),
};
const taskRequest = z.object({
  modelChoice: z.strictObject({ connectionId: z.string().min(1), model: z.string().max(160) }).optional(),
  ...taskOptions,
  kind: z.string().trim().min(1), title: z.string().trim().min(1), scopeId: z.string().optional(),
  payload: z.looseObject(taskOptions).default({}), queueProfile: z.enum(['fast', 'workspace', 'heavy']).optional(),
  resourceKeys: z.array(z.string().trim().min(1)).optional(), sideEffect: z.boolean().optional(),
  idempotencyKey: z.string().trim().min(1).optional(), forceRerun: z.boolean().optional(),
});

function readScopeId(value: unknown, chat: ChatRouteService): string {
  if (value === undefined || value === null || value === '') return DEFAULT_CHAT_SCOPE;
  if (typeof value !== 'string') throw new HttpError(400, '对话范围无效。');
  const normalized = normalizeScopeId(value);
  if (normalized === DEFAULT_CHAT_SCOPE && value.trim().toLowerCase() !== DEFAULT_CHAT_SCOPE) throw new HttpError(400, '对话范围无效。');
  if (normalized !== DEFAULT_CHAT_SCOPE && chat.listScopes && !chat.listScopes().some((s) => s.scopeId === normalized)) {
    throw new HttpError(404, '找不到指定的工作会话。');
  }
  return normalized;
}

function readRequestId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'requestId 格式无效。');
  const clean = value.trim();
  if (!clean || clean.length > 80 || !/^[a-zA-Z0-9._:-]+$/.test(clean)) throw new HttpError(400, 'requestId 格式无效。');
  return clean;
}

function readAttachments(value: unknown): ChatAttachmentInput[] | undefined {
  if (value === undefined) return undefined;
  const { maxCount, maxFileBytes, maxTotalBytes } = CHAT_ATTACHMENT_LIMITS;
  if (!Array.isArray(value) || value.length > maxCount) throw new HttpError(400, `每条消息最多支持 ${maxCount} 个附件。`);
  let total = 0;
  const attachments = value.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new HttpError(400, '附件格式无效。');
    const { name, mimeType: rawMimeType, dataBase64 } = item as Record<string, unknown>;
    const mimeType = typeof rawMimeType === 'string' ? chatAttachmentMimeType(rawMimeType) : undefined;
    if (!mimeType || typeof name !== 'string' || !name.trim() || typeof dataBase64 !== 'string') {
      throw new HttpError(400, '附件类型或格式无效。');
    }
    const size = chatAttachmentByteLength(dataBase64);
    if (!size) throw new HttpError(400, '附件内容为空或格式无效。');
    if (size > maxFileBytes) throw new HttpError(413, '单个附件不能超过 6 MiB。');
    total += size;
    return { name, mimeType, dataBase64 };
  });
  if (total > maxTotalBytes) throw new HttpError(413, '附件总大小不能超过 11 MiB。');
  return attachments;
}

export function createChatTaskRoutes(deps: ChatTaskRoutesDeps): WebRouteModule {
  return {
    name: 'chat-tasks',
    async handle({ method, url, readJson, sendJson, ownerSessionKey, res }) {
      const p = url.pathname;
      if (method === 'POST' && p.startsWith('/api/chat/') && !ownerSessionKey) throw new HttpError(403, '修改本人连续对话需要已配对的用户会话。');
      if (method === 'GET' && p === '/api/chat/history') {
        const scopeId = readScopeId(url.searchParams.get('scopeId'), deps.chat);
        const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
        const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(200, requestedLimit)) : 50;
        sendJson(200, {
          scopeId,
          messages: deps.chat.getHistory(limit, scopeId),
          context: deps.chat.getScopeContext?.(scopeId) ?? null,
        });
        return true;
      }
      if (method === 'GET' && p === '/api/chat/attachment-limits') {
        sendJson(200, CHAT_ATTACHMENT_LIMITS);
        return true;
      }
      if (method === 'GET' && p === '/api/chat/scopes') {
        sendJson(200, { scopes: deps.chat.listScopes?.() ?? [] });
        return true;
      }
      if (method === 'POST' && p === '/api/chat/new') {
        const body = await readJson();
        const scopeId = readScopeId(body.scopeId, deps.chat);
        const res = deps.chat.startNewTopic ? await deps.chat.startNewTopic(scopeId) : { scopeId, windowStartAt: new Date().toISOString() };
        sendJson(200, { ok: true, ...res });
        return true;
      }
      if (method === 'POST' && p === '/api/chat/compact') {
        const body = await readJson();
        const scopeId = readScopeId(body.scopeId, deps.chat);
        const res = deps.chat.compactScope ? await deps.chat.compactScope(scopeId, true) : null;
        sendJson(200, res ?? { ok: false, compactedMessages: 0, keptMessages: 0, summaryText: '' });
        return true;
      }
      if (method === 'POST' && p === '/api/chat/summary/clear') {
        const body = await readJson();
        const scopeId = readScopeId(body.scopeId, deps.chat);
        const res = deps.chat.clearScopeSummary ? deps.chat.clearScopeSummary(scopeId) : { scopeId, cleared: false };
        sendJson(200, res);
        return true;
      }
      if (method === 'POST' && p === '/api/chat/send') {
        const body = await readJson(CHAT_ATTACHMENT_LIMITS.maxBodyBytes);
        const scopeId = readScopeId(body.scopeId, deps.chat);
        const text = typeof body.text === 'string' ? body.text : '';
        const attachments = readAttachments(body.attachments);
        const requestId = readRequestId(body.requestId);
        if (!text.trim() && !attachments?.length) throw new HttpError(400, '请输入消息或添加附件。');
        const res = await deps.chat.sendMessage(text, { scopeId, attachments, requestId, ownerInput: true });
        sendJson(200, { messageId: res.messageId, scopeId: res.scopeId ?? scopeId });
        return true;
      }
      if (method === 'POST' && p === '/api/chat/stop') {
        const body = await readJson();
        sendJson(200, await deps.chat.stopActive(readScopeId(body.scopeId, deps.chat)));
        return true;
      }
      if (method === 'GET' && p === '/api/scheduler-control') {
        const active = deps.tasks.listProgressTasks?.() ?? deps.tasks.listTasks(50);
        const status = deps.getSchedulerStatus?.() ?? {
          state: 'running' as const, stopGeneration: 0, updatedAt: new Date().toISOString(),
          finishingCount: active.filter((t) => t.status === 'running').length,
          needsCheckCount: active.filter((t) => t.status === 'needs_human_check').length,
          queuedCount: active.filter((t) => t.status === 'queued').length,
        };
        sendJson(200, { control: status });
        return true;
      }
      if (method === 'POST' && p === '/api/emergency-stop') {
        sendJson(200, await deps.emergencyStopAll());
        return true;
      }
      if (method === 'POST' && p === '/api/emergency-resume') {
        const control = deps.resumeScheduler ? deps.resumeScheduler() : { state: 'running', stopGeneration: 0, finishingCount: 0, needsCheckCount: 0, queuedCount: 0, updatedAt: new Date().toISOString() };
        sendJson(200, { ok: true, control });
        return true;
      }
      if (method === 'GET' && p === '/api/tasks') {
        const progress = url.searchParams.get('progress') === '1';
        const tasks = progress && deps.tasks.listProgressTasks ? deps.tasks.listProgressTasks() : deps.tasks.listTasks(50);
        sendJson(200, { tasks });
        return true;
      }
      if (method === 'POST' && p === '/api/tasks') {
        const parsed = taskRequest.safeParse(await readJson());
        if (!parsed.success) throw new HttpError(400, '任务参数无效，请核对类型、标题、队列和执行参数。');
        const { modelChoice, ...data } = parsed.data;
        if (['workstream-step', 'system-sandbox'].includes(data.kind) || Object.hasOwn(data.payload, 'autonomy')) {
          throw new HttpError(403, '工作自动化须通过工位调度器运行。');
        }
        if (Object.hasOwn(data.payload, 'mailRequest') && !ownerSessionKey) throw new HttpError(403, '直接派发邮件委托需要已配对的用户会话。');
        if (data.project && data.payload.project && data.project !== data.payload.project) throw new HttpError(409, '任务指定了不同的工作。');
        const project = data.project ?? data.payload.project;
        if (data.scopeId || !project) data.scopeId = readScopeId(data.scopeId, deps.chat);
        if (data.kind === 'sandbox') data.sideEffect = true;
        try {
          sendJson(200, await deps.tasks.dispatchTask(data, modelChoice, { origin: 'user_web' }));
        } catch (error) {
          if (error instanceof Error && 'code' in error) {
            if (error.code === 'TASK_CONFLICT' || error.code === 'SCHEDULER_STOPPED' || error.code === 'WORKSTREAM_INACTIVE' || error.code === 'WORKSTREAM_MANUAL') {
              throw new HttpError(409, error.message);
            }
            if (error.code === 'HOURLY_TASK_QUOTA') throw new HttpError(429, error.message);
          }
          throw error;
        }
        return true;
      }
      if (method === 'POST' && /^\/api\/tasks\/[^/]+\/cancel$/.test(p)) {
        sendJson(200, await deps.tasks.cancelTask(decodePathParam(p.split('/')[3])));
        return true;
      }
      if (method === 'GET' && /^\/api\/tasks\/[^/]+\/trace$/.test(p)) {
        if (!ownerSessionKey) throw new HttpError(403,'原始任务诊断仅对已配对用户开放');
        const id = decodePathParam(p.split('/')[3]);
        res.setHeader('Cache-Control','no-store');
        const trace = deps.tasks.getTaskTrace?.(id) ?? null;
        if (trace) sendJson(200, { trace });
        else sendJson(404, { error: 'Task not found' });
        return true;
      }
      if (method === 'GET' && p === '/api/approvals') { sendJson(200, { approvals: deps.approvals.listPending().map(r => visibleApproval(r, ownerSessionKey)) }); return true; }
      if (method === 'POST' && /^\/api\/approvals\/[^/]+\/resolve$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        const parsed = z.strictObject({ decision: z.enum(['approved', 'denied']), grant: z.literal('once').optional(),
          reason: z.string().max(500).optional() }).safeParse(await readJson());
        if (!parsed.success) throw new HttpError(400, '无效的审批请求');
        if (parsed.data.decision === 'approved' && !ownerSessionKey) throw new HttpError(403, '确认实际操作需要已配对的用户会话。');
        try {
          const result = await deps.approvals.resolve(id, parsed.data.decision, parsed.data.reason, parsed.data.grant);
          sendJson(200, result ? visibleApproval(result, ownerSessionKey) : null);
        }
        catch (error) { if (error instanceof ApprovalConfigError) throw new HttpError(409, error.message); throw error; }
        return true;
      }
      if (method === 'GET' && p === '/api/login-requests') { sendJson(200, { requests: deps.loginPrompts?.listPending() ?? [] }); return true; }
      if (method === 'POST' && p === '/api/login-requests') {
        if (!deps.loginPrompts) { sendJson(501, { error: 'Login request handler unavailable' }); return true; }
        const body = await readJson();
        try {
          const result = await deps.loginPrompts.request({
            site: String(body.site ?? ''), url: String(body.url ?? ''), reason: String(body.reason ?? '请完成网站登录'),
            secretPrefix: typeof body.secretPrefix === 'string' ? body.secretPrefix : undefined,
            scopeId: readScopeId(body.scopeId, deps.chat), waitForCompletion: false,
            autoLaunch: typeof body.autoLaunch === 'boolean' ? body.autoLaunch : true,
          });
          sendJson(200, { result });
        } catch (err) { sendJson(400, { error: err instanceof Error ? err.message : String(err) }); }
        return true;
      }
      if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/launch-browser$/.test(p)) {
        const request = deps.loginPrompts ? await deps.loginPrompts.relaunchBrowser(decodePathParam(p.split('/')[3])) : null;
        if (request) sendJson(200, { request }); else sendJson(404, { error: 'Login request not found' });
        return true;
      }
      if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/complete$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]), body = await readJson();
        const result = deps.loginPrompts ? await deps.loginPrompts.complete(id, {
          username: typeof body.username === 'string' ? body.username : undefined, password: typeof body.password === 'string' ? body.password : undefined,
          cookie: typeof body.cookie === 'string' ? body.cookie : undefined, note: typeof body.note === 'string' ? body.note : undefined,
        }) : null;
        if (result) sendJson(200, { result }); else sendJson(404, { error: 'Login request not found' });
        return true;
      }
      if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/cancel$/.test(p)) {
        const request = deps.loginPrompts ? deps.loginPrompts.cancel(decodePathParam(p.split('/')[3])) : null;
        if (request) sendJson(200, { request }); else sendJson(404, { error: 'Login request not found' });
        return true;
      }
      return false;
    },
  };
}

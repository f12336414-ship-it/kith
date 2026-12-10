import type { ChatScopeSummary, CompactScopeResult, ScopeContextState } from '../../contracts/context-types.js';
import type {
  ApprovalRecord,
  LoginCompleteInput,
  LoginRequestInput,
  LoginRequestRecord,
  LoginResolveResult,
  TaskTraceView,
} from '../../contracts/runtime-types.js';
import type { ChatAttachmentInput, ChatMessage, DispatchTaskInput, DispatchTaskResult, TaskRecord } from '../../contracts/types.js';
import { decodePathParam, type WebRouteModule } from './web-http.js';

export interface ChatRouteService {
  getHistory(limit?: number, scopeId?: string): ChatMessage[];
  sendMessage(text: string, options?: { scopeId?: string; attachments?: ChatAttachmentInput[] }): Promise<{ messageId: string; scopeId?: string }>;
  stopActive(): Promise<{ stopped: boolean }>;
  listScopes?(): ChatScopeSummary[];
  getScopeContext?(scopeId?: string): ScopeContextState | null;
  setActiveScope?(scopeId?: string): string;
  startNewTopic?(scopeId?: string): Promise<{ scopeId: string; windowStartAt: string }>;
  compactScope?(scopeId?: string, forceAllBeforeLast?: boolean): Promise<CompactScopeResult>;
  clearScopeSummary?(scopeId?: string): { scopeId: string; cleared: boolean };
}

export interface TaskRouteService {
  listTasks(limit?: number): TaskRecord[];
  dispatchTask(input: DispatchTaskInput): DispatchTaskResult | Promise<DispatchTaskResult>;
  cancelTask(taskId: string): Promise<{ cancelled: boolean; task: TaskRecord | null }>;
  getTaskTrace?: (taskId: string) => TaskTraceView | null;
}

export interface ApprovalRouteService {
  listPending(): ApprovalRecord[];
  resolve(id: string, decision: 'approved' | 'denied', reason?: string): Promise<ApprovalRecord | null>;
}

export interface LoginRouteService {
  listPending(): LoginRequestRecord[];
  request(input: LoginRequestInput): Promise<LoginResolveResult>;
  relaunchBrowser(id: string): Promise<LoginRequestRecord | null>;
  complete(id: string, input: LoginCompleteInput): Promise<LoginResolveResult | null>;
  cancel(id: string): LoginRequestRecord | null;
}

export interface ChatTaskRoutesDeps {
  chat: ChatRouteService;
  tasks: TaskRouteService;
  approvals: ApprovalRouteService;
  emergencyStopAll(): Promise<{ stoppedChat: boolean; cancelledTasks: number }>;
  loginPrompts?: LoginRouteService;
}

export function createChatTaskRoutes(deps: ChatTaskRoutesDeps): WebRouteModule {
  return {
    name: 'chat-tasks',
    async handle({ method, url, readJson, sendJson }) {
      const p = url.pathname;
      if (method === 'GET' && p === '/api/chat/history') {
        const rawScope = url.searchParams.get('scopeId') || undefined;
        if (rawScope) deps.chat.setActiveScope?.(rawScope);
        const scopeId = rawScope || 'main';
        sendJson(200, {
          scopeId,
          messages: deps.chat.getHistory(Number(url.searchParams.get('limit') || 50), rawScope),
          context: deps.chat.getScopeContext?.(rawScope) ?? null,
        });
        return true;
      }
      if (method === 'GET' && p === '/api/chat/scopes') {
        sendJson(200, { scopes: deps.chat.listScopes?.() ?? [] });
        return true;
      }
      if (method === 'POST' && p === '/api/chat/new') {
        const body = await readJson();
        const scopeId = typeof body.scopeId === 'string' ? body.scopeId : 'main';
        const res = deps.chat.startNewTopic ? await deps.chat.startNewTopic(scopeId) : { scopeId, windowStartAt: new Date().toISOString() };
        sendJson(200, { ok: true, ...res });
        return true;
      }
      if (method === 'POST' && p === '/api/chat/compact') {
        const body = await readJson();
        const scopeId = typeof body.scopeId === 'string' ? body.scopeId : undefined;
        const res = deps.chat.compactScope ? await deps.chat.compactScope(scopeId, true) : null;
        sendJson(200, res ?? { ok: false, compactedMessages: 0, keptMessages: 0, summaryText: '' });
        return true;
      }
      if (method === 'POST' && p === '/api/chat/summary/clear') {
        const body = await readJson();
        const scopeId = typeof body.scopeId === 'string' ? body.scopeId : undefined;
        const res = deps.chat.clearScopeSummary ? deps.chat.clearScopeSummary(scopeId) : { scopeId: scopeId || 'main', cleared: false };
        sendJson(200, res);
        return true;
      }
      if (method === 'POST' && p === '/api/chat/send') {
        const body = await readJson(16 * 1024 * 1024);
        const scopeId = typeof body.scopeId === 'string' ? body.scopeId : undefined;
        const attachments = Array.isArray(body.attachments) ? (body.attachments as ChatAttachmentInput[]) : undefined;
        const res = await deps.chat.sendMessage(
          String(body.text ?? ''),
          scopeId || attachments ? { ...(scopeId ? { scopeId } : {}), ...(attachments ? { attachments } : {}) } : undefined
        );
        sendJson(200, { messageId: res.messageId, scopeId: res.scopeId ?? scopeId ?? 'main' });
        return true;
      }
      if (method === 'POST' && p === '/api/chat/stop') {
        sendJson(200, await deps.chat.stopActive());
        return true;
      }
      if (method === 'POST' && p === '/api/emergency-stop') {
        sendJson(200, await deps.emergencyStopAll());
        return true;
      }
      if (method === 'GET' && p === '/api/tasks') {
        sendJson(200, { tasks: deps.tasks.listTasks(50) });
        return true;
      }
      if (method === 'POST' && p === '/api/tasks') {
        const body = await readJson();
        sendJson(200, await deps.tasks.dispatchTask(body as unknown as DispatchTaskInput));
        return true;
      }
      if (method === 'POST' && /^\/api\/tasks\/[^/]+\/cancel$/.test(p)) {
        sendJson(200, await deps.tasks.cancelTask(decodePathParam(p.split('/')[3])));
        return true;
      }
      if (method === 'GET' && /^\/api\/tasks\/[^/]+\/trace$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        const trace = deps.tasks.getTaskTrace?.(id) ?? null;
        if (trace) sendJson(200, { trace });
        else sendJson(404, { error: 'Task not found' });
        return true;
      }
      if (method === 'GET' && p === '/api/approvals') {
        sendJson(200, { approvals: deps.approvals.listPending() });
        return true;
      }
      if (method === 'POST' && /^\/api\/approvals\/[^/]+\/resolve$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        const body = await readJson();
        const decision = body.decision === 'approved' ? 'approved' : 'denied';
        sendJson(200, await deps.approvals.resolve(id, decision, typeof body.reason === 'string' ? body.reason : undefined));
        return true;
      }
      if (method === 'GET' && p === '/api/login-requests') {
        sendJson(200, { requests: deps.loginPrompts?.listPending() ?? [] });
        return true;
      }
      if (method === 'POST' && p === '/api/login-requests') {
        if (!deps.loginPrompts) {
          sendJson(501, { error: 'Login request handler unavailable' });
          return true;
        }
        const body = await readJson();
        try {
          const result = await deps.loginPrompts.request({
            site: String(body.site ?? ''),
            url: String(body.url ?? ''),
            reason: String(body.reason ?? '请完成网站登录'),
            secretPrefix: typeof body.secretPrefix === 'string' ? body.secretPrefix : undefined,
            waitForCompletion: false,
            autoLaunch: typeof body.autoLaunch === 'boolean' ? body.autoLaunch : true,
          });
          sendJson(200, { result });
        } catch (err) {
          sendJson(400, { error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }
      if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/launch-browser$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        const request = deps.loginPrompts ? await deps.loginPrompts.relaunchBrowser(id) : null;
        if (request) sendJson(200, { request });
        else sendJson(404, { error: 'Login request not found' });
        return true;
      }
      if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/complete$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        const body = await readJson();
        const result = deps.loginPrompts
          ? await deps.loginPrompts.complete(id, {
              username: typeof body.username === 'string' ? body.username : undefined,
              password: typeof body.password === 'string' ? body.password : undefined,
              cookie: typeof body.cookie === 'string' ? body.cookie : undefined,
              note: typeof body.note === 'string' ? body.note : undefined,
            })
          : null;
        if (result) sendJson(200, { result });
        else sendJson(404, { error: 'Login request not found' });
        return true;
      }
      if (method === 'POST' && /^\/api\/login-requests\/[^/]+\/cancel$/.test(p)) {
        const id = decodePathParam(p.split('/')[3]);
        const request = deps.loginPrompts ? deps.loginPrompts.cancel(id) : null;
        if (request) sendJson(200, { request });
        else sendJson(404, { error: 'Login request not found' });
        return true;
      }
      return false;
    },
  };
}

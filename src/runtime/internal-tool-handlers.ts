import type {
  ContextLookupPort,
  EmailPort,
  EvolutionToolPort,
  InternalToolHandlers,
  LoginPromptPort,
  MemoryToolPort,
  ProactivePort,
  ToolExecutionContext,
  SandboxPort,
  SkillLoaderPort,
  TaskCancellation,
  TaskDispatchPort,
  TaskQueryPort,
} from '../contracts/ports.js';
import { workstreamScopeId } from '../contracts/context-types.js';
import { redactSecrets } from '../kernel/dlp.js';
import type { PlatformStep } from '../contracts/types.js';
import type { ExternalActionGuard } from './external-action-guard.js';
import { resolveSafeSandboxWorkDir } from './permission-policy.js';

export interface ToolHandlerDeps {
  reportPlatform?: (taskId: string, step: PlatformStep) => void;
  workspaceDir: string;
  memory: MemoryToolPort;
  tasks: TaskDispatchPort & Pick<TaskQueryPort, 'inspectTask'>;
  cancelTask: (id: string, caller?: string) => Promise<TaskCancellation>;
  sandbox: SandboxPort;
  skillLoader: SkillLoaderPort;
  evolution: EvolutionToolPort;
  proactive: Pick<ProactivePort, 'scheduleWakeup'>;
  loginPrompts: LoginPromptPort;
  email?: EmailPort;
  contextLookup?: ContextLookupPort;
  actionGuard?: ExternalActionGuard;
  getActiveWorkstreamSlug?: () => string | undefined;
  authorizeToolCall?: (taskId: string | undefined, name: string, input: Record<string, unknown>) =>
    Promise<{ approved: boolean; reason?: string; release?: () => void }>;
  getTaskSignal?: (id?: string) => AbortSignal | undefined;
}

export function createInternalToolHandlers(deps: ToolHandlerDeps): InternalToolHandlers {
  function scope(ctx?: ToolExecutionContext): string {
    if (ctx?.taskId) {
      const task = deps.tasks.inspectTask(ctx.taskId);
      if (!task) throw new Error('Unknown task');
      return task.scopeId ?? 'main';
    }
    return workstreamScopeId(deps.getActiveWorkstreamSlug?.() ?? '');
  }
  async function authorized<T>(ctx: ToolExecutionContext | undefined, name: string, input: object,
    execute: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    if (!deps.authorizeToolCall || !ctx?.taskId) throw new Error('Task approval required');
    ctx.signal?.throwIfAborted();
    const decision = await deps.authorizeToolCall(ctx.taskId, name, { ...input });
    try {
      if (!decision.approved) throw new Error(decision.reason || 'Task approval denied');
      const signal = deps.getTaskSignal?.(ctx.taskId);
      ctx.signal?.throwIfAborted();
      signal?.throwIfAborted();
      return await execute(signal ?? ctx.signal);
    } finally { decision.release?.(); }
  }
  return {
    platformStep: async (step, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task' || !deps.reportPlatform) throw new Error('Requires an active workstream task');
      deps.reportPlatform(ctx.taskId, step);
      return { ok: true };
    },
    memorySearch: async (query, limit) => deps.memory.search(query, limit),
    memorySave: async (input) => {
      if (input.target === 'core') {
        deps.memory.writeCore(input.content, input.reason ?? 'agent update');
        return { ok: true, detail: 'Updated core.md' };
      }
      if (input.target === 'project') {
        const slug = input.projectName || input.summary || 'default';
        deps.memory.writeProject(slug, input.content);
        return { ok: true, detail: `Saved project ${slug}` };
      }
      if (input.target === 'inbox') {
        deps.memory.appendInbox(input.content, input.reason ?? 'agent draft');
        return { ok: true, detail: 'Appended to inbox.md' };
      }
      const lesson = deps.memory.upsertLesson({
        scope: input.scope ?? 'general',
        summary: input.summary ?? input.content.slice(0, 80),
        detail: input.content,
      });
      return { ok: true, detail: `Saved lesson ${lesson.id} (hits=${lesson.hitCount})` };
    },
    dispatchTask: async (input, ctx) => {
      if (input.kind.trim() === 'workstream-step' || input.payload?.autonomy != null) throw new Error('Reserved for workstream scheduler');
      const origin = scope(ctx);
      const project = input.project || (typeof input.payload?.project === 'string' ? input.payload.project : undefined);
      const scopeId = project && origin === 'main' && !ctx?.taskId ? undefined : origin;
      return deps.tasks.dispatchTask({ ...input, scopeId });
    },
    inspectTask: async (taskId) => deps.tasks.inspectTask(taskId),
    cancelTask: (taskId, ctx) => deps.cancelTask(taskId, ctx?.taskId),
    sandboxExec: async (req, ctx) => {
      const safeDir = resolveSafeSandboxWorkDir(deps.workspaceDir, req.workDir, 'sandbox/tool-exec');
      return authorized(ctx, 'kith_sandbox_exec', req, (signal) => deps.sandbox.exec({
        ...req, workDir: safeDir, workspaceRoot: deps.workspaceDir, signal,
      }));
    },
    skillRead: async (id) => deps.skillLoader.readSkill(id),
    skillSave: async (i) => deps.evolution.applyL1Skill(i.name, i.description, i.scope, i.content),
    registerL2Tool: async (i, ctx) => authorized(ctx, 'kith_register_l2_tool', i, (signal) =>
      deps.evolution.validateAndRegisterL2Tool(i.toolName, i.scriptFilename, i.scriptContent, i.testCommand, signal)),
    scheduleWakeup: async (i) => {
      deps.proactive.scheduleWakeup(i);
      return { ok: true, topicKey: i.topicKey, wakeAtIso: i.wakeAtIso };
    },
    requestLogin: (i, ctx) => deps.loginPrompts.request({ ...i, scopeId: scope(ctx) }),
    ...(deps.email
      ? {
          emailListAccounts: async () => ({ accounts: deps.email!.listAccounts() }),
          emailListMessages: async (input) => {
            const res = await deps.email!.listMessages(input);
            return {
              ...res,
              messages: res.messages.map((m) => ({ ...m, subject: redactSecrets(m.subject) })),
            };
          },
          emailReadMessage: async (input) => {
            const res = await deps.email!.readMessage(input);
            return {
              ...res,
              message: {
                ...res.message,
                subject: redactSecrets(res.message.subject),
                text: redactSecrets(res.message.text),
              },
            };
          },
          emailSend: (input, ctx) => authorized(ctx, 'kith_send_email', input, () =>
            deps.actionGuard
              ? deps.actionGuard.guardEmailSend(input, ctx?.taskId, scope(ctx), () => deps.email!.sendEmail(input))
              : deps.email!.sendEmail(input)),
        }
      : {}),
    ...(deps.contextLookup
      ? {
          contextSearch: (input, ctx) => deps.contextLookup!.searchContext({ ...input, scopeId: input.scopeId ?? scope(ctx) }),
          contextExpand: (input, ctx) => deps.contextLookup!.expandContext({ ...input, scopeId: input.scopeId ?? scope(ctx) }),
        }
      : {}),
    ...(deps.actionGuard
      ? {
          actionReserve: async (input, ctx) => deps.actionGuard!.reserve({ ...input, taskId: ctx?.taskId, scopeId: scope(ctx) }),
          actionFinish: async (input) => deps.actionGuard!.finish(input),
          actionList: async (query) => deps.actionGuard!.list(query),
        }
      : {}),
  };
}

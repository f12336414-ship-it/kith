import type {
  ContextLookupPort,
  EmailPort,
  EvolutionToolPort,
  InternalToolHandlers,
  LoginPromptPort,
  MemoryToolPort,
  ProactiveQueryPort,
  SandboxExecRequest,
  SandboxPort,
  SkillLoaderPort,
  TaskControlPort,
} from '../contracts/ports.js';
import { redactSecrets } from '../kernel/dlp.js';
import { resolveSafeSandboxWorkDir } from './permission-policy.js';

export interface ToolHandlerDeps {
  workspaceDir: string;
  memory: MemoryToolPort;
  tasks: TaskControlPort;
  sandbox: SandboxPort;
  skillLoader: SkillLoaderPort;
  evolution: EvolutionToolPort;
  proactive: ProactiveQueryPort;
  loginPrompts: LoginPromptPort;
  email?: EmailPort;
  contextLookup?: ContextLookupPort;
  getActiveWorkstreamSlug?: () => string | undefined;
  authorizeSandboxExec?: (
    taskId: string | undefined,
    req: SandboxExecRequest
  ) => Promise<{ approved: boolean; reason?: string }>;
}

export function createInternalToolHandlers(deps: ToolHandlerDeps): InternalToolHandlers {
  return {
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
    dispatchTask: async (input) => {
      const activeSlug = deps.getActiveWorkstreamSlug?.();
      const enriched = !input.project?.trim() && activeSlug ? { ...input, project: activeSlug } : input;
      return deps.tasks.dispatchTask(enriched);
    },
    inspectTask: async (taskId) => deps.tasks.inspectTask(taskId),
    cancelTask: async (taskId) => deps.tasks.cancelTask(taskId),
    sandboxExec: async (req, ctx) => {
      const safeDir = resolveSafeSandboxWorkDir(deps.workspaceDir, req.workDir, 'sandbox/tool-exec');
      const normalized = { ...req, workDir: safeDir };
      if (deps.authorizeSandboxExec) {
        const decision = await deps.authorizeSandboxExec(ctx?.taskId, normalized);
        if (!decision.approved) {
          throw new Error(decision.reason || 'Sandbox execution denied by approval gate.');
        }
      }
      return deps.sandbox.exec(normalized);
    },
    skillRead: async (id) => deps.skillLoader.readSkill(id),
    skillSave: async (i) => deps.evolution.applyL1Skill(i.name, i.description, i.scope, i.content),
    registerL2Tool: async (i) =>
      deps.evolution.validateAndRegisterL2Tool(i.toolName, i.scriptFilename, i.scriptContent, i.testCommand),
    scheduleWakeup: async (i) => {
      deps.proactive.scheduleWakeup(i);
      return { ok: true, topicKey: i.topicKey, wakeAtIso: i.wakeAtIso };
    },
    requestLogin: (i) => deps.loginPrompts.request(i),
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
          emailSend: (input) => deps.email!.sendEmail(input),
        }
      : {}),
    ...(deps.contextLookup
      ? {
          contextSearch: (input) => deps.contextLookup!.searchContext(input),
          contextExpand: (input) => deps.contextLookup!.expandContext(input),
        }
      : {}),
  };
}

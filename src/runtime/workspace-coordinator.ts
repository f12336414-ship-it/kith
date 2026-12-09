import type { EventBusPort } from '../contracts/events.js';
import type { ExternalMcpPort, InternalToolHandlers, ProactiveQueryPort, SandboxPort, SecretsPort, SettingsPort, SkillLoaderPort } from '../contracts/ports.js';
import type { ProactiveSignalInput, UpdateWorkstreamInput, WorkstreamRecord } from '../contracts/runtime-types.js';
import type { CapabilityDescriptor } from '../contracts/types.js';
import { EvolutionService } from '../domain/evolution/evolution-service.js';
import { MemoryService } from '../domain/memory/memory-service.js';
import { ChatLane } from './chat-lane.js';
import { formatBoundSitesSummary, LoginPromptManager } from './login-prompt-manager.js';
import { ProactiveEngine } from './proactive.js';
import { TaskStoreService } from './task-store-service.js';
import { WorkstreamRuntime } from './workstream-runtime.js';
import { WorkstreamService } from './workstream-service.js';

export interface ToolHandlerDeps {
  memory: MemoryService;
  tasks: TaskStoreService;
  sandbox: SandboxPort;
  skillLoader: SkillLoaderPort;
  evolution: EvolutionService;
  proactive: ProactiveEngine;
  loginPrompts: LoginPromptManager;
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
    dispatchTask: async (input) => deps.tasks.dispatchTask(input),
    inspectTask: async (taskId) => deps.tasks.inspectTask(taskId),
    cancelTask: async (taskId) => deps.tasks.cancelTask(taskId),
    sandboxExec: async (req) => deps.sandbox.exec(req),
    skillRead: async (id) => deps.skillLoader.readSkill(id),
    skillSave: async (i) => deps.evolution.applyL1Skill(i.name, i.description, i.scope, i.content),
    registerL2Tool: async (i) =>
      deps.evolution.validateAndRegisterL2Tool(i.toolName, i.scriptFilename, i.scriptContent, i.testCommand),
    scheduleWakeup: async (i) => {
      deps.proactive.scheduleWakeup(i);
      return { ok: true, topicKey: i.topicKey, wakeAtIso: i.wakeAtIso };
    },
    requestLogin: (i) => deps.loginPrompts.request(i),
  };
}

export interface WorkspaceCoordinatorDeps {
  memory: MemoryService;
  proactive: ProactiveEngine;
  externalMcps: ExternalMcpPort;
  skillLoader: SkillLoaderPort;
  workstreams: WorkstreamService;
  workstreamRuntime: WorkstreamRuntime;
  settings: SettingsPort;
  secrets: SecretsPort;
  chatLane: ChatLane;
  eventBus: EventBusPort;
}

export class WorkspaceCoordinator {
  private unsubLogin?: () => void;

  constructor(private readonly deps: WorkspaceCoordinatorDeps) {}

  start(): void {
    if (this.unsubLogin) return;
    this.unsubLogin = this.deps.eventBus.on('login.resolved', (ev) => {
      if (ev.status !== 'completed' || ev.awaited) return;
      if (this.deps.workstreamRuntime.wasLoginHandled(ev.id)) return;
      if (this.deps.workstreamRuntime.hasLoginWaiter(ev.site)) return;
      if (this.deps.chatLane.getStatus().busy) return;
      const extra = ev.savedSecretKeys?.length
        ? `（凭据已存入密钥库：${ev.savedSecretKeys.join(', ')}）`
        : '';
      void this.deps.chatLane.sendMessage(`我已完成 ${ev.site} (${ev.url}) 的登录${extra}，请继续之前的工作。`);
    });
  }

  dispose(): void {
    this.unsubLogin?.();
    this.unsubLogin = undefined;
  }

  buildDynamicCapabilities(): CapabilityDescriptor[] {
    const mcps = this.deps.externalMcps.listConfigs();
    const mcpDesc = mcps.length
      ? mcps
          .map(
            (m) =>
              `${m.name} (${m.transport}, ${m.enabled ? 'enabled' : 'disabled'}, ${m.transport === 'stdio' ? m.command : m.url})`
          )
          .join('; ')
      : '暂未配置任何外部 MCP（未接入 browser-use / playwright 等外部浏览器工具）';
    const skills = this.deps.skillLoader.listSkills().map((s) => `${s.id}:${s.name}`).join(', ') || 'none';
    const sitesSummary = formatBoundSitesSummary(
      this.deps.settings.get().sites ?? [],
      (k) => Boolean(this.deps.secrets.get(k))
    );
    return [
      { id: 'external_mcp_status', lane: 'task', summary: `外部 MCP: ${mcpDesc}` },
      { id: 'loaded_skills', lane: 'task', summary: `Skills: ${skills}` },
      { id: 'active_workstreams', lane: 'task', summary: `长期工作: ${this.deps.workstreams.formatActiveSummary()}` },
      { id: 'bound_sites', lane: 'task', summary: `已配置站点: ${sitesSummary}` },
    ];
  }

  updateWorkstreamAndResume(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const prev = this.deps.workstreams.getWorkstream(slug);
    const next = this.deps.workstreams.updateWorkstream(slug, patch);
    if (next && prev?.status === 'paused' && next.status === 'active' && next.autonomy !== 'manual' && !next.waitFor) {
      this.deps.workstreamRuntime.triggerStep(slug, { source: 'user', summary: '工作已恢复进行，继续当前下一步。', forceManual: true });
    }
    return next;
  }

  getWebHandlers() {
    const { memory, proactive, skillLoader, workstreams, workstreamRuntime } = this.deps;
    return {
      listWorkstreams: () => workstreams.listWorkstreams(),
      createWorkstream: (i: Parameters<WorkstreamService['createWorkstream']>[0]) => workstreams.createWorkstream(i),
      updateWorkstream: (slug: string, patch: UpdateWorkstreamInput) => this.updateWorkstreamAndResume(slug, patch),
      triggerWorkstream: (slug: string, note?: string) =>
        workstreamRuntime.triggerStep(slug, { source: 'user', summary: note?.trim() || '继续当前下一步并自主推进。', forceManual: true }),
      ingestWorkstreamEvent: (slug: string, input: Parameters<WorkstreamRuntime['ingestEvent']>[1]) =>
        workstreamRuntime.ingestEvent(slug, input),
      getCoreMemory: () => memory.readCore(),
      saveCoreMemory: (c: string, r?: string) => memory.writeCore(c, r),
      getInboxMemory: () => memory.readInbox(),
      listProjects: () => memory.listProjects(),
      readProject: (n: string) => memory.readProject(n),
      writeProject: (n: string, c: string) => memory.writeProject(n, c),
      searchMemory: async (q: string, l?: number) => memory.search(q, l),
      listLessons: (s?: string) => memory.listLessons(s),
      deleteLesson: (id: string) => memory.deleteLesson(id),
      forgetTopic: async (t: string) => memory.forget(t),
      listMemoryHistory: (l?: number) => memory.listHistory(l),
      getMemoryDiff: (h: string) => memory.getDiff(h),
      revertMemoryCommit: (h: string) => memory.revertCommit(h),
      listSkills: () => skillLoader.listSkills(),
      readSkill: (id: string) => skillLoader.readSkill(id),
      listProactive: () => proactive.listState(),
      ingestSignal: (s: ProactiveSignalInput) => proactive.ingestSignal(s),
      ackProactive: (k: string, o: 'acked' | 'ignored') => proactive.recordFeedback(k, o),
    };
  }
}

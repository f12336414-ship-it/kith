import { assertLocalWorker, coordinatorOnly, enforceCoordinatorPolicy, isPlanWorker, workerAuthorityDenial, type CoordinatorPolicyCheck } from './permissions/worker-authority.js';
import { parseSandboxRuntimeProfile } from '../contracts/sandbox-settings.js';
import { wakeInstant } from '../contracts/wakeup.js';
import type {
  ContextLookupPort, DiscoveryRepo, EmailPort, EventSubscriptionRepo, EvolutionToolPort, InternalToolHandlers,
  LoginPromptPort, MemoryServiceClientPort, MemoryToolPort, MonitorPlanRepo, ProactivePort,
  ToolExecutionContext, SandboxPort, SkillLoaderPort, SiteCredentialCheckPort, TaskCancellation, TaskDispatchPort, TaskQueryPort,
} from '../contracts/ports.js';
import { projectSlug } from '../kernel/project-slug.js';
import type { WorkstreamService } from './workstreams/workstream-service.js';
import { workstreamScopeId } from '../contracts/context-types.js';
import { redactSecrets } from '../kernel/dlp.js';
import type { PlatformStep } from '../contracts/types.js';
import type { ExternalActionGuard } from './tasks/external-action-guard.js';
import { resolveTaskSandboxMount } from './tasks/mission-tool-handlers.js';
import { createCoordinatorMonitoringHandlers } from './coordinator-monitoring-handlers.js';
import { createDiscoveryToolHandlers } from './discovery-tool-handlers.js';
import { createMemoryToolHandlers, executeUnifiedMemorySearch, resolveMemoryDelegationCallbacks, type MemoryDelegationToolCallbacks } from './memory/memory-tool-handlers.js';
import type { MailSendPermit } from '../contracts/mail-mandates.js';
import type { CsdnDispatchPermit, CsdnPublisherPort } from '../contracts/csdn-mandates.js';
import type { MemoryDelegationLineage } from '../contracts/memory-service-ports.js';
export interface ToolHandlerDeps extends MemoryDelegationToolCallbacks {
  reportPlatform?: (taskId: string, step: PlatformStep, attemptId?: string) => void;
  workspaceDir: string; canonicalizePath?: (target: string) => string;
  workstreams: Pick<WorkstreamService, 'createWorkstream' | 'updateWorkstream'>;
  memory: MemoryToolPort; tasks: TaskDispatchPort & Pick<TaskQueryPort, 'inspectTask'>;
  cancelTask: (id: string, caller?: string) => Promise<TaskCancellation>;
  sandbox: SandboxPort; skillLoader: SkillLoaderPort; evolution: EvolutionToolPort;
  proactive: Pick<ProactivePort, 'scheduleWakeup'> & Partial<Pick<ProactivePort, 'recordDirectNotice'>>;
  loginPrompts: LoginPromptPort; siteCredentialProbe?: SiteCredentialCheckPort;
  email?: EmailPort; csdnPublisher?: CsdnPublisherPort; contextLookup?: ContextLookupPort;
  actionGuard?: ExternalActionGuard; monitorRepo?: MonitorPlanRepo; onPlanChanged?: (slug:string)=>void;
  subscriptionRepo?: EventSubscriptionRepo; discoveryRepo?: DiscoveryRepo;
  discoveryFeedback?: InternalToolHandlers['discoveryFeedback'];
  missionHandlers?: Partial<Pick<InternalToolHandlers, 'missionCreate' | 'missionStatus' | 'missionCancel' | 'summonTempWorker' | 'promoteTempRole'>>;
  recordChatNotice?: (scopeId: string, text: string) => void;
  getActiveWorkstreamSlug?: () => string | undefined; memoryServiceClient?: MemoryServiceClientPort;
  resolveWorkId?: (slug: string) => string | undefined; getActiveTurnMessageId?: () => string | undefined;
  getActiveTurnMemoryLineage?: () => MemoryDelegationLineage | undefined; isMemoryServiceEnabled?: () => boolean;
  authorizeToolCall?: (taskId: string | undefined, name: string, input: Record<string, unknown>, attemptId?: string) =>
    Promise<{ approved: boolean; reason?: string; completed?: () => void; release?: () => void; mailPermit?: MailSendPermit; csdnPermit?: CsdnDispatchPermit }>;
  getTaskSignal?: (id?: string, attemptId?: string) => AbortSignal | undefined;
  checkCoordinatorPolicy?: CoordinatorPolicyCheck;
  isVerifiedCoordinatorTurn?: () => boolean;
}
export function createInternalToolHandlers(deps: ToolHandlerDeps): InternalToolHandlers {
  const notifyCounts = new Map<string, number>();
  function scope(ctx?: ToolExecutionContext): string {
    if (ctx?.taskId) {
      const task = deps.tasks.inspectTask(ctx.taskId);
      if (!task) throw new Error('Unknown task');
      return task.scopeId ?? 'main';
    }
    return workstreamScopeId(deps.getActiveWorkstreamSlug?.() ?? '');
  }
  async function authorized<T>(ctx: ToolExecutionContext | undefined, name: string, input: object,
    execute: (signal?: AbortSignal, mailPermit?: MailSendPermit, csdnPermit?: CsdnDispatchPermit) => Promise<T>): Promise<T> {
    if (!deps.authorizeToolCall || !ctx?.taskId) throw new Error('Task approval required');
    const active = deps.tasks.inspectTask(ctx.taskId);
    if (!active) throw new Error('Unknown task');
    const denied = workerAuthorityDenial(name, input, isPlanWorker(active)); if (denied) throw new Error(denied);
    ctx.signal?.throwIfAborted();
    const decision = await deps.authorizeToolCall(ctx.taskId, name, { ...input }, ctx.attemptId);
    try {
      if (!decision.approved) throw new Error(decision.reason || 'Task approval denied');
      const signal = deps.getTaskSignal?.(ctx.taskId, ctx.attemptId);
      if (deps.getTaskSignal && !signal) throw new Error('Task or plan no longer active');
      ctx.signal?.throwIfAborted();
      signal?.throwIfAborted();
      const result = await execute(signal ?? ctx.signal, decision.mailPermit, decision.csdnPermit);
      decision.completed?.();
      return result;
    } finally { decision.release?.(); }
  }
  const memDel = resolveMemoryDelegationCallbacks(deps);
  const memoryTools = deps.memoryServiceClient ? createMemoryToolHandlers({
    client: deps.memoryServiceClient, resolveScope: scope, inspectTask: (id) => deps.tasks.inspectTask(id),
    resolveWorkId: deps.resolveWorkId, ...memDel, authorized,
  }) : undefined;
  const memSvcEnabled = () => deps.isMemoryServiceEnabled?.() ?? Boolean(deps.memoryServiceClient);
  return {
    platformStep: async (step, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task' || !deps.reportPlatform) throw new Error('Requires an active workstream task');
      deps.reportPlatform(ctx.taskId, step, ctx.attemptId); return { ok: true };
    },
    memorySearch: (query, limit = 8, ctx) => executeUnifiedMemorySearch({
      memory: deps.memory, memSvcEnabled, memoryRecall: memoryTools?.memoryRecall, taskScope:taskId=>scope({lane:'task',taskId}),
      getTaskGrantAuth: memDel.getTaskGrantAuth, getTaskMemoryDenialReason: memDel.getTaskMemoryDenialReason,
    }, query, limit, ctx),
    memorySave: async (input, ctx) => {
      if (input.target === 'project') coordinatorOnly(ctx, deps.isVerifiedCoordinatorTurn);
      else if (!ctx?.taskId || ctx.lane !== 'task') throw new Error('Task required');
      const origin = scope(ctx);
      if (input.target === 'core') {
        assertLocalWorker(ctx,id=>deps.tasks.inspectTask(id));
        if (memSvcEnabled()) throw new Error('长期记忆已迁入独立记忆服务；请改用 kith_memory_correct。工位进展/经验仍使用 target="project"|"lesson"，短期草稿使用 target="inbox"。');
        deps.memory.writeCore(input.content, input.reason ?? 'agent update');
        return { ok: true, detail: 'Updated core.md' };
      }
      if (input.target === 'project') {
        const rawName = input.projectName?.trim() || (origin.startsWith('ws:') ? origin.slice(3) : '');
        const slug = projectSlug(rawName);
        if (origin !== 'main' && workstreamScopeId(slug) !== origin) throw new Error('只能更新当前工位的进展，请将任务派到目标工位');
        enforceCoordinatorPolicy(deps.checkCoordinatorPolicy, {scopeId:origin, rule:'progress',toolName:'kith_memory_save',rawInput:input}, workstreamScopeId(slug), deps.resolveWorkId);
        if (!deps.workstreams.updateWorkstream(slug, { content: input.content })) throw new Error('目标工位不存在');
        return { ok: true, detail: `Saved project ${slug}` };
      }
      if (input.target === 'inbox') {
        deps.memory.appendInbox(input.content, input.reason ?? 'agent draft');
        return { ok: true, detail: 'Appended to inbox.md' };
      }
      const planWorker = !!ctx?.taskId && isPlanWorker(deps.tasks.inspectTask(ctx.taskId)!);
      const lessonScope = input.scope?.trim() || (origin === 'main' && !planWorker ? 'general' : origin);
      if ((origin.startsWith('ws:') || planWorker) && lessonScope !== origin && !lessonScope.startsWith(`${origin}:`)) {
        throw new Error('不能修改其他工位或全局的经验');
      }
      if (input.replaceLessonId) {
        const prev = deps.memory.getLessonById?.(input.replaceLessonId);
        if (prev && prev.scope !== lessonScope) throw new Error('只能替换当前作用域的经验');
      }
      const kind = input.kind ?? 'playbook';
      const status = kind === 'antipattern'
        ? 'verified'
        : kind === 'invariant' && origin === 'main'
          ? 'verified'
          : 'trial';
      const lesson = deps.memory.upsertLesson({
        scope: lessonScope,
        summary: input.summary ?? input.content.slice(0, 80),
        detail: input.content,
        sourceTaskId: ctx!.taskId!,
        kind,
        status,
        niche: input.niche,
        avoidWhen: input.avoidWhen,
        replaceLessonId: input.replaceLessonId,
      });
      return { ok: true, detail: `Saved lesson ${lesson.id} (${lesson.kind}/${lesson.status}, niche=${lesson.niche}, hits=${lesson.hitCount})` };
    },
    lessonFeedback: async (input, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task') throw new Error('Task required');
      const origin = scope(ctx);
      const existing = deps.memory.getLessonById?.(input.lessonId);
      if (!existing || existing.supersededBy) return { ok: false, detail: `Lesson not found: ${input.lessonId}` };
      if ((origin.startsWith('ws:') || isPlanWorker(deps.tasks.inspectTask(ctx.taskId)!)) && existing.scope !== origin && !existing.scope.startsWith(`${origin}:`)) {
        throw new Error('不能评价其他工位的经验');
      }
      if (input.pinned === true || input.status === 'verified') {
        throw new Error('任务不可自封 verified/pinned，请用 outcome 客观结算或由人工在界面校准');
      }
      const updated = deps.memory.recordLessonFeedback?.({ ...input, sourceTaskId: ctx.taskId, byHuman: false });
      if (!updated) return { ok: false, detail: 'Lesson feedback unavailable' };
      return { ok: true, lesson: updated, detail: `Lesson ${updated.id}: ${updated.status} (${updated.wins}/${updated.trials} wins)` };
    },
    dispatchTask: async (input, ctx) => {
      assertLocalWorker(ctx, id => deps.tasks.inspectTask(id),undefined,deps.isVerifiedCoordinatorTurn);
      if (['workstream-step','mission-step','temp-worker'].includes(input.kind.trim()) || input.payload?.autonomy != null) throw new Error('Reserved for workstream scheduler');
      const origin = scope(ctx);
      const project = input.project || (typeof input.payload?.project === 'string' ? input.payload.project : undefined);
      const scopeId = project && origin === 'main' && !ctx?.taskId ? undefined : origin;
      const parentTask = ctx?.taskId ? deps.tasks.inspectTask(ctx.taskId) : null;
      const memoryLineage = ctx?.taskId
        ? (memDel.getTaskExecutionLineage?.(ctx.taskId) ?? parentTask?.executionLineage ?? parentTask?.capabilityCeiling?.memoryLineage)
        : deps.getActiveTurnMemoryLineage?.();
      return deps.tasks.dispatchTask({ ...input, scopeId, originScopeId: origin }, undefined, {
        origin: ctx?.taskId ? 'subtask' : 'user_chat',
        parentTaskId: ctx?.taskId,
        originMessageId: ctx?.taskId ? parentTask?.originMessageId : deps.getActiveTurnMessageId?.(),
        memoryLineage,
      });
    },
    notifyUser: async (input, ctx) => {
      assertLocalWorker(ctx, id => deps.tasks.inspectTask(id));
      if (!ctx?.taskId || ctx.lane !== 'task') throw new Error('Task required');
      const task = deps.tasks.inspectTask(ctx.taskId);
      if (!task) throw new Error('Unknown task');
      if (task.scopeId === 'ws:discovery' || task.capabilityCeiling?.readOnly || task.capabilityCeiling?.denyPlatformWrites) {
        throw new Error('只读或探索任务禁止向通用通知渠道广播');
      }
      const used = notifyCounts.get(ctx.taskId) ?? 0;
      if (used >= 2) return { ok: false, detail: '单任务最多主动播报 2 次，已限流' };
      if (!deps.proactive.recordDirectNotice) return { ok: false, detail: '通知通道未配置' };
      const owner = task.scopeId ?? 'main';
      const safeTitle = redactSecrets(input.title.trim()).slice(0, 80);
      const safeBody = redactSecrets(input.body.trim()).slice(0, 600);
      const item = deps.proactive.recordDirectNotice(owner, safeTitle, safeBody, input.urgency ?? 'normal');
      if (notifyCounts.size > 200) notifyCounts.delete(notifyCounts.keys().next().value!);
      notifyCounts.set(ctx.taskId, used + 1);
      if (owner !== 'main') deps.recordChatNotice?.('main', `[📢 ${safeTitle}]\n${safeBody}`);
      return { ok: true, noticeId: item.id, detail: '已提交至系统通知通道（QQ/IM）' };
    },
    inspectTask: async (taskId, ctx) => {
      const target = deps.tasks.inspectTask(taskId);
      if (!ctx?.taskId || !target) return target;
      const caller = deps.tasks.inspectTask(ctx.taskId);
      if (!caller) throw new Error('Unknown task');
      if (target.id === caller.id || target.parentTaskId === caller.id || (caller.scopeId?.startsWith('ws:') && target.scopeId === caller.scopeId)) return target;
      throw new Error('任务只能查看自身、直接子任务或本目标的执行记录');
    },
    cancelTask: async (taskId, ctx) => { assertLocalWorker(ctx, id => deps.tasks.inspectTask(id), taskId,deps.isVerifiedCoordinatorTurn); return deps.cancelTask(taskId, ctx?.taskId); },
    sandboxExec: async (req, ctx) => {
      const mount = resolveTaskSandboxMount(deps.workspaceDir, req.workDir, ctx?.taskId ? deps.tasks.inspectTask(ctx.taskId) : null, deps.canonicalizePath);
      const cleanReq = {
        workDir: req.workDir, command: req.command,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.allowNetwork !== undefined ? { allowNetwork: req.allowNetwork } : {}),
        ...(req.runtime !== undefined ? { runtime: parseSandboxRuntimeProfile(req.runtime) } : {}),
      };
      return authorized(ctx, 'kith_sandbox_exec', cleanReq, (signal) => deps.sandbox.exec({ ...cleanReq, workDir: mount.workDir, workspaceRoot: mount.workspaceRoot, signal }));
    },
    sandboxProvision: async (i, ctx) => {
      if (!deps.sandbox.provision) throw new Error('Sandbox provisioning unavailable');
      const clean = { profile: parseSandboxRuntimeProfile(i.profile), setAsDefault: i.setAsDefault !== false };
      return authorized(ctx, 'kith_sandbox_provision', clean, (signal) => deps.sandbox.provision!(clean.profile, { signal, setAsDefault: clean.setAsDefault }));
    },
    skillRead: async (id) => deps.skillLoader.readSkill(id),
    skillSave: async (i) => deps.evolution.applyL1Skill(i.name, i.description, i.scope, i.content),
    registerL2Tool: async (i, ctx) => authorized(ctx, 'kith_register_l2_tool', i, (signal) =>
      deps.evolution.validateAndRegisterL2Tool(i.toolName, i.scriptFilename, i.scriptContent, i.testCommand, signal)),
    scheduleWakeup: async (i, ctx) => {
      coordinatorOnly(ctx, deps.isVerifiedCoordinatorTurn);
      const owner = scope(ctx);
      const key = i.topicKey.trim();
      if (!key || (/^ws:/i.test(key) && key !== owner)) throw new Error('只能设置当前工位的定时唤醒');
      const topicKey = owner.startsWith('ws:') ? owner : key;
      const wakeAtIso = wakeInstant(i.wakeAtIso);
      enforceCoordinatorPolicy(deps.checkCoordinatorPolicy, {scopeId:owner,rule:'action',toolName:'kith_schedule_wakeup',rawInput:i}, topicKey.startsWith('ws:') ? topicKey : owner, deps.resolveWorkId);
      deps.proactive.scheduleWakeup({ ...i, topicKey, wakeAtIso });
      return { ok: true, topicKey, wakeAtIso };
    },
    requestLogin: (i, ctx) => deps.loginPrompts.request({ ...i, scopeId: scope(ctx), taskId: ctx?.taskId, skipIfLoggedIn: Boolean(ctx?.taskId) }),
    ...(deps.siteCredentialProbe ? { siteCredentialCheck: (i, ctx) => deps.siteCredentialProbe!.check(i, ctx?.signal) } : {}),
    ...(deps.email ? {
      emailListAccounts: async () => ({ accounts: deps.email!.listAccounts() }),
      emailListMessages: async (i) => { const r = await deps.email!.listMessages(i); return { ...r, messages: r.messages.map((m) => ({ ...m, subject: redactSecrets(m.subject) })) }; },
      emailReadMessage: async (i) => { const r = await deps.email!.readMessage(i); return { ...r, message: { ...r.message, subject: redactSecrets(r.message.subject), text: redactSecrets(r.message.text) } }; },
      emailSend: async (input, ctx) => {
        input = structuredClone(input);
        const sender = deps.email!.senderIdentity(input.account);
        return authorized(ctx, 'kith_send_email', input, (_signal, permit) => {
          const now = deps.email!.senderIdentity(input.account);
          if (now.id !== sender.id || now.email !== sender.email) throw new Error('审批期间发件账号已变化');
          if (!deps.actionGuard) throw new Error('发信台账不可用');
          return deps.actionGuard.guardEmailSend(input, ctx!.taskId!, scope(ctx), payload => deps.email!.sendEmail(payload), sender, permit, ctx?.attemptId);
        });
      },
    } : {}),
    ...(deps.csdnPublisher ? {
      csdnPublish: async (input, ctx) => authorized(ctx, 'kith_csdn_publish', structuredClone(input), (signal, _mail, permit) => {
        if (!deps.actionGuard) throw new Error('CSDN 外发台账不可用');
        return deps.actionGuard.guardCsdnAction(input, ctx!.taskId!, scope(ctx), (payload) => deps.csdnPublisher!.publishArticle(payload, signal), permit, ctx?.attemptId);
      }),
    } : {}),
    ...(deps.contextLookup ? {
      contextSearch: (input, ctx) => {
        const owned=scope(ctx);
        if (ctx?.taskId && (input.allScopes || input.scopeId && input.scopeId!==owned)) throw new Error('任务只能检索本目标对话');
        return deps.contextLookup!.searchContext({ ...input, scopeId:ctx?.taskId?owned:input.scopeId??owned, ...(ctx?.taskId?{allScopes:false}:{}) });
      },
      contextExpand: (input, ctx) => {
        const owned=scope(ctx);
        if (ctx?.taskId && input.scopeId && input.scopeId!==owned) throw new Error('任务只能展开本目标对话');
        return deps.contextLookup!.expandContext({ ...input, scopeId:ctx?.taskId?owned:input.scopeId??owned });
      },
    } : {}),
    ...(deps.actionGuard ? {
      actionReserve: async (input, ctx) => deps.actionGuard!.reserve({ ...input, taskId: ctx?.taskId, attemptId: ctx?.attemptId, scopeId: scope(ctx) }),
      actionFinish: async (input, ctx) => {
        if (!ctx?.taskId) throw new Error('Task required');
        return deps.actionGuard!.finish(input, { taskId: ctx.taskId, scopeId: scope(ctx) }, 'reserved', 'model_reported');
      },
      actionReconcile: async (input, ctx) => {
        if (!ctx?.taskId || !input.note?.trim() || input.status === 'uncertain') throw new Error('核验记录需要有效依据');
        const owner = { taskId: ctx.taskId, scopeId: scope(ctx) };
        return authorized(ctx, 'kith_action_reconcile', input, async () =>
          deps.actionGuard!.finish(input, owner, 'uncertain', 'model_reconcile'));
      },
      actionList: async (query, ctx) => deps.actionGuard!.list(ctx?.taskId ? {...query,scopeId:scope(ctx)} : query),
    } : {}),
    ...createCoordinatorMonitoringHandlers(deps, scope),
    ...(memoryTools ?? {}),
    ...(deps.discoveryRepo ? createDiscoveryToolHandlers(deps.discoveryRepo, scope, deps.discoveryFeedback) : {}),
    createWorkstream: async (input, ctx) => {
      coordinatorOnly(ctx, deps.isVerifiedCoordinatorTurn);
      if (input.autonomy === 'full') throw new Error('完全自治仅可由用户在管理台明确启用');
      if (!input.goal?.trim() || !input.slug?.trim()) throw new Error('工位标识和目标不能为空');
      enforceCoordinatorPolicy(deps.checkCoordinatorPolicy,{scopeId:scope(ctx),rule:'memory',toolName:'kith_workstream_create',rawInput:input},workstreamScopeId(projectSlug(input.slug)),deps.resolveWorkId);
      return deps.workstreams.createWorkstream({ ...input, autonomy: input.autonomy ?? 'draft' });
    },
    ...(deps.missionHandlers ?? {}),
    ...(deps.missionHandlers?.missionCreate ? {missionCreate: async (input,ctx)=>{coordinatorOnly(ctx,deps.isVerifiedCoordinatorTurn);return deps.missionHandlers!.missionCreate!(input,ctx);}} : {}),
    ...(deps.missionHandlers?.missionCancel ? {missionCancel: async (input,ctx)=>{coordinatorOnly(ctx,deps.isVerifiedCoordinatorTurn);return deps.missionHandlers!.missionCancel!(input,ctx);}} : {}),
    ...(deps.missionHandlers?.promoteTempRole ? {promoteTempRole: async (input,ctx)=>{coordinatorOnly(ctx,deps.isVerifiedCoordinatorTurn);return deps.missionHandlers!.promoteTempRole!(input,ctx);}} : {}),
  };
}

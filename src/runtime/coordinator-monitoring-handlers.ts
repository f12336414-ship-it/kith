import type { EventSubscriptionRepo, MonitorPlanRepo, InternalToolHandlers, ToolExecutionContext } from '../contracts/ports.js';
import { workstreamScopeId } from '../contracts/context-types.js';
import { projectSlug } from '../kernel/project-slug.js';
import { coordinatorOnly, enforceCoordinatorPolicy, type CoordinatorPolicyCheck } from './permissions/worker-authority.js';
import { resolveMonitorCommand } from './workstreams/workstream-protocol.js';

interface CoordinatorMonitoringDeps {
  monitorRepo?: MonitorPlanRepo;
  subscriptionRepo?: EventSubscriptionRepo;
  checkCoordinatorPolicy?: CoordinatorPolicyCheck;
  isVerifiedCoordinatorTurn?: () => boolean;
  resolveWorkId?: (slug:string)=>string|undefined;
  onPlanChanged?: (slug:string)=>void;
}
export function createCoordinatorMonitoringHandlers(
  deps: CoordinatorMonitoringDeps, scope: (ctx?: ToolExecutionContext) => string,
): Pick<InternalToolHandlers,'monitorListPlans'|'monitorSavePlan'|'monitorListSubscriptions'|'monitorSaveSubscription'> {
  return {
    ...(deps.monitorRepo
      ? {
          monitorListPlans: async ({ slug }) => ({ plans: deps.monitorRepo!.listPlans(slug) }),
          monitorSavePlan: async (input, ctx) => {
            coordinatorOnly(ctx,deps.isVerifiedCoordinatorTurn);
            const origin = scope(ctx);
            const targetSlug = projectSlug(input.slug);
            const ownerSlug = origin.startsWith('ws:') ? origin.slice(3) : undefined;
            if (ownerSlug && workstreamScopeId(targetSlug) !== origin) throw new Error('只能管理当前工位的监控计划');
            if (input.kind === 'l2_script' && !resolveMonitorCommand(input.target)) throw new Error('巡检脚本路径无效');
            if (input.kind === 'builtin_email' && !input.target.startsWith('builtin:email')) {
              throw new Error('邮箱巡检目标必须以 builtin:email 开头');
            }
            enforceCoordinatorPolicy(deps.checkCoordinatorPolicy,{scopeId:origin,rule:'action',toolName:'kith_monitor_plan_save',platform:input.platform,rawInput:input},workstreamScopeId(targetSlug),deps.resolveWorkId);
            const plan=deps.monitorRepo!.upsertPlan({ ...input,slug:targetSlug },ownerSlug);
            deps.onPlanChanged?.(targetSlug); return {ok:true,plan};
          },
        }
      : {}),
    ...(deps.subscriptionRepo
      ? {
          monitorListSubscriptions: async ({ targetSlug }) => ({ subscriptions: deps.subscriptionRepo!.listSubscriptions(targetSlug) }),
          monitorSaveSubscription: async (input, ctx) => {
            coordinatorOnly(ctx,deps.isVerifiedCoordinatorTurn);
            const origin = scope(ctx);
            const targetSlug = projectSlug(input.targetSlug);
            const ownerSlug = origin.startsWith('ws:') ? origin.slice(3) : undefined;
            if (ownerSlug && workstreamScopeId(targetSlug) !== origin) throw new Error('只能管理当前工位的事件订阅');
            enforceCoordinatorPolicy(deps.checkCoordinatorPolicy,{scopeId:origin,rule:'action',toolName:'kith_subscription_save',platform:input.platform,rawInput:input},workstreamScopeId(targetSlug),deps.resolveWorkId);
            return { ok: true, subscription: deps.subscriptionRepo!.upsertSubscription({ ...input, targetSlug }, ownerSlug) };
          },
        }
      : {}),
  };
}

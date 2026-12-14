import type {
  DefineToolFn,
  InternalToolHandlers,
  InternalToolSpec,
  UpsertMonitorPlanInput,
} from '../../contracts/ports.js';

export function createMonitoringToolSpecs(handlers: InternalToolHandlers, defineTool: DefineToolFn): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [];
  if (handlers.monitorListPlans) {
    const fn = handlers.monitorListPlans;
    specs.push(
      defineTool(
        'kith_monitor_plan_list',
        'List structured monitoring plans, cursors, consecutive failures, and nextRunAt for a workstream or all workstreams.',
        {
          slug: { type: 'string', optional: true, description: 'Optional workstream slug filter' },
        },
        (p) => fn({ slug: typeof p.slug === 'string' ? p.slug : undefined })
      )
    );
  }
  if (handlers.monitorSavePlan) {
    const fn = handlers.monitorSavePlan;
    specs.push(
      defineTool(
        'kith_monitor_plan_save',
        'Create or update a real persisted monitor plan (returns real planId and nextRunAt). Never claim monitoring is enabled without a planId from this tool.',
        {
          id: { type: 'string', optional: true, description: 'Existing plan ID to update' },
          slug: { type: 'string', min: 1, description: 'Owning workstream slug (e.g. blog-ops)' },
          name: { type: 'string', min: 1, description: 'Plan display name' },
          platform: { type: 'string', min: 1, description: 'Platform key, e.g. csdn, cnblogs, juejin, email' },
          kind: { type: 'enum', values: ['builtin_email', 'l2_script', 'scheduled_task'], description: 'Collector execution kind' },
          target: { type: 'string', min: 1, description: 'Script path (e.g. monitors/blog-csdn-comments.mjs) or builtin:email' },
          eventType: { type: 'string', min: 1, description: 'Emitted event type, e.g. comment.new' },
          intervalSec: { type: 'number', integer: true, min: 30, optional: true, description: 'Polling interval in seconds' },
          priority: { type: 'number', integer: true, min: 0, max: 3, optional: true, description: 'Priority P0 (urgent) to P3 (low)' },
          allowNetwork: { type: 'boolean', optional: true, description: 'Allow outbound network inside L2 sandbox' },
          configJson: { type: 'string', optional: true, description: 'Optional JSON config passed to KITH_MONITOR_CONFIG' },
          status: { type: 'enum', values: ['active', 'paused', 'disabled'], optional: true, description: 'Plan status' },
        },
        (p, ctx) => fn(p as unknown as UpsertMonitorPlanInput, ctx)
      )
    );
  }
  return specs;
}

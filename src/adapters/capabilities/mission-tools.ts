import type { CreateMissionInput, PromoteTempRoleInput, SummonTempWorkerInput } from '../../contracts/mission-types.js';
import type { DefineToolFn, InternalToolHandlers, InternalToolSpec } from '../../contracts/ports.js';

export function createMissionToolSpecs(
  handlers: InternalToolHandlers,
  defineTool: DefineToolFn,
): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [];
  if (handlers.createWorkstream) {
    const create = handlers.createWorkstream;
    specs.push(defineTool(
      'kith_workstream_create',
      'Create a permanent workstream on explicit user request. Defaults to draft. Return persisted settings. Never use to update an existing workstream.',
      {
        slug: { type: 'string', min: 1, max: 64 },
        title: { type: 'string', min: 1, max: 80 },
        goal: { type: 'string', min: 1, max: 3000, description: 'Long-term responsibilities and operating instructions' },
        nextStep: { type: 'string', max: 500, optional: true },
        platforms: { type: 'string_array', optional: true },
        autonomy: { type: 'enum', values: ['manual', 'draft', 'full'], optional: true },
        cadence: { type: 'string', max: 120, optional: true, description: 'Descriptive cadence only' },
        wakeAt: { type: 'string', min: 1, max: 64, optional: true, description: 'One wakeup at an ISO timestamp' },
      },
      (p, ctx) => create(p as Parameters<typeof create>[0], ctx),
    ));
  }
  if (handlers.missionCreate) {
    const fn = handlers.missionCreate;
    specs.push(
      defineTool(
        'kith_mission_create',
        'Decompose a complex goal into a DAG mission of parallel/dependent steps assigned to permanent workstreams ("workstream") or disposable temp specialists ("temp"). Starts immediately unless the user asked for a plan first.',
        {
          title: { type: 'string', min: 1, max: 100, description: 'Mission title' },
          goal: { type: 'string', min: 1, max: 1000, description: 'Overall goal and acceptance criteria' },
          maxRetries: { type: 'number', integer: true, min: 0, max: 2, optional: true },
          steps: {
            type: 'record_array',
            description: 'Steps [{nodeKey, title, objective, workerType: "workstream"|"temp", targetSlug?, tempRole?, acceptanceCriteria?: string[], dependsOn?: string[]}] (1..8 steps)',
          },
        },
        (p, ctx) => fn(p as unknown as CreateMissionInput, ctx),
      ),
    );
  }
  if (handlers.missionStatus) {
    const fn = handlers.missionStatus;
    specs.push(
      defineTool(
        'kith_mission_status',
        'Inspect active/recent collaborative missions, node statuses, deliverables, and temp-worker promotion candidates.',
        {
          missionId: { type: 'string', optional: true, description: 'Specific mission ID, or omit to list missions and temp roles' },
          limit: { type: 'number', integer: true, min: 1, max: 50, optional: true },
        },
        (p) => fn({
          missionId: typeof p.missionId === 'string' ? p.missionId : undefined,
          limit: typeof p.limit === 'number' ? p.limit : undefined,
        }),
      ),
    );
  }
  if (handlers.missionCancel) {
    const fn = handlers.missionCancel;
    specs.push(
      defineTool(
        'kith_mission_cancel',
        'Cancel an active or paused mission and abort any running child tasks.',
        {
          missionId: { type: 'string', min: 1 },
          reason: { type: 'string', optional: true },
        },
        (p, ctx) => fn({
          missionId: String(p.missionId),
          reason: typeof p.reason === 'string' ? p.reason : undefined,
        }, ctx),
      ),
    );
  }
  if (handlers.summonTempWorker) {
    const fn = handlers.summonTempWorker;
    specs.push(
      defineTool(
        'kith_summon_temp_worker',
        'Summon one isolated local helper as a child Task (not a new Plan). Only standalone running tasks, no plan/workstream-step/recursive delegation; sandbox/deliverable-only.',
        {
          title: { type: 'string', min: 1, max: 80 },
          tempRole: { type: 'string', min: 1, max: 48, description: 'Role slug, e.g. repo-evaluator, competitor-analyst' },
          objective: { type: 'string', min: 1, max: 1500 },
        },
        (p, ctx) => fn(p as unknown as SummonTempWorkerInput, ctx),
      ),
    );
  }
  if (handlers.promoteTempRole) {
    const fn = handlers.promoteTempRole;
    specs.push(
      defineTool(
        'kith_promote_temp_role',
        'Promote a repeatedly proven temp specialist role into a permanent workstream initialized strictly in draft autonomy.',
        {
          roleSlug: { type: 'string', min: 1, max: 48 },
          title: { type: 'string', min: 1, max: 80 },
          targetSlug: { type: 'string', min: 1, max: 48, optional: true },
          goal: { type: 'string', min: 1, max: 800 },
          nextStep: { type: 'string', max: 240, optional: true },
          cadence: { type: 'string', max: 120, optional: true },
          platforms: { type: 'string_array', optional: true },
          sop: { type: 'string', max: 2000, optional: true },
        },
        (p, ctx) => fn(p as unknown as PromoteTempRoleInput, ctx),
      ),
    );
  }
  return specs;
}

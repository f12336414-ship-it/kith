import type {
  DefineToolFn,
  InternalToolHandlers,
  InternalToolSpec,
  UpsertDiscoveryResearchInput,
} from '../../contracts/ports.js';
import type { DiscoveryStatus } from '../../contracts/discovery-types.js';

const STATUS_VALUES = ['candidate', 'researching', 'ready', 'shared', 'archived', 'dismissed'] as const;

export function createDiscoveryToolSpecs(handlers: InternalToolHandlers, defineTool: DefineToolFn): InternalToolSpec[] {
  const specs: InternalToolSpec[] = [];
  if (handlers.discoveryList) {
    const fn = handlers.discoveryList;
    specs.push(
      defineTool(
        'kith_discovery_list',
        'List candidate and researched items in Kith Discovery Library.',
        {
          status: { type: 'enum', values: STATUS_VALUES, optional: true, description: 'Filter by status' },
          limit: { type: 'number', integer: true, min: 1, max: 100, optional: true },
        },
        (p) => fn({
          status: typeof p.status === 'string' ? p.status as DiscoveryStatus : undefined,
          limit: typeof p.limit === 'number' ? p.limit : undefined,
        }),
      ),
    );
  }
  if (handlers.discoverySave) {
    const fn = handlers.discoverySave;
    specs.push(
      defineTool(
        'kith_discovery_save',
        'Update structured verification facts, author claims, Kith take, and readiness for a discovery record inside ws:discovery.',
        {
          discoveryId: { type: 'string', min: 1 },
          title: { type: 'string', optional: true },
          summary: { type: 'string', optional: true },
          facts: { type: 'string_array', optional: true },
          claims: { type: 'string_array', optional: true },
          kithTake: { type: 'string', optional: true },
          openQuestions: { type: 'string_array', optional: true },
          topics: { type: 'string_array', optional: true },
          score: { type: 'number', optional: true },
          status: { type: 'enum', values: STATUS_VALUES, optional: true },
          shareEligible: { type: 'boolean', optional: true },
          creationEligible: { type: 'boolean', optional: true },
          bumpRevision: { type: 'boolean', optional: true },
        },
        (p, ctx) => fn(p as unknown as UpsertDiscoveryResearchInput, ctx),
      ),
    );
  }
  return specs;
}

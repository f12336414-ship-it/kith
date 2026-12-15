import type { InternalToolHandlers, ToolExecutionContext } from '../contracts/ports.js';
import type { DiscoveryRepo } from '../contracts/discovery-types.js';
import { workstreamScopeId } from '../contracts/context-types.js';
import { projectSlug } from '../kernel/project-slug.js';

export function createDiscoveryToolHandlers(
  discoveryRepo: DiscoveryRepo,
  resolveScope: (ctx?: ToolExecutionContext) => string,
): Pick<InternalToolHandlers, 'discoveryList' | 'discoverySave'> {
  return {
    discoveryList: async ({ status, limit }) => ({
      items: discoveryRepo.listDiscoveries({ status, limit }),
    }),
    discoverySave: async (input, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task') throw new Error('Task required');
      const origin = resolveScope(ctx);
      if (origin !== workstreamScopeId(projectSlug('discovery'))) {
        throw new Error('仅探索工位 ws:discovery 可写入发现研究记录');
      }
      const discovery = discoveryRepo.upsertResearch(input);
      return { ok: Boolean(discovery), discovery };
    },
  };
}

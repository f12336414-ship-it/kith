import type { InternalToolHandlers, ToolExecutionContext } from '../contracts/ports.js';
import type { DiscoveryRepo } from '../contracts/discovery-repo.js';
import { workstreamScopeId } from '../contracts/context-types.js';
import { projectSlug } from '../kernel/project-slug.js';

export function createDiscoveryToolHandlers(
  discoveryRepo: DiscoveryRepo,
  resolveScope: (ctx?: ToolExecutionContext) => string,
  applyFeedback?: InternalToolHandlers['discoveryFeedback'],
): Pick<InternalToolHandlers, 'discoveryList' | 'discoveryDetail' | 'discoverySave' | 'discoveryFeedback'> {
  return {
    discoveryList: async ({ status, limit }) => ({
      items: discoveryRepo.listDiscoveries({ status, limit }),
    }),
    discoveryDetail: async ({ discoveryId }) => discoveryRepo.getDiscovery(discoveryId),
    discoverySave: async (input, ctx) => {
      if (!ctx?.taskId || ctx.lane !== 'task') throw new Error('Task required');
      const origin = resolveScope(ctx);
      if (origin !== workstreamScopeId(projectSlug('discovery'))) {
        throw new Error('仅探索工位 ws:discovery 可写入发现研究记录');
      }
      const discovery = discoveryRepo.upsertResearch(input);
      return { ok: Boolean(discovery), discovery };
    },
    ...(applyFeedback
      ? {
          // Model/MCP tool invocations must NEVER forge human 'user' feedback scope; force 'kith'.
          discoveryFeedback: (input, ctx) => applyFeedback({ ...input, scope: 'kith' }, ctx),
        }
      : {}),
  };
}

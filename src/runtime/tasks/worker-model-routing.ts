import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { ModelCatalog, ModelChoice, ModelPin } from '../../contracts/model-types.js';
import { workerMatchesRequirements, type WorkerRepo, type WorkerRoutingRequirements } from '../../contracts/worker-types.js';

type ResolvePin = (scope:string, payload:Record<string,unknown>, once?:ModelChoice)=>ModelPin;

/** An owner may explicitly offer a worker's model for otherwise-unassigned
 * tasks. Pin the real connection/version during normal task admission, never
 * alter an already issued pin or replace an explicit goal/one-time routing. */
export function pinTaskForWorkerPool(
  catalog:ModelCatalog, workers:Pick<WorkerRepo,'list'|'openRuns'>, resolve:ResolvePin,
  scope:string,payload:Record<string,unknown>,once?:ModelChoice,requirements?:WorkerRoutingRequirements,canOffer?: (connectionId:string)=>boolean,
):ModelPin {
  const slug=parseWorkstreamScopeSlug(scope);
  if (once || (slug && Object.hasOwn(catalog.workstreams,slug) && catalog.workstreams[slug].task) || !requirements) return resolve(scope,payload,once);
  const offered=workers.list().filter(w=>w.offerModel===true&&w.model&&(!canOffer||canOffer(w.model.connectionId))&&workerMatchesRequirements(w,requirements))
    .map(w=>({w,used:workers.openRuns(w.id).length}))
    .sort((a,b)=>Number(b.used<b.w.maxConcurrency)-Number(a.used<a.w.maxConcurrency) ||
      Number(b.w.mode!=='general')-Number(a.w.mode!=='general') || a.used-b.used || a.w.id.localeCompare(b.w.id));
  for(const {w} of offered){
    // The existing ModelService still checks actual connection version, model,
    // browser profile and available configuration; invalid offers cannot widen those checks.
    let pin:ModelPin;
    try {pin=resolve(scope,payload,w.model!);} catch {continue;}
    if(pin.requiresBrowser&&pin.builtInOnly)continue; // API-only mounts cannot furnish a browser MCP.
    return {...pin,source:'worker'};
  }
  return resolve(scope,payload);
}

import type { EventBusPort } from '../contracts/events.js';
import type { ArchivePort, MaintenancePort } from '../contracts/repo-ports.js';
import type { DiscoveryService } from './discovery-service.js';
import type { ProactiveEngine } from './proactive.js';
import type { WorkstreamRuntime } from './workstreams/workstream-runtime.js';

export type DiscoveryStageName = 'collect' | 'research' | 'share' | 'create';

export function createDiscoveryTickRunner(
  discovery: Pick<DiscoveryService, 'collectDueSources' | 'dispatchAutoResearchRound' | 'deliverSelectedShares' | 'dispatchAutoCreationHandoffs'>,
  isStopped?: () => boolean,
): () => Promise<Record<DiscoveryStageName, 'ok' | 'error' | 'skipped'>> {
  const inFlight = new Set<DiscoveryStageName>();
  const runStage = async (
    stage: DiscoveryStageName,
    fn: () => unknown,
  ): Promise<'ok' | 'error' | 'skipped'> => {
    if (isStopped?.() || inFlight.has(stage)) return 'skipped';
    inFlight.add(stage);
    try {
      await fn();
      return 'ok';
    } catch {
      console.warn(`[kith] Discovery stage "${stage}" deferred`);
      return 'error';
    } finally {
      inFlight.delete(stage);
    }
  };
  return async () => {
    const collect = await runStage('collect', () => discovery.collectDueSources());
    const research = await runStage('research', () => discovery.dispatchAutoResearchRound());
    const share = await runStage('share', () => discovery.deliverSelectedShares());
    const create = await runStage('create', () => discovery.dispatchAutoCreationHandoffs());
    return { collect, research, share, create };
  };
}

export function startBackgroundJobs(
  bus: EventBusPort,
  proactive: ProactiveEngine,
  runtime: WorkstreamRuntime,
  storage: { maintenance: MaintenancePort; archive: ArchivePort },
  discovery?: DiscoveryService,
  isStopped?: () => boolean,
) {
  const check = () => void proactive.checkTransitionWindow().catch(() => console.warn('[kith] Wakeup deferred'));
  const subscriptions = [
    bus.on('chat.done', (ev) => proactive.onChatTurnFinished(ev.content)),
    bus.on('task.completed', check),
  ];
  const runDiscoveryTick = discovery ? createDiscoveryTickRunner(discovery, isStopped) : undefined;
  const runMaint = () => {
    try {
      storage.maintenance.runMaintenance();
      storage.archive.archiveOlderThan(90);
    } catch { console.warn('[kith] Maintenance deferred'); }
  };
  const initialMaint = setTimeout(runMaint, 15_000);
  const maintenance = setInterval(runMaint, 12 * 60 * 60 * 1000);
  const ticks = setInterval(() => {
    check();
    void runtime.tickMonitors().catch(() => console.warn('[kith] Monitor tick deferred'));
    if (runDiscoveryTick) void runDiscoveryTick();
  }, 60_000);
  initialMaint.unref();
  maintenance.unref();
  ticks.unref();
  return () => {
    clearTimeout(initialMaint);
    clearInterval(maintenance);
    clearInterval(ticks);
    for (const unsub of subscriptions) unsub();
  };
}

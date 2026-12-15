import type { EventBusPort } from '../contracts/events.js';
import type { ArchivePort, MaintenancePort } from '../contracts/repo-ports.js';
import type { DiscoveryService } from './discovery-service.js';
import type { ProactiveEngine } from './proactive.js';
import type { WorkstreamRuntime } from './workstream-runtime.js';

export function startBackgroundJobs(bus: EventBusPort, proactive: ProactiveEngine, runtime: WorkstreamRuntime,
  storage: { maintenance: MaintenancePort; archive: ArchivePort }, discovery?: DiscoveryService) {
  const check = () => void proactive.checkTransitionWindow().catch(() => console.warn('[kith] Wakeup deferred'));
  const subscriptions = [
    bus.on('chat.done', ev => proactive.onChatTurnFinished(ev.content)),
    bus.on('task.completed', ({ receipt, rawOutput }) => {
      check();
      discovery?.onTaskCompleted(receipt, rawOutput);
    }),
  ];
  const maintenance = setInterval(() => {
    try {
      storage.maintenance.runMaintenance();
      storage.archive.archiveOlderThan(90);
    } catch { console.warn('[kith] Maintenance deferred'); }
  }, 12 * 60 * 60 * 1000);
  const ticks = setInterval(() => {
    check();
    void runtime.tickMonitors().catch(() => console.warn('[kith] Monitor tick deferred'));
    void discovery?.collectDueSources()
      .then(() => discovery?.deliverSelectedShares())
      .then(() => discovery?.dispatchAutoCreationHandoffs())
      .catch(() => console.warn('[kith] Discovery collect deferred'));
  }, 60_000);
  maintenance.unref();
  ticks.unref();
  return () => {
    clearInterval(maintenance);
    clearInterval(ticks);
    for (const unsub of subscriptions) unsub();
  };
}

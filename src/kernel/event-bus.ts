import type { EventBusPort, EventListener, KithEventMap, KithEventName } from '../contracts/events.js';

export class EventBus implements EventBusPort {
  private readonly listeners = new Map<KithEventName, Set<(payload: unknown) => void>>();

  emit<K extends KithEventName>(event: K, payload: KithEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch {
        // Isolate subscriber failures so one listener never breaks core execution.
      }
    }
  }

  on<K extends KithEventName>(event: K, listener: EventListener<K>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set.delete(wrapped);
    };
  }
}

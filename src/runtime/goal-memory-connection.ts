import type {MemoryServiceClientPort} from '../contracts/memory-service-ports.js';

/** The persistent dataset identity is separate from one live transport generation. */
export interface GoalMemoryConnection {
  identity:string;sourceId:string;client:MemoryServiceClientPort;signal?:AbortSignal;
}
export function goalMemoryConnectionCurrent(read:()=>GoalMemoryConnection|null,c:GoalMemoryConnection):boolean{
  const active=read();
  return !c.signal?.aborted&&!!active&&active.identity===c.identity&&active.sourceId===c.sourceId&&active.client===c.client&&active.signal===c.signal;
}
export function goalMemorySignal(c:GoalMemoryConnection,external?:AbortSignal):AbortSignal|undefined{
  return c.signal&&external?AbortSignal.any([c.signal,external]):c.signal??external;
}

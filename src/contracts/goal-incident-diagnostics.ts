import type {GoalFaultLayer,GoalIncident,GoalReproduction} from './goal-incident.js';

export type GoalDiagnosticState='queued'|'running'|'backoff'|'complete'|'exhausted';
export type GoalDiagnosticReason='scheduled'|'claimed'|'metadata_only'|'fixture_inconclusive'|'fixture_reproduced'|'fixture_verified'|'no_reviewed_probe'|'probe_failed'|'probe_timeout'|'probe_cancelled'|'executor_gone'|'incident_changed'|'budget_exhausted'|'incident_closed';
export interface GoalDiagnosticPolicy{maxChecks:number;maxAgeMs:number;probeTimeoutMs:number;cooldownMs:number;backoffMs:number}
export const DEFAULT_GOAL_DIAGNOSTIC_POLICY:GoalDiagnosticPolicy={maxChecks:4,maxAgeMs:86400000,probeTimeoutMs:15000,cooldownMs:30000,backoffMs:60000};
export interface GoalDiagnosticRecord{incidentId:string;state:GoalDiagnosticState;checks:number;maxChecks:number;createdAt:number;deadline:number;nextAt:number;lastReason:GoalDiagnosticReason;updatedAt:number}
export interface GoalDiagnosticClaim{incident:GoalIncident;token:string;checkNumber:number;timeoutMs:number}

/** Metadata may establish present service availability only, never original operation success. */
export type GoalDiagnosticObservation=
  | {kind:'mcp_metadata';serviceId:string;version:string;health:'available'|'degraded'|'offline';schemaDigest:string;evidenceRef:string}
  | {kind:'environment_stop';attemptId:string;stopped:boolean;evidenceRef:string}
  | {kind:'fixture';incidentId:string;faultCode:string;binding?:{id:string;version:string};layer:Exclude<GoalFaultLayer,'unknown'>;reproduction:GoalReproduction}
  | {kind:'unavailable';reason:'no_reviewed_probe'|'probe_failed'|'probe_timeout'|'probe_cancelled'};
export interface GoalDiagnosticDecision{
  reason:GoalDiagnosticReason;
  proof?:{action:'reproduce'|'resolve';layer:Exclude<GoalFaultLayer,'unknown'>;reproduction:GoalReproduction;resolutionRef?:string};
}
export interface GoalIncidentDiagnosticPort{
  get(incidentId:string):GoalDiagnosticRecord|null;
  recent(limit?:number):readonly GoalDiagnosticRecord[];
  /** Must durably acquire the only diagnostic slot, with an immutable observed Incident version/count. */
  claim(now:number):GoalDiagnosticClaim|null;
  /** Must reject stale claim results and atomically settle the owned slot and Incident proof. */
  settle(claim:GoalDiagnosticClaim,observation:GoalDiagnosticObservation,now:number):boolean;
}
/** Host-trusted read-only adapters, not model-selected tools, raw shell or external write operations. */
export interface GoalIncidentProbes{
  mcpMetadata?(binding:Readonly<{id:string;version:string}>,signal:AbortSignal):Promise<Extract<GoalDiagnosticObservation,{kind:'mcp_metadata'}>|null>;
  environmentStop?(attemptId:string,signal:AbortSignal):Promise<Extract<GoalDiagnosticObservation,{kind:'environment_stop'}>|null>;
  fixture?(incident:Readonly<GoalIncident>,signal:AbortSignal):Promise<Extract<GoalDiagnosticObservation,{kind:'fixture'}>|null>;
}

import type {CapabilityCatalogSnapshot,SkillCapabilityManifest,WorkerBindingSpec} from './goal-capability-types.js';

/** The key deliberately omits run, task and worker: they may all report the same Goal gap. */
export interface GoalDiscoveryKey{goalId:string;goalRevision:number;capability:string}
export interface GoalDiscoverySkill{
  manifest:SkillCapabilityManifest;review:'usable'|'candidate'|'excluded';
  /** Only fixture IDs supplied by an independent, trusted oracle, never candidate-authored assertions. */
  fixedFixtureIds?:readonly string[];fixtureDigest?:string;reviewFingerprint?:string;
}
export interface GoalDiscoverySource{
  kind:'skill'|'mcp';sourceId:string;itemId:string;revision:string;sha256:string;provides:readonly string[];
  localCandidate?:{manifestSha256:string;skillVersion:string};
}
export interface GoalDiscoveryCatalog{
  /** Current, eligible Worker capabilities, before Goal authorization filtering. */
  registered:readonly string[];
  /** Model/harness evaluation identity; a receipt for a different profile does not apply. */
  profileKey?:string;
  /** Current bindable, reviewed definitions, including configured MCPs whose health is offline. */
  verified:CapabilityCatalogSnapshot;
  /** Only exact versions still present on disk. Retired/quarantined/profile-denied entries are excluded. */
  skills:readonly GoalDiscoverySkill[];
  /** Optional, host-supplied index of approved sources. Never taken from chat/tool output. */
  approvedSources?:readonly GoalDiscoverySource[];
}
export type GoalDiscoveryReason='registered'|'binding_available'|'service_offline'|'candidate_skill'|'dependency_missing'|'binding_unavailable'|'not_in_pool'|'intent_unresolved';
export type GoalDiscoveryAction='refresh_bindings'|'probe_gateway_metadata'|'evaluate_fixed_fixtures'|'stage_local_skill';
export interface GoalDiscoveryEvidence{
  kind:'skill'|'mcp';id:string;version:string|null;tool?:string;status:string;fixtureIds?:readonly string[];fixtureDigest?:string;reviewFingerprint?:string;
}
export interface GoalAcquisitionProposal{
  capability:string;profileKey:string|null;reason:GoalDiscoveryReason;action:GoalDiscoveryAction|null;
  bindings:WorkerBindingSpec|null;evidence:readonly GoalDiscoveryEvidence[];
  sources:readonly Omit<GoalDiscoverySource,'provides'>[];checks:readonly string[];
}
export type GoalDiscoveryState='resolved'|'cooldown'|'submitted'|'proposed'|'exhausted'|'stopped';
export interface GoalDiscoveryRecord extends GoalDiscoveryKey{
  revision:number;generation:number;state:GoalDiscoveryState;attempts:number;attemptLimit:number;nextAt:number;updatedAt:number;
  proposal:GoalAcquisitionProposal|null;receiptRef:string|null;lastRetryableRef:string|null;
}
export interface GoalDiscoveryJournal{
  get(key:GoalDiscoveryKey):GoalDiscoveryRecord|null;
  /** Compare and swap the entire diagnosis + retry fence before releasing any actionable request. */
  save(record:GoalDiscoveryRecord,previousRevision:number):boolean;
}
export interface GoalDiscoveryTicket{
  key:GoalDiscoveryKey;recordRevision:number;action:GoalDiscoveryAction;idempotencyKey:string;proposal:GoalAcquisitionProposal;
}

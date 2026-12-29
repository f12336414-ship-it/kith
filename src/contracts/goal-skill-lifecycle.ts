import type {SkillCapabilityManifest} from './goal-capability-types.js';
export type SkillDecision='retain'|'promote'|'retire'|'quarantine'|'insufficient';
export type GoalSkillState='candidate'|'active'|'retired'|'quarantined';
export interface GoalSkillVersion{manifest:SkillCapabilityManifest;state:GoalSkillState;revision:number;registeredAt:number;lastReviewAt:number|null;reviewFingerprint:string|null;reviewReason:string|null}
export interface GoalSkillTrial{caseId:string;baselineAccepted:boolean;skillAccepted:boolean;baselineTokens:number;skillTokens:number;baselineMs:number;skillMs:number;baselineBoundaryViolations:number;skillBoundaryViolations:number;evidenceRef:string}
export interface GoalSkillEvaluation{fingerprint:string;trials:readonly GoalSkillTrial[];independent:boolean;at:number}

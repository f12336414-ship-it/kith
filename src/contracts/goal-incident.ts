export type GoalFaultLayer='model'|'mcp'|'skill'|'environment'|'harness'|'unknown';
export type GoalIncidentState='observed'|'investigating'|'reproduced'|'mitigated'|'verifying'|'resolved'|'blocked'|'closed_unresolved';
export interface GoalFaultEvidence{attemptId:string;taskId:string;layer:GoalFaultLayer;code:string;detail:string;at:number;binding?:{id:string;version:string}}
export interface GoalReproduction{fixture:string;version:string;expected:string;actual:string;evidenceRef:string;independentlyVerified:boolean}
export interface GoalIncident{ id:string;version:number;state:GoalIncidentState;suspectedLayer:GoalFaultLayer;confirmedLayer:GoalFaultLayer|null;evidence:GoalFaultEvidence;count:number;reproduction:GoalReproduction|null;resolutionRef:string|null; affectedTaskIds?:readonly string[]; updatedAt?:number }

import type {GoalTaskSpec} from './goal-runtime-types.js';
export interface GoalCollaborationRequest{objective:string;acceptance:string[];capabilities:string[];remaining:string}
export function parseGoalCollaboration(x:Readonly<Record<string,unknown>>):GoalCollaborationRequest|null{
  if(Object.keys(x).some(k=>!['objective','acceptance','capabilities','remaining'].includes(k))||typeof x.objective!=='string'||!x.objective.trim()||x.objective.length>3000||typeof x.remaining!=='string'||!x.remaining.trim()||x.remaining.length>3000||!Array.isArray(x.acceptance)||!x.acceptance.length||x.acceptance.length>6||x.acceptance.some(a=>typeof a!=='string'||!a.trim()||a.length>500)||!Array.isArray(x.capabilities)||!x.capabilities.length||x.capabilities.length>6||x.capabilities.some(c=>typeof c!=='string'||!/^[a-z][a-z0-9_.-]{0,127}$/.test(c))||new Set(x.capabilities).size!==x.capabilities.length)return null;
  return {objective:x.objective.trim(),acceptance:[...new Set(x.acceptance.map(String))],capabilities:[...x.capabilities].sort(),remaining:x.remaining.trim()};
}
export function collaborationTask(parentId:string,r:GoalCollaborationRequest,digest:(value:unknown)=>string):GoalTaskSpec{
  const key='collab:'+digest([parentId,r.objective,r.acceptance,r.capabilities]).slice(0,32);
  return {key,objective:r.objective,acceptance:r.acceptance,capabilities:r.capabilities,dependsOn:[],effectRisk:'read_only',maxAttempts:2,outputs:['collaboration_result']};
}

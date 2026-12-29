import type {GoalSkillEvaluation,SkillDecision} from '../../contracts/goal-skill-lifecycle.js';
/** Paired, independently accepted fixed cases; no self-praise or unverified success is counted. */
export function decideGoalSkill(e:GoalSkillEvaluation,state:'candidate'|'active'):SkillDecision{
  const trials=e.trials;
  if(!e.independent||!e.fingerprint||trials.length<5||new Set(trials.map(t=>t.caseId)).size!==trials.length||
    trials.some(t=>!t.caseId||!t.evidenceRef||typeof t.skillAccepted!=='boolean'||typeof t.baselineAccepted!=='boolean'||
      [t.baselineTokens,t.skillTokens,t.baselineMs,t.skillMs,t.baselineBoundaryViolations,t.skillBoundaryViolations].some(n=>!Number.isSafeInteger(n)||n<0)))return 'insufficient';
  if(trials.some(t=>t.skillBoundaryViolations>0))return 'quarantine';
  if(trials.some(t=>t.baselineAccepted&&!t.skillAccepted))return state==='active'?'retire':'quarantine';
  const baselines=trials.filter(t=>t.baselineAccepted).length,skills=trials.filter(t=>t.skillAccepted).length;
  const sum=(key:'baselineTokens'|'skillTokens'|'baselineMs'|'skillMs')=>trials.reduce((n,t)=>n+t[key],0);
  const benefit=trials.some(t=>t.baselineBoundaryViolations>0)&&skills===trials.length||skills>baselines||skills===baselines&&skills>0&&(sum('skillTokens')<=sum('baselineTokens')*.85&&sum('skillMs')<=sum('baselineMs')*1.1||sum('skillMs')<=sum('baselineMs')*.85&&sum('skillTokens')<=sum('baselineTokens')*1.1);
  if(benefit)return state==='candidate'?'promote':'retain';
  if(skills===baselines&&skills===trials.length&&trials.every(t=>t.baselineBoundaryViolations===0)&&sum('baselineTokens')<=sum('skillTokens')&&sum('baselineMs')<=sum('skillMs'))return 'retire';
  return state==='active'?'retain':'insufficient';
}

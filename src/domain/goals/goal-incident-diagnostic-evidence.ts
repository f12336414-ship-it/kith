import type {GoalDiagnosticDecision,GoalDiagnosticObservation} from '../../contracts/goal-incident-diagnostics.js';
import type {GoalIncident,GoalReproduction} from '../../contracts/goal-incident.js';

const text=(x:unknown,max=2000):x is string=>typeof x==='string'&&!!x.trim()&&x.length<=max;
const exactBinding=(a:GoalIncident['evidence']['binding'],b:GoalIncident['evidence']['binding'])=>
  !a&&!b||!!a&&!!b&&a.id===b.id&&a.version===b.version;
function validFixture(r:GoalReproduction){
  return !!r&&r.independentlyVerified===true&&[r.fixture,r.version,r.expected,r.actual,r.evidenceRef].every(v=>text(v));
}
/** No diagnostic decision has authority to complete, replay or settle the affected Task. */
export function decideGoalIncidentDiagnostic(i:GoalIncident,o:GoalDiagnosticObservation):GoalDiagnosticDecision{
  if(o.kind==='unavailable')return {reason:o.reason};
  if(o.kind==='mcp_metadata'){
    const exact=i.evidence.binding?.id===o.serviceId&&i.evidence.binding.version===o.version&&/^[a-f0-9]{64}$/.test(o.schemaDigest)&&text(o.evidenceRef);
    return {reason:exact?'metadata_only':'fixture_inconclusive'};
  }
  if(o.kind==='environment_stop')return {reason:o.attemptId===i.evidence.attemptId&&typeof o.stopped==='boolean'&&text(o.evidenceRef)?'metadata_only':'fixture_inconclusive'};
  const r=o.reproduction,prior=i.reproduction;
  if(o.kind!=='fixture'||o.incidentId!==i.id||o.faultCode!==i.evidence.code||!exactBinding(o.binding,i.evidence.binding)||!validFixture(r)||
    !['model','mcp','skill','environment','harness'].includes(o.layer))return {reason:'fixture_inconclusive'};
  if(r.actual!==r.expected){
    if(prior||i.confirmedLayer)return {reason:'fixture_inconclusive'};
    return {reason:'fixture_reproduced',proof:{action:'reproduce',layer:o.layer,reproduction:r}};
  }
  // Same independently reproduced test, same expected value, distinct evidence. Recovered service
  // availability, a different successful test or the original failure repeated is insufficient.
  if(!prior?.independentlyVerified||prior.actual===prior.expected||i.confirmedLayer!==o.layer||prior.fixture!==r.fixture||
    prior.expected!==r.expected||prior.evidenceRef===r.evidenceRef)return {reason:'fixture_inconclusive'};
  return {reason:'fixture_verified',proof:{action:'resolve',layer:o.layer,reproduction:r,resolutionRef:r.evidenceRef}};
}

import {createHash} from 'node:crypto';
import {getAttempt} from '../adapters/storage/sqlite-goal-rows.js';
import type {SqliteGoalIncidents} from '../adapters/storage/sqlite-goal-incidents.js';
import {SqliteGoalIncidentDiagnostics} from '../adapters/storage/sqlite-goal-incident-diagnostics.js';
import type {GoalMcpPoolEntry} from '../adapters/capabilities/goal-mcp-pool.js';
import {decideGoalIncidentDiagnostic} from '../domain/goals/goal-incident-diagnostic-evidence.js';
import {GoalIncidentDiagnostics} from '../runtime/goal-incident-diagnostics.js';
const digest=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export function createGoalDiagnosticDriver(d:{db:ConstructorParameters<typeof SqliteGoalIncidentDiagnostics>[0];incidents:SqliteGoalIncidents;sanitize(s:string):string;now():number;
  refreshMetadata?():Promise<boolean>;mcpPool?():readonly GoalMcpPoolEntry[]}){
  const journal=new SqliteGoalIncidentDiagnostics(d.db,d.incidents,d.sanitize,decideGoalIncidentDiagnostic);
  const driver=new GoalIncidentDiagnostics(journal,{
    mcpMetadata:async(binding,signal)=>{
      signal.throwIfAborted();
      if(!d.refreshMetadata||!await d.refreshMetadata())return null;
      signal.throwIfAborted();
      const entry=d.mcpPool?.().find(e=>e.manifest.id===binding.id&&e.manifest.version===binding.version);
      // Offline declarations aren't a real remote schema observation. No raw tool call, replay or mutation.
      if(!entry||entry.manifest.health!=='available'||!entry.tools.length)return null;
      const schemaDigest=digest(entry.tools.map(t=>[t.name,t.inputSchema]));
      return {kind:'mcp_metadata',serviceId:binding.id,version:binding.version,health:entry.manifest.health,schemaDigest,evidenceRef:'fresh-gateway-metadata:'+digest([binding,schemaDigest,d.now()])};
    },
    environmentStop:async(attemptId,signal)=>{
      signal.throwIfAborted();
      const attempt=getAttempt(d.db,attemptId);
      if(!attempt)return null;
      return {kind:'environment_stop',attemptId,stopped:!!attempt.stopEvidence,evidenceRef:'durable-attempt-stop:'+digest([attempt.id,attempt.state,attempt.stopEvidence])};
    }
  },d.now);
  // No fixture is registered here: confirming a layer requires a separately reviewed real reproduction.
  return {kick:(idle:boolean)=>driver.kick(idle),close:()=>driver.close(),
    status:(id:string)=>journal.get(id),issueDraft:(id:string)=>d.incidents.frameworkIssueDraft(id)};
}

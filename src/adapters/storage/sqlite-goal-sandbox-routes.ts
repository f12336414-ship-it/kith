import type {DatabaseSync} from 'node:sqlite';
import type {GoalSandboxOwnerRef,GoalSandboxOwnerRoute,GoalSandboxPlacementProof,GoalSandboxProfileRef,GoalSandboxRouteJournal} from '../../contracts/goal-sandbox-backend.js';

const proofPart=/^[a-zA-Z0-9_.:-]{1,256}$/;
function row(r:Record<string,unknown>):GoalSandboxOwnerRoute{
  return {owner:{scope:r.owner_scope as GoalSandboxOwnerRef['scope'],id:String(r.owner_id)},ref:{backendId:String(r.backend_id),profileId:String(r.profile_id)},state:r.state as GoalSandboxOwnerRoute['state'],
    placement:typeof r.instance_id==='string'&&typeof r.proof_revision==='string'?{instanceId:r.instance_id,proofRevision:r.proof_revision}:null,
    enforcementVerified:r.enforcement_verified===1,executionStopped:r.execution_stopped===1||r.state==='stopped'};
}
/** Ownership routing persists across process/backend configuration changes; launch settings never enter this table. */
export class SqliteGoalSandboxRoutes implements GoalSandboxRouteJournal{
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_sandbox_owner_routes(
      owner_scope TEXT NOT NULL CHECK(owner_scope IN('attempt','auxiliary')),
      owner_id TEXT NOT NULL,backend_id TEXT NOT NULL,profile_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('active','stopped')),instance_id TEXT,proof_revision TEXT,
      enforcement_verified INTEGER NOT NULL DEFAULT 0 CHECK(enforcement_verified IN(0,1)),
      execution_stopped INTEGER NOT NULL DEFAULT 0 CHECK(execution_stopped IN(0,1)),
      CHECK((instance_id IS NULL)=(proof_revision IS NULL)),CHECK(enforcement_verified=0 OR instance_id IS NOT NULL),
      PRIMARY KEY(owner_scope,owner_id))`);
    const columns=new Set(db.prepare('PRAGMA table_info(goal_sandbox_owner_routes)').all().map(r=>String(r.name)));
    if(!columns.has('instance_id'))db.exec('ALTER TABLE goal_sandbox_owner_routes ADD COLUMN instance_id TEXT');
    if(!columns.has('proof_revision'))db.exec('ALTER TABLE goal_sandbox_owner_routes ADD COLUMN proof_revision TEXT');
    if(!columns.has('enforcement_verified'))db.exec('ALTER TABLE goal_sandbox_owner_routes ADD COLUMN enforcement_verified INTEGER NOT NULL DEFAULT 0 CHECK(enforcement_verified IN(0,1))');
    if(!columns.has('execution_stopped'))db.exec('ALTER TABLE goal_sandbox_owner_routes ADD COLUMN execution_stopped INTEGER NOT NULL DEFAULT 0 CHECK(execution_stopped IN(0,1))');
    db.exec('CREATE INDEX IF NOT EXISTS idx_goal_sandbox_active_owners ON goal_sandbox_owner_routes(state,owner_scope,owner_id)');
  }
  get(o:GoalSandboxOwnerRef):GoalSandboxOwnerRoute|null{
    const r=this.db.prepare('SELECT * FROM goal_sandbox_owner_routes WHERE owner_scope=? AND owner_id=?').get(o.scope,o.id);
    return r?row(r):null;
  }
  pin(o:GoalSandboxOwnerRef,r:GoalSandboxProfileRef,p:GoalSandboxPlacementProof){
    if(!['attempt','auxiliary'].includes(o.scope)||typeof o.id!=='string'||!o.id.trim()||o.id.length>256||!/^[a-z][a-z0-9_.-]{0,63}$/.test(r.backendId)||!/^[a-f0-9]{64}$/.test(r.profileId)||
      !p||typeof p.instanceId!=='string'||typeof p.proofRevision!=='string'||!proofPart.test(p.instanceId)||!proofPart.test(p.proofRevision))return false;
    // One launch admission per durable owner. Recovery may retry cleanup, never reopen the same Attempt/slot.
    return this.db.prepare("INSERT INTO goal_sandbox_owner_routes(owner_scope,owner_id,backend_id,profile_id,state,instance_id,proof_revision) VALUES(?,?,?,?,'active',?,?) ON CONFLICT(owner_scope,owner_id) DO NOTHING").run(o.scope,o.id,r.backendId,r.profileId,p.instanceId,p.proofRevision).changes===1;
  }
  markEnforced(o:GoalSandboxOwnerRef,r:GoalSandboxProfileRef,p:GoalSandboxPlacementProof){
    return this.db.prepare("UPDATE goal_sandbox_owner_routes SET enforcement_verified=1 WHERE owner_scope=? AND owner_id=? AND backend_id=? AND profile_id=? AND state='active' AND instance_id=? AND proof_revision=? AND enforcement_verified=0 AND execution_stopped=0").run(o.scope,o.id,r.backendId,r.profileId,p.instanceId,p.proofRevision).changes===1;
  }
  confirmExecutionStopped(route:GoalSandboxOwnerRoute,cleanupPending:boolean){
    const {owner:o,ref:r,placement:p}=route;
    // Never resurrect a stopped route or transfer proof to another daemon/profile. CAS includes the
    // exact enforcement/stop observation to fence a stale recovery against a concurrent transition.
    return route.state==='active'&&this.db.prepare(`UPDATE goal_sandbox_owner_routes SET state=?,execution_stopped=1
      WHERE owner_scope=? AND owner_id=? AND backend_id=? AND profile_id=? AND state='active'
      AND instance_id IS ? AND proof_revision IS ? AND enforcement_verified=? AND execution_stopped=?`).run(cleanupPending?'active':'stopped',
      o.scope,o.id,r.backendId,r.profileId,p?.instanceId??null,p?.proofRevision??null,Number(route.enforcementVerified),Number(route.executionStopped)).changes===1;
  }
  activeCandidates(after:GoalSandboxOwnerRef|null,limit:number){
    if(!Number.isSafeInteger(limit)||limit<1||limit>128)throw Error('Invalid sandbox recovery limit');
    return (after?this.db.prepare("SELECT * FROM goal_sandbox_owner_routes WHERE state='active' AND (owner_scope>? OR (owner_scope=? AND owner_id>?)) ORDER BY owner_scope,owner_id LIMIT ?").all(after.scope,after.scope,after.id,limit):
      this.db.prepare("SELECT * FROM goal_sandbox_owner_routes WHERE state='active' ORDER BY owner_scope,owner_id LIMIT ?").all(limit)).map(row);
  }
  unresolvedBackends(){
    return this.db.prepare("SELECT DISTINCT backend_id FROM goal_sandbox_owner_routes WHERE state='active' ORDER BY backend_id").all().map(r=>String(r.backend_id));
  }
}

import type {DatabaseSync} from 'node:sqlite';
import {DEFAULT_GOAL_BUDGET,validGoalBudget,type GoalBudgetPolicy,type GoalBudgetScope,type GoalBudgetUsage} from '../../contracts/goal-budget.js';
import type {GoalModelResult} from '../../contracts/goal-execution-provider.js';
export class SqliteGoalBudget{
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_budget_limits(goal_id TEXT NOT NULL,revision INTEGER NOT NULL,trigger_key TEXT NOT NULL,policy_json TEXT NOT NULL,version INTEGER NOT NULL,started_at INTEGER NOT NULL,PRIMARY KEY(goal_id,revision,trigger_key));
      CREATE TABLE IF NOT EXISTS goal_budget_reservations(id TEXT PRIMARY KEY,goal_id TEXT NOT NULL,revision INTEGER NOT NULL,trigger_key TEXT NOT NULL,kind TEXT NOT NULL,reserved_steps INTEGER NOT NULL,reserved_generated INTEGER NOT NULL,actual_steps INTEGER,actual_generated INTEGER,actual_input INTEGER,settled INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,
        FOREIGN KEY(goal_id,revision,trigger_key) REFERENCES goal_budget_limits(goal_id,revision,trigger_key));
      CREATE INDEX IF NOT EXISTS idx_goal_budget_scope ON goal_budget_reservations(goal_id,revision,trigger_key);`);
  }
  /** Unsettled reservations (settled=0) conservatively charge their full reserved amounts (fail-closed across interruptions and recoveries). */
  usage(scope:GoalBudgetScope):GoalBudgetUsage|null{
    const key=[scope.goalId,scope.revision,scope.key] as const,l=this.db.prepare('SELECT * FROM goal_budget_limits WHERE goal_id=? AND revision=? AND trigger_key=?').get(...key);
    if(!l)return null;
    const row=this.db.prepare(`SELECT coalesce(sum(coalesce(actual_steps,reserved_steps)),0) steps,coalesce(sum(coalesce(actual_generated,reserved_generated)),0) generated,
      coalesce(sum(actual_input),0) input,coalesce(sum(CASE WHEN settled=0 OR actual_generated IS NULL OR actual_input IS NULL THEN 1 ELSE 0 END),0) unknown
      FROM goal_budget_reservations WHERE goal_id=? AND revision=? AND trigger_key=?`).get(...key)!;
    return {policy:JSON.parse(String(l.policy_json)),version:Number(l.version),startedAt:Number(l.started_at),chargedSteps:Number(row.steps),chargedGeneratedTokens:Number(row.generated),knownInputTokens:Number(row.input),unknownUsage:Number(row.unknown)};
  }
  hasRemainingBudget(scope:GoalBudgetScope,steps:number,generated:number,now:number):boolean{
    const policy=scope.policy??DEFAULT_GOAL_BUDGET;
    if(!validGoalBudget(policy)||!Number.isSafeInteger(steps)||steps<=0||!Number.isSafeInteger(generated)||generated<=0)return false;
    const u=this.usage(scope);
    if(!u)return now>=0&&steps<=policy.maxModelSteps&&generated<=policy.maxGeneratedTokens;
    return now<u.startedAt+u.policy.maxWallMs&&u.chargedSteps+steps<=u.policy.maxModelSteps&&u.chargedGeneratedTokens+generated<=u.policy.maxGeneratedTokens;
  }
  reserveInTransaction(scope:GoalBudgetScope,id:string,kind:'worker'|'planner'|'verifier',steps:number,generated:number,now:number){
    const policy=scope.policy??DEFAULT_GOAL_BUDGET;
    if(!validGoalBudget(policy)||!Number.isSafeInteger(steps)||steps<=0||!Number.isSafeInteger(generated)||generated<=0)return false;
    this.db.prepare('INSERT OR IGNORE INTO goal_budget_limits VALUES(?,?,?,?,1,?)').run(scope.goalId,scope.revision,scope.key,JSON.stringify(policy),now);
    const u=this.usage(scope)!;
    if(now>=u.startedAt+u.policy.maxWallMs||u.chargedSteps+steps>u.policy.maxModelSteps||u.chargedGeneratedTokens+generated>u.policy.maxGeneratedTokens)return false;
    return this.db.prepare('INSERT OR IGNORE INTO goal_budget_reservations(id,goal_id,revision,trigger_key,kind,reserved_steps,reserved_generated,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,scope.goalId,scope.revision,scope.key,kind,steps,generated,now).changes===1;
  }
  reserve(scope:GoalBudgetScope,id:string,kind:'worker'|'planner'|'verifier',steps:number,generated:number,now:number){
    this.db.exec('BEGIN IMMEDIATE');
    try{const ok=this.reserveInTransaction(scope,id,kind,steps,generated,now);this.db.exec('COMMIT');
      return ok;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  settle(id:string,result:GoalModelResult){
    const value=(v:unknown,max:number)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=max?v:null;
    return this.db.prepare('UPDATE goal_budget_reservations SET actual_steps=?,actual_generated=?,actual_input=?,settled=1 WHERE id=? AND settled=0').run(value(result.modelSteps,4096),value(result.outputTokens,16777216),value(result.inputTokens,1000000000),id).changes===1;
  }
  /** Only callable on trusted pre-prompt proof: no model invocation occurred. */
  releaseUnstarted(id:string){return this.db.prepare('UPDATE goal_budget_reservations SET actual_steps=0,actual_generated=0,actual_input=0,settled=1 WHERE id=? AND settled=0').run(id).changes===1;}
  extendInTransaction(scope:GoalBudgetScope,expected:number,policy:GoalBudgetPolicy){
    const old=this.usage(scope);
    if(!old||!validGoalBudget(policy)||old.version!==expected||policy.maxModelSteps<old.policy.maxModelSteps||policy.maxGeneratedTokens<old.policy.maxGeneratedTokens||policy.maxWallMs<old.policy.maxWallMs||
      policy.maxModelSteps===old.policy.maxModelSteps&&policy.maxGeneratedTokens===old.policy.maxGeneratedTokens&&policy.maxWallMs===old.policy.maxWallMs)return false;
    return this.db.prepare('UPDATE goal_budget_limits SET policy_json=?,version=version+1 WHERE goal_id=? AND revision=? AND trigger_key=? AND version=?').run(JSON.stringify(policy),scope.goalId,scope.revision,scope.key,expected).changes===1;
  }
}

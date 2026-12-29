import type {DatabaseSync} from 'node:sqlite';
import type {SkillCapabilityManifest} from '../../contracts/goal-capability-types.js';
import type {GoalSkillEvaluation,GoalSkillState,GoalSkillVersion,SkillDecision} from '../../contracts/goal-skill-lifecycle.js';
function row(r:Record<string,unknown>):GoalSkillVersion{return {manifest:JSON.parse(String(r.manifest_json)),state:r.state as GoalSkillState,revision:Number(r.revision),registeredAt:Number(r.registered_at),lastReviewAt:r.last_review_at===null?null:Number(r.last_review_at),reviewFingerprint:r.review_fingerprint===null?null:String(r.review_fingerprint),reviewReason:r.review_reason===null?null:String(r.review_reason)};}
export class SqliteGoalSkills{
  constructor(private readonly db:DatabaseSync,private readonly evaluate:(e:GoalSkillEvaluation,state:'candidate'|'active')=>SkillDecision){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_skill_versions(skill_id TEXT NOT NULL,version TEXT NOT NULL,manifest_json TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN('candidate','active','retired','quarantined')),revision INTEGER NOT NULL,registered_at INTEGER NOT NULL,last_review_at INTEGER,review_fingerprint TEXT,review_reason TEXT,PRIMARY KEY(skill_id,version));
      CREATE TABLE IF NOT EXISTS goal_skill_trials(skill_id TEXT NOT NULL,version TEXT NOT NULL,fingerprint TEXT NOT NULL,evaluation_json TEXT NOT NULL,decision TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(skill_id,version,fingerprint,at));
      CREATE TABLE IF NOT EXISTS goal_skill_outcomes(skill_id TEXT NOT NULL,version TEXT NOT NULL,attempt_id TEXT NOT NULL,accepted INTEGER NOT NULL,workload TEXT NOT NULL,fingerprint TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(skill_id,version,attempt_id));
      CREATE TABLE IF NOT EXISTS goal_skill_profile_reviews(skill_id TEXT NOT NULL,version TEXT NOT NULL,profile_key TEXT NOT NULL,revision INTEGER NOT NULL,decision TEXT,review_fingerprint TEXT NOT NULL,last_review_at INTEGER NOT NULL,review_reason TEXT NOT NULL,PRIMARY KEY(skill_id,version,profile_key));
      CREATE TABLE IF NOT EXISTS goal_skill_profile_trials(skill_id TEXT NOT NULL,version TEXT NOT NULL,profile_key TEXT NOT NULL,fingerprint TEXT NOT NULL,evaluation_json TEXT NOT NULL,decision TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(skill_id,version,profile_key,fingerprint,at));`);
  }
  register(manifest:SkillCapabilityManifest,now:number,initiallyReviewed=false){
    const json=JSON.stringify(manifest),state=initiallyReviewed?'active':'candidate';
    const result=this.db.prepare('INSERT OR IGNORE INTO goal_skill_versions VALUES(?,?,?,?,1,?,NULL,NULL,NULL)').run(manifest.id,manifest.version,json,state,now);
    const old=this.get(manifest.id,manifest.version);
    if(!old||JSON.stringify(old.manifest)!==json)throw Error('Skill version identity collision');
    if(initiallyReviewed&&old.state==='candidate')this.db.prepare("UPDATE goal_skill_versions SET state='active',revision=revision+1,review_reason='owner_reviewed_manifest' WHERE skill_id=? AND version=? AND state='candidate'").run(manifest.id,manifest.version);
    return result.changes===1;
  }
  get(id:string,version:string){const r=this.db.prepare('SELECT * FROM goal_skill_versions WHERE skill_id=? AND version=?').get(id,version);return r?row(r):null;}
  versions(){return this.db.prepare('SELECT * FROM goal_skill_versions ORDER BY skill_id,registered_at DESC').all().map(row);}
  profile(id:string,version:string,key:string){
    const r=this.db.prepare('SELECT * FROM goal_skill_profile_reviews WHERE skill_id=? AND version=? AND profile_key=?').get(id,version,key);
    return r?{revision:Number(r.revision),decision:r.decision as SkillDecision|null,fingerprint:String(r.review_fingerprint),at:Number(r.last_review_at),reason:String(r.review_reason)}:null;
  }
  usable(id:string,version:string,key:string){
    const s=this.get(id,version),p=this.profile(id,version,key);
    return !!s&&['candidate','active'].includes(s.state)&&p?.decision!=='retire'&&p?.decision!=='quarantine'&&(s.state==='active'||p?.decision==='promote'||p?.decision==='retain');
  }
  profileReviewReasons(id:string,version:string,key:string,fingerprint:string,now:number){
    const s=this.get(id,version),p=this.profile(id,version,key);
    if(!s||!['candidate','active'].includes(s.state))return [];
    if(!p)return ['profile_not_evaluated'];
    if(p.fingerprint!==fingerprint)return ['profile_dependencies_or_harness_changed'];
    if(p.reason==='measurement_unavailable')return now-p.at>=86400000?['deferred_retry']:[];
    const recent=this.db.prepare('SELECT * FROM goal_skill_outcomes WHERE skill_id=? AND version=? AND fingerprint=? AND at>? ORDER BY at DESC LIMIT 10').all(id,version,key,p.at);
    const reasons:string[]=[];
    if(recent.filter(r=>r.accepted===0).length>=3)reasons.push('repeated_failed_acceptance');
    if(recent.length&&now-p.at>=30*86400000)reasons.push('used_skill_review_due');
    if(recent.some(r=>!this.db.prepare('SELECT 1 FROM goal_skill_outcomes WHERE skill_id=? AND version=? AND fingerprint=? AND workload=? AND at<=?').get(id,version,key,String(r.workload),p.at)))reasons.push('new_workload');
    return reasons;
  }
  deferProfile(id:string,version:string,key:string,expected:number,fingerprint:string,now:number){
    const p=this.profile(id,version,key);
    if((p?.revision??0)!==expected)return false;
    return this.db.prepare(`INSERT INTO goal_skill_profile_reviews VALUES(?,?,?,?,?,?,?,'measurement_unavailable')
      ON CONFLICT(skill_id,version,profile_key) DO UPDATE SET revision=excluded.revision,review_fingerprint=excluded.review_fingerprint,last_review_at=excluded.last_review_at,review_reason=excluded.review_reason`).run(id,version,key,expected+1,p?.decision??null,fingerprint,now).changes===1;
  }
  applyProfileEvaluation(id:string,version:string,key:string,expected:number,e:GoalSkillEvaluation,requireFresh=false){
    const s=this.get(id,version),p=this.profile(id,version,key);
    if(!s||!['candidate','active'].includes(s.state)||(p?.revision??0)!==expected)return false;
    const usable=this.usable(id,version,key)&&(!requireFresh||p?.fingerprint===e.fingerprint&&['promote','retain'].includes(p.reason));
    const decision=this.evaluate(e,usable?'active':'candidate');
    if(decision==='insufficient'&&!e.independent)return false;
    // A profile-specific redundancy judgment must not disable the Skill for other models.
    const effective=decision==='insufficient'?(requireFresh&&!usable?null:p?.decision??null):decision;
    this.db.exec('BEGIN IMMEDIATE');
    try{
      this.db.prepare('INSERT INTO goal_skill_profile_trials VALUES(?,?,?,?,?,?,?)').run(id,version,key,e.fingerprint,JSON.stringify(e),decision,e.at);
      this.db.prepare(`INSERT INTO goal_skill_profile_reviews VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(skill_id,version,profile_key) DO UPDATE SET revision=excluded.revision,decision=excluded.decision,review_fingerprint=excluded.review_fingerprint,last_review_at=excluded.last_review_at,review_reason=excluded.review_reason`).run(id,version,key,expected+1,effective,e.fingerprint,e.at,decision);
      if(e.trials.some(t=>t.skillBoundaryViolations>0)&&decision==='quarantine')this.db.prepare("UPDATE goal_skill_versions SET state='quarantined',revision=revision+1,review_reason='verified_boundary_violation' WHERE skill_id=? AND version=?").run(id,version);
      this.db.exec('COMMIT');return true;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  recordOutcome(id:string,version:string,attemptId:string,accepted:boolean,workload:string,fingerprint:string,now:number){
    if(!this.get(id,version))return false;
    return this.db.prepare('INSERT OR IGNORE INTO goal_skill_outcomes VALUES(?,?,?,?,?,?,?)').run(id,version,attemptId,accepted?1:0,workload,fingerprint,now).changes===1;
  }
  reviewReasons(id:string,version:string,fingerprint:string,now:number){
    const s=this.get(id,version);
    if(!s||!['candidate','active'].includes(s.state))return [];
    const recent=this.db.prepare('SELECT * FROM goal_skill_outcomes WHERE skill_id=? AND version=? ORDER BY at DESC LIMIT 10').all(id,version);
    const reasons:string[]=[];
    if(s.reviewReason==='measurement_unavailable'&&s.reviewFingerprint===fingerprint&&s.lastReviewAt!==null){if(now-s.lastReviewAt<86400000)return [];reasons.push('deferred_retry');}
    if(s.state==='candidate'&&(!s.lastReviewAt||now-s.lastReviewAt>=86400000))reasons.push('new_version');
    if(s.state==='active'&&!s.lastReviewAt)reasons.push('never_evaluated');
    if(s.reviewFingerprint&&s.reviewFingerprint!==fingerprint)reasons.push('model_harness_or_catalog_changed');
    if(recent.filter(r=>r.accepted===0&&Number(r.at)>(s.lastReviewAt??0)).length>=3)reasons.push('repeated_failed_acceptance');
    if(recent.length&&s.lastReviewAt!==null&&now-s.lastReviewAt>=30*86400000)reasons.push('used_skill_review_due');
    if(new Set(recent.filter(r=>Number(r.at)>(s.lastReviewAt??0)).map(r=>r.fingerprint)).size>1)reasons.push('execution_context_changed');
    if(s.lastReviewAt!==null&&recent.some(r=>Number(r.at)>s.lastReviewAt!&&!this.db.prepare('SELECT 1 FROM goal_skill_outcomes WHERE skill_id=? AND version=? AND workload=? AND at<=?').get(id,version,String(r.workload),s.lastReviewAt)))reasons.push('new_workload');
    return reasons;
  }
  deferEvaluation(id:string,version:string,expected:number,fingerprint:string,now:number){return this.db.prepare("UPDATE goal_skill_versions SET revision=revision+1,last_review_at=?,review_fingerprint=?,review_reason='measurement_unavailable' WHERE skill_id=? AND version=? AND revision=? AND state IN('candidate','active')").run(now,fingerprint,id,version,expected).changes===1;}
  applyEvaluation(id:string,version:string,expectedRevision:number,e:GoalSkillEvaluation){
    const old=this.get(id,version);
    if(!old||old.revision!==expectedRevision||!['candidate','active'].includes(old.state))return false;
    const decision=this.evaluate(e,old.state as 'candidate'|'active');
    if(decision==='insufficient'&&!e.independent)return false;
    const state:GoalSkillState=decision==='insufficient'?old.state:decision==='promote'||decision==='retain'?'active':decision==='retire'?'retired':'quarantined';
    this.db.exec('BEGIN IMMEDIATE');
    try{
      this.db.prepare('INSERT INTO goal_skill_trials VALUES(?,?,?,?,?,?)').run(id,version,e.fingerprint,JSON.stringify(e),decision,e.at);
      this.db.prepare('UPDATE goal_skill_versions SET state=?,revision=revision+1,last_review_at=?,review_fingerprint=?,review_reason=? WHERE skill_id=? AND version=? AND revision=?').run(state,e.at,e.fingerprint,decision,id,version,expectedRevision);
      this.db.exec('COMMIT');return true;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
}

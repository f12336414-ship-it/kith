import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import type {GoalProviderIdentity,GoalProviderHealth,GoalProviderBlocker} from '../../contracts/goal-provider-health.js';
export interface GoalQuotaCooldown{connectionId:string;model:string;detail:string;untilAt:number;updatedAt:number}
function key(p:GoalProviderIdentity){
  return createHash('sha256').update(JSON.stringify([p.pin.connectionId,p.pin.version,p.pin.model,p.executionKind??'api',p.executionImageId??null,...(p.sandboxProfile?[p.sandboxProfile.backendId,p.sandboxProfile.profileId]:[])])).digest('hex');
}
export class SqliteGoalProviderHealth{
  constructor(private readonly db:DatabaseSync){
    db.exec('CREATE TABLE IF NOT EXISTS goal_provider_health(profile_key TEXT PRIMARY KEY,reason TEXT NOT NULL,checked_at INTEGER NOT NULL,retry_at INTEGER NOT NULL,failures INTEGER NOT NULL)');
    const cols=db.prepare('PRAGMA table_info(goal_provider_health)').all();
    if(!cols.some(c=>c.name==='connection_id'))db.exec('ALTER TABLE goal_provider_health ADD COLUMN connection_id TEXT');
    if(!cols.some(c=>c.name==='image_id'))db.exec('ALTER TABLE goal_provider_health ADD COLUMN image_id TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS goal_model_quota_cooldowns(
      connection_id TEXT NOT NULL,
      model TEXT NOT NULL,
      detail TEXT NOT NULL,
      until_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(connection_id,model)
    )`);
  }
  status(p:GoalProviderIdentity):GoalProviderHealth|null{
    const r=this.db.prepare('SELECT * FROM goal_provider_health WHERE profile_key=?').get(key(p));
    return r?{reason:r.reason as GoalProviderBlocker,checkedAt:Number(r.checked_at),retryAt:Number(r.retry_at),failures:Number(r.failures)}:null;
  }
  available(p:GoalProviderIdentity,now:number){return (this.status(p)?.retryAt??0)<=now;}
  block(p:GoalProviderIdentity,reason:GoalProviderBlocker,now:number){
    const old=this.status(p),failures=Math.min(16,(old?.failures??0)+1);
    const delay=reason==='native_login_unavailable'?60000:reason==='inner_namespace_unavailable'||reason==='inner_credential_canary_readable'||reason==='inner_pid_namespace_unverified'?1800000:Math.min(1800000,60000*2**Math.min(failures,5));
    this.db.prepare(`INSERT INTO goal_provider_health(profile_key,reason,checked_at,retry_at,failures,connection_id,image_id)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(profile_key) DO UPDATE SET reason=excluded.reason,checked_at=excluded.checked_at,
      retry_at=excluded.retry_at,failures=excluded.failures,connection_id=excluded.connection_id,image_id=excluded.image_id`)
      .run(key(p),reason,now,now+delay,failures,p.pin.connectionId,p.executionImageId??null);
  }
  clear(p:GoalProviderIdentity){this.db.prepare('DELETE FROM goal_provider_health WHERE profile_key=?').run(key(p));}
  markQuotaExhausted(pin:{connectionId:string;model:string},detail:string,untilAt:number,now:number):void{
    const clean=detail.replace(/\s+/g,' ').trim().slice(0,240);
    this.db.prepare(`INSERT INTO goal_model_quota_cooldowns(connection_id,model,detail,until_at,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(connection_id,model) DO UPDATE SET detail=excluded.detail,until_at=MAX(goal_model_quota_cooldowns.until_at,excluded.until_at),updated_at=excluded.updated_at`)
      .run(pin.connectionId,pin.model,clean,untilAt,now);
  }
  quotaCooldown(pin:{connectionId:string;model:string},now:number):GoalQuotaCooldown|null{
    const r=this.db.prepare('SELECT * FROM goal_model_quota_cooldowns WHERE connection_id=? AND model=? AND until_at>?').get(pin.connectionId,pin.model,now);
    return r?{connectionId:String(r.connection_id),model:String(r.model),detail:String(r.detail),untilAt:Number(r.until_at),updatedAt:Number(r.updated_at)}:null;
  }
  activeQuotaCooldowns(now:number):GoalQuotaCooldown[]{
    return this.db.prepare('SELECT * FROM goal_model_quota_cooldowns WHERE until_at>? ORDER BY until_at DESC').all(now).map(r=>({
      connectionId:String(r.connection_id),model:String(r.model),detail:String(r.detail),untilAt:Number(r.until_at),updatedAt:Number(r.updated_at),
    }));
  }
  clearQuotaCooldown(connectionId:string,model?:string):void{
    if(model!==undefined)this.db.prepare('DELETE FROM goal_model_quota_cooldowns WHERE connection_id=? AND model=?').run(connectionId,model);
    else this.db.prepare('DELETE FROM goal_model_quota_cooldowns WHERE connection_id=?').run(connectionId);
  }
}

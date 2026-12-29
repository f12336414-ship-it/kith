import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import type {GoalProviderIdentity,GoalProviderHealth,GoalProviderBlocker} from '../../contracts/goal-provider-health.js';
function key(p:GoalProviderIdentity){
  return createHash('sha256').update(JSON.stringify([p.pin.connectionId,p.pin.version,p.pin.model,p.executionKind??'api',p.executionImageId??null,...(p.sandboxProfile?[p.sandboxProfile.backendId,p.sandboxProfile.profileId]:[])])).digest('hex');
}
export class SqliteGoalProviderHealth{
  constructor(private readonly db:DatabaseSync){
    db.exec('CREATE TABLE IF NOT EXISTS goal_provider_health(profile_key TEXT PRIMARY KEY,reason TEXT NOT NULL,checked_at INTEGER NOT NULL,retry_at INTEGER NOT NULL,failures INTEGER NOT NULL)');
    const cols=db.prepare('PRAGMA table_info(goal_provider_health)').all();
    if(!cols.some(c=>c.name==='connection_id'))db.exec('ALTER TABLE goal_provider_health ADD COLUMN connection_id TEXT');
    if(!cols.some(c=>c.name==='image_id'))db.exec('ALTER TABLE goal_provider_health ADD COLUMN image_id TEXT');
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
}

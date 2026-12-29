import {chmodSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalAgyQualificationResources} from './sqlite-goal-agy-qualification.js';
const hex=/^[a-f0-9]{64}$/;
const validTime=(x:number)=>Number.isSafeInteger(x)&&x>0;
/** Only trusted local owner-control glue may issue these tickets. A unique decision digest is
 * consumed atomically once, even across restart; no URLs, codes or tokens enter this table. */
export class SqliteGoalAgyOwnerTickets{
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS agy_qualification_owner_tickets(
      decision_digest TEXT PRIMARY KEY,scope_digest TEXT NOT NULL,approved_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,consumed_at INTEGER,
      CHECK(expires_at>approved_at),CHECK(consumed_at IS NULL OR consumed_at>=approved_at));`);
  }
  issue(decisionDigest:string,scopeDigest:string,approvedAt:number,expiresAt:number){
    if(!hex.test(decisionDigest)||!hex.test(scopeDigest)||!validTime(approvedAt)||!validTime(expiresAt)||
      expiresAt<=approvedAt||expiresAt-approvedAt>15*60_000)return false;
    return this.db.prepare('INSERT OR IGNORE INTO agy_qualification_owner_tickets(decision_digest,scope_digest,approved_at,expires_at) VALUES(?,?,?,?)')
      .run(decisionDigest,scopeDigest,approvedAt,expiresAt).changes===1;
  }
  eligible(decisionDigest:string,scopeDigest:string,now:number){
    return !!this.db.prepare('SELECT 1 FROM agy_qualification_owner_tickets WHERE decision_digest=? AND scope_digest=? AND consumed_at IS NULL AND approved_at<=? AND expires_at>?')
      .get(decisionDigest,scopeDigest,now,now);
  }
  consume(decisionDigest:string,scopeDigest:string,now:number){
    return this.db.prepare('UPDATE agy_qualification_owner_tickets SET consumed_at=? WHERE decision_digest=? AND scope_digest=? AND consumed_at IS NULL AND approved_at<=? AND expires_at>?')
      .run(now,decisionDigest,scopeDigest,now,now).changes===1;
  }
}

export function openGoalAgyQualificationStore(file:string){
  const db=new DatabaseSync(file);
  chmodSync(file,0o600);
  const resources=new SqliteGoalAgyQualificationResources(db,a=>a.taskId==='qualification:'+a.id&&a.leaseToken===a.id);
  const tickets=new SqliteGoalAgyOwnerTickets(db);
  return {resources,tickets,close:()=>{try{db.close();}catch{}}};
}

import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import path from 'node:path';
import type {EmailAccountConfig} from '../../contracts/email-types.js';

/** Mailbox-ID authorization cannot migrate to another address or endpoint even after deletion. */
export function goalEmailIdentity(a:EmailAccountConfig){
  return createHash('sha256').update(JSON.stringify([a.id,a.email,a.username??a.email,a.provider,a.imapHost,a.imapPort,
    a.imapSecure,a.smtpHost,a.smtpPort,a.smtpSecure,!!a.useProxy])).digest('hex');
}
export class SqliteGoalEmailIdentities{
  private readonly ids=new Map<string,{identity:string;retired:boolean}>();
  private readonly filename:string;
  constructor(workspace:string){
    this.filename=path.join(workspace,'kith.db');
    const db=new DatabaseSync(this.filename);
    try{
      db.exec('CREATE TABLE IF NOT EXISTS goal_email_identities(account_id TEXT PRIMARY KEY,identity TEXT NOT NULL,retired INTEGER NOT NULL CHECK(retired IN (0,1)))');
      for(const r of db.prepare('SELECT * FROM goal_email_identities').all())this.ids.set(String(r.account_id),{identity:String(r.identity),retired:r.retired===1});
    }finally{db.close();}
  }
  matches(a:EmailAccountConfig){
    const r=this.ids.get(a.id);
    return !!r&&!r.retired&&r.identity===goalEmailIdentity(a);
  }
  reserve(a:EmailAccountConfig){
    if(this.ids.has(a.id))return this.matches(a);
    const db=new DatabaseSync(this.filename);
    try{
      db.prepare('INSERT OR IGNORE INTO goal_email_identities VALUES(?,?,0)').run(a.id,goalEmailIdentity(a));
      const r=db.prepare('SELECT * FROM goal_email_identities WHERE account_id=?').get(a.id);
      if(!r)return false;
      this.ids.set(a.id,{identity:String(r.identity),retired:r.retired===1});
      return this.matches(a);
    }finally{db.close();}
  }
  retire(id:string){
    const current=this.ids.get(id);
    if(!current)return false;
    const db=new DatabaseSync(this.filename);
    try{
      db.prepare('UPDATE goal_email_identities SET retired=1 WHERE account_id=?').run(id);
      this.ids.set(id,{...current,retired:true});
      return true;
    }finally{db.close();}
  }
}

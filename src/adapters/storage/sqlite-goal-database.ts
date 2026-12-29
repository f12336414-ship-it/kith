import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// SQLite releases this exclusive lock on process exit even after an unclean shutdown.
export function acquireWorkspaceLease(workspace:string):()=>void{
  fs.mkdirSync(workspace,{recursive:true});
  const lease=new DatabaseSync(path.join(workspace,'kith.db.lease'));
  try{
    lease.exec('BEGIN EXCLUSIVE');
    return ()=>lease.close();
  }catch{
    lease.close();
    throw Object.assign(new Error('Workspace already in use'),{code:'EBUSY'});
  }
}

export function openGoalDatabase(filename:string):DatabaseSync{
  const db=new DatabaseSync(filename);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('tasks','missions','workstreams')").get()){db.close();throw Error('Legacy workspace requires audited cutover');}
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return db;
}

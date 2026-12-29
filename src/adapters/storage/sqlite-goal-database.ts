import {DatabaseSync} from 'node:sqlite';
export function openGoalDatabase(filename:string):DatabaseSync{
  const db=new DatabaseSync(filename);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('tasks','missions','workstreams')").get()){db.close();throw Error('Legacy workspace requires audited cutover');}
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return db;
}

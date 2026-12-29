import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
export function selectWorkspaceRuntime(workspace:string,requested?:string):'legacy'|'goal'{
  if(requested!==undefined&&requested!=='legacy'&&requested!=='goal')throw Error('Unknown Kith runtime mode');
  const file=join(workspace,'kith.db');
  if(!existsSync(file))return requested==='goal'?'goal':'legacy';
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const goal=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_runtime_identity'").get();
    const legacy=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('tasks','missions','workstreams')").get();
    if(goal&&legacy||goal&&requested==='legacy'||legacy&&requested==='goal')throw Error('Runtime conflicts with existing workspace; audited cutover required');
    if(goal){const mode=db.prepare('SELECT mode FROM goal_runtime_identity').get()?.mode;
      if(mode!=='isolated'&&(mode!=='active'||!db.prepare("SELECT 1 FROM sqlite_master WHERE name='goal_cutover_receipt'").get()||!db.prepare('SELECT 1 FROM goal_cutover_receipt WHERE id=1').get()))throw Error('Unaudited migration cannot execute');}
    return goal||requested==='goal'?'goal':'legacy';
  }finally{db.close();}
}

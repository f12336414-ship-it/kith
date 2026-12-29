import {DatabaseSync,backup} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,realpathSync,readFileSync,readdirSync,mkdirSync,chmodSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {databaseContentFingerprint} from './goal-migration-fingerprint.js';
type Row=Record<string,unknown>;
const month=/^\d{4}-(?:0[1-9]|1[0-2])$/;
const digest=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
const has=(db:DatabaseSync,t:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
export const LEGACY_SOURCES_SCHEMA=`
CREATE TABLE goal_legacy_external_sources(kind TEXT NOT NULL,source_key TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(kind,source_key));
CREATE TABLE goal_legacy_source_issues(kind TEXT NOT NULL,source_key TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(kind,source_key));
CREATE TABLE goal_legacy_task_effect_keys(task_id TEXT PRIMARY KEY,scope_id TEXT,task_key TEXT,source_month TEXT,possible_write INTEGER NOT NULL,original_state TEXT,side_effect INTEGER,effect_started INTEGER);
`;
function issue(db:DatabaseSync,kind:string,key:string,reason:string){
  db.prepare('INSERT OR IGNORE INTO goal_legacy_source_issues VALUES(?,?,?)').run(kind,key,reason);
}
function remember(db:DatabaseSync,kind:string,key:string,hash:string){
  db.prepare('INSERT OR IGNORE INTO goal_legacy_external_sources VALUES(?,?,?)').run(kind,key,hash);
  const r=db.prepare('SELECT digest FROM goal_legacy_external_sources WHERE kind=? AND source_key=?').get(kind,key);
  if(r?.digest!==hash)issue(db,kind,key,'source_changed_during_rehearsal');
}
function regularMember(root:string,relative:string){
  const file=resolve(root,relative);
  if(!file.startsWith(root+sep)||realpathSync(file)!==file||!lstatSync(file).isFile())throw Error('Invalid historical source path');
  return file;
}
function archivedMonths(root:string){
  const archive=join(root,'archive');
  if(!existsSync(archive))return [];
  if(realpathSync(archive)!==archive||!lstatSync(archive).isDirectory())throw Error('Invalid legacy archive directory');
  return readdirSync(archive).filter(f=>/^\d{4}-\d{2}\.db$/.test(f)).map(f=>f.slice(0,-3)).sort();
}
function artifact(root:string,key:string){
  if(!key.startsWith('artifacts/')||key.includes('\\')||key.split('/').some(s=>!s||s==='.'||s==='..')||(!['.md','.txt'].some(ext=>key.toLowerCase().endsWith(ext))&&!key.endsWith('/sandbox-output.log')))throw Error('Invalid legacy text source');
  const file=regularMember(root,key);
  if(lstatSync(file).size>16*1024*1024)throw Error('Oversized legacy text requires independent review');
  return readFileSync(file);
}
/** Resolve the exact text artifact written by saveChatReply, not arbitrary paths or linked documents. */
export function historicalMessageText(db:DatabaseSync,workspace:string,row:Row){
  const inline=String(row.content),key=row.artifact_path;
  if(typeof key!=='string'||!key)return inline;
  if(!inline.endsWith('[Full output offloaded to '+key+']')){issue(db,'artifact',String(row.id),'unverified_original_message_reference');return inline;}
  try{
    const bytes=artifact(workspace,key),full=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    const separator='\n\n[Full output offloaded to '+key+']';
    if(!inline.endsWith(separator)||!full.startsWith(inline.slice(0,-separator.length)))throw Error('Inline prefix differs');
    remember(db,'artifact',key,digest(bytes));
    return full;
  }catch{issue(db,'artifact',String(row.id),'original_text_unavailable_or_mismatched');return inline;}
}
export function verifyReceiptArtifact(db:DatabaseSync,root:string,r:Row){
  if(typeof r.receipt_json!=='string'||!r.receipt_json.trim())return;
  try{
    const receipt=JSON.parse(r.receipt_json),key=receipt?.artifactPath;
    if(key===null||key===undefined)return;
    if(typeof key!=='string')throw Error('Invalid artifact reference');
    // Legacy task executor offloads text output via the host-managed artifact store only.
    remember(db,'artifact',key,digest(artifact(root,key)));
  }catch{issue(db,'receipt',String(r.id),'receipt_or_original_artifact_unverifiable');}
}
/** Read a consistent month, keep the original file as a private backup and only import passive history. */
export async function readArchivedHistory(db:DatabaseSync,hot:DatabaseSync,workspace:string,destination:string,accept:(table:'messages'|'tasks',row:Row,month:string)=>void){
  const expected=new Set<string>();
  if(has(hot,'indexed_archives'))for(const r of hot.prepare('SELECT month FROM indexed_archives').iterate())expected.add(String(r.month));
  if(has(hot,'archived_task_keys'))for(const r of hot.prepare('SELECT DISTINCT month FROM archived_task_keys').iterate())expected.add(String(r.month));
  try{for(const m of archivedMonths(workspace))expected.add(m);}catch{issue(db,'archive','directory','archive_directory_invalid');}
  if(expected.size)mkdirSync(join(destination,'legacy-archives'),{mode:0o700});
  const hotMessage=has(hot,'messages')?hot.prepare('SELECT * FROM messages WHERE id=?'):null,hotTask=hot.prepare('SELECT * FROM tasks WHERE id=?');
  const seen=db.prepare('SELECT 1 FROM goal_legacy_index WHERE source_table=? AND source_id=?');
  for(const m of [...expected].sort()){
    let cold:DatabaseSync|undefined;
    try{
      if(!month.test(m))throw Error('Invalid archive month');
      const path=regularMember(workspace,'archive/'+m+'.db'),archived=join(destination,'legacy-archives',m+'.db');
      cold=new DatabaseSync(path,{readOnly:true});cold.exec('BEGIN');
      if(!has(cold,'messages')||!has(cold,'tasks'))throw Error('Invalid cold archive');
      const proof=databaseContentFingerprint(cold);
      await backup(cold,archived);chmodSync(archived,0o600);
      for(const table of ['messages','tasks'] as const)for(const r of cold.prepare('SELECT * FROM '+table+' ORDER BY rowid').iterate()){
        const id=String(r.id),inHot=(table==='messages'?hotMessage:hotTask)?.get(id);
        if(inHot){
          const fields=table==='messages'?['scope_id','session_id','role','content','artifact_path','created_at']:
            ['scope_id','status','idempotency_key','receipt_json','side_effect','effect_started','payload_json','checkpoint_json','resource_keys_json','kind','queue_profile','title','created_at','updated_at'];
          if(fields.some(k=>(inHot[k]??null)!==(r[k]??null)))issue(db,table,id,'hot_and_archive_disagree');
          continue;
        }
        if(seen.get(table,id)){issue(db,table,id,'duplicate_across_archives');continue;}
        accept(table,r,m);
      }
      remember(db,'archive',m,proof);
    }catch{issue(db,'archive',m,'archive_missing_or_unreadable');}finally{cold?.close();}
  }
  if(has(hot,'archived_task_keys'))for(const r of hot.prepare('SELECT * FROM archived_task_keys').iterate()){
    const key=db.prepare('SELECT scope_id,task_key FROM goal_legacy_task_effect_keys WHERE task_id=?').get(String(r.task_id));
    const live=hotTask.get(String(r.task_id));
    if(!key&&!live||String(key?.scope_id??live?.scope_id)!==String(r.scope_id)||String(key?.task_key??live?.idempotency_key)!==String(r.idempotency_key))issue(db,'archived_task_key',String(r.task_id),'archive_key_has_no_matching_task');
  }
}
export function recordLegacyTaskKey(db:DatabaseSync,row:Row,month:string|null){
  const possibleWrite=Number(row.side_effect)===1||Number(row.effect_started)===1;
  // A failed, cancelled or interrupted Task does not prove its possible external effect never occurred.
  if(row.status!=='done'&&!possibleWrite)return;
  const flag=(value:unknown)=>value===0||value===1?value:null;
  db.prepare('INSERT INTO goal_legacy_task_effect_keys VALUES(?,?,?,?,?,?,?,?)').run(String(row.id),typeof row.scope_id==='string'?row.scope_id:null,typeof row.idempotency_key==='string'?row.idempotency_key:null,month,possibleWrite?1:0,typeof row.status==='string'?row.status:null,flag(row.side_effect),flag(row.effect_started));
}
export function checkExternalHistory(candidate:DatabaseSync,workspace:string){
  const root=realpathSync(workspace),expected=candidate.prepare('SELECT * FROM goal_legacy_external_sources ORDER BY kind,source_key').all();
  if(candidate.prepare('SELECT 1 FROM goal_legacy_source_issues LIMIT 1').get())throw Error('Original legacy history still unresolved');
  if(JSON.stringify(archivedMonths(root))!==JSON.stringify(expected.filter(e=>e.kind==='archive').map(e=>String(e.source_key))))throw Error('Legacy archive inventory changed after rehearsal');
  for(const r of candidate.prepare("SELECT i.source_id AS slug,s.source_sha256 AS sha FROM goal_legacy_index i LEFT JOIN goal_legacy_project_sources s ON s.goal_id=i.goal_id WHERE i.source_table='workstreams'").iterate()){
    if(!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(String(r.slug))){if(r.sha)throw Error('Invalid legacy project path');continue;}
    const key='memory/projects/'+r.slug+'.md',file=join(root,key);
    if(!existsSync(file)&&r.sha===null)continue;
    if(!existsSync(file)||lstatSync(file).size>2*1024*1024||digest(readFileSync(regularMember(root,key)))!==r.sha)throw Error('Original Work project document unavailable or changed; repeat from the actual workspace');
  }
  for(const r of expected){
    const key=String(r.source_key);
    if(r.kind==='archive'){
      if(!month.test(key))throw Error('Invalid reviewed archive');
      const cold=new DatabaseSync(regularMember(root,'archive/'+key+'.db'),{readOnly:true});
      try{cold.exec('BEGIN');if(databaseContentFingerprint(cold)!==r.digest)throw Error('Legacy archive content changed after rehearsal');}finally{cold.close();}
    }else if(r.kind==='artifact'&&digest(artifact(root,key))!==r.digest)throw Error('Original offloaded text changed after rehearsal');
  }
}

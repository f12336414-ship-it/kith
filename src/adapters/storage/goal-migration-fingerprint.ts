import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
export async function fileSha256(file:string){const hash=createHash('sha256');
  for await(const x of createReadStream(file))hash.update(x);
  return hash.digest('hex');
}
const quoted=(name:string)=>'"'+name.replaceAll('"','""')+'"';
/** Seal user-visible schema, content, row identity/order and persistent DB version. Not WAL/header bytes. */
export function databaseContentFingerprint(db:DatabaseSync,onlyTables?:ReadonlySet<string>){
  const hash=createHash('sha256'),schema=db.prepare("SELECT name,sql,type FROM sqlite_master WHERE substr(name,1,7)<>'sqlite_' OR name='sqlite_sequence' ORDER BY type,name").all().filter(i=>!onlyTables||i.type==='table'&&onlyTables.has(String(i.name)));
  hash.update('kith-logical-v2\0'+JSON.stringify([db.prepare('PRAGMA user_version').get(),db.prepare('PRAGMA application_id').get()]));
  hash.update(JSON.stringify(schema));
  for(const item of schema.filter(s=>s.type==='table')){
    const name=String(item.name),columns=db.prepare('SELECT name,pk FROM pragma_table_xinfo(?) ORDER BY cid').all(name);
    const withoutRowid=Number(db.prepare("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?").get(name)?.wr)===1;
    const rowAlias=!withoutRowid?['_rowid_','rowid','oid'].find(a=>!columns.some(c=>String(c.name).toLowerCase()===a)):undefined;
    const keys=columns.filter(c=>Number(c.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk));
    const order=rowAlias??(keys.length?keys:columns).map(c=>quoted(String(c.name))).join(',');
    let label='kith_seal_rowid';
    while(columns.some(c=>String(c.name).toLowerCase()===label))label+='_';
    const stmt=db.prepare('SELECT '+(rowAlias?rowAlias+' AS '+quoted(label)+',':'')+'* FROM '+quoted(name)+' ORDER BY '+order);
    stmt.setReadBigInts(true);
    hash.update(name+'\0');
    for(const row of stmt.iterate()){
      const encoded=JSON.stringify(row,(_,value)=>typeof value==='bigint'?{bigint:value.toString()}:value instanceof Uint8Array?{bytes:Buffer.from(value).toString('base64')}:typeof value==='number'&&!Number.isFinite(value)?{number:String(value)}:value);
      hash.update(String(Buffer.byteLength(encoded))+':'+encoded);
    }
  }
  return hash.digest('hex');
}

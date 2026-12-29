import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
export async function fileSha256(file:string){const hash=createHash('sha256');
  for await(const x of createReadStream(file))hash.update(x);
  return hash.digest('hex');
}
const quoted=(name:string)=>'"'+name.replaceAll('"','""')+'"';
/** Logical fingerprint includes all persisted user tables, not SQLite header/checkpoint differences. */
export function legacyDatabaseFingerprint(db:DatabaseSync){
  const hash=createHash('sha256'),schema=db.prepare("SELECT name,sql,type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
  hash.update(JSON.stringify(schema));
  for(const item of schema.filter(s=>s.type==='table')){
    const name=String(item.name);
    const stmt=db.prepare('SELECT * FROM '+quoted(name));
    stmt.setReadBigInts(true);
    hash.update(name+'\0');
    for(const row of stmt.iterate()){
      const encoded=JSON.stringify(row,(_,value)=>typeof value==='bigint'?{bigint:value.toString()}:value instanceof Uint8Array?{bytes:Buffer.from(value).toString('base64')}:value);
      hash.update(String(Buffer.byteLength(encoded))+':'+encoded);
    }
  }
  return hash.digest('hex');
}

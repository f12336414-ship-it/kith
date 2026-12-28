#!/usr/bin/env node
// Read real recorded decisions; never simulate a retired permission matrix.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));
const file=path.join(process.env.KITH_WORKSPACE_DIR || path.join(here,'../workspace'),'kith.db.permissions');
if(!fs.existsSync(file)) throw new Error('Permission journal not found');
const db=new DatabaseSync(file,{readOnly:true});
try {
 const byRule={};
 const rows=db.prepare('SELECT entry FROM decisions ORDER BY id ASC').all();
 for(const {entry} of rows) {
   const row=JSON.parse(String(entry)), name=String(row.rule??'unknown');
   const item=byRule[name]??={};
   const decision=String(row.decision??'unknown');item[decision]=(item[decision]??0)+1;
 }
 console.log(JSON.stringify({observedOnly:true,totalRecords:rows.length,byRule},null,2));
} finally {db.close();}

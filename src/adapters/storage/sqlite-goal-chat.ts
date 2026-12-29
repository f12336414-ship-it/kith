import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {GoalChatClaim,GoalChatMessage,GoalChatPort,GoalChatProposal} from '../../contracts/goal-chat-types.js';
const row=(r:Record<string,unknown>):GoalChatMessage=>({id:String(r.id),role:r.role as GoalChatMessage['role'],text:String(r.text),at:Number(r.at)});
export class SqliteGoalChat implements GoalChatPort{
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_chat_messages(id TEXT PRIMARY KEY,role TEXT NOT NULL CHECK(role IN ('user','assistant')),text TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS goal_chat_requests(request_id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES goal_chat_messages(id),state TEXT NOT NULL CHECK(state IN ('queued','running','completed','cancelled')),token TEXT,lease_until INTEGER,proposal_json TEXT,goal_id TEXT,reply_message_id TEXT,retry_count INTEGER NOT NULL DEFAULT 0,retry_after INTEGER);
    CREATE VIRTUAL TABLE IF NOT EXISTS goal_chat_fts USING fts5(text,content='goal_chat_messages',content_rowid='rowid',tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS goal_chat_fts_insert AFTER INSERT ON goal_chat_messages BEGIN INSERT INTO goal_chat_fts(rowid,text) VALUES(new.rowid,new.text); END;
    CREATE TRIGGER IF NOT EXISTS goal_chat_fts_delete AFTER DELETE ON goal_chat_messages BEGIN INSERT INTO goal_chat_fts(goal_chat_fts,rowid,text) VALUES('delete',old.rowid,old.text); END;
    CREATE TRIGGER IF NOT EXISTS goal_chat_fts_update AFTER UPDATE ON goal_chat_messages BEGIN INSERT INTO goal_chat_fts(goal_chat_fts,rowid,text) VALUES('delete',old.rowid,old.text); INSERT INTO goal_chat_fts(rowid,text) VALUES(new.rowid,new.text); END;
    CREATE TABLE IF NOT EXISTS goal_chat_fts_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1));`);
    const tableMeta=this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='goal_chat_requests'").get() as {sql?:string}|undefined;
    const cols=this.db.prepare('PRAGMA table_info(goal_chat_requests)').all() as Array<{name:string}>;
    const hasReply=cols.some(c=>c.name==='reply_message_id');
    const hasRetryCount=cols.some(c=>c.name==='retry_count');
    const hasRetryAfter=cols.some(c=>c.name==='retry_after');
    if(tableMeta?.sql&&!tableMeta.sql.includes("'cancelled'")){
      this.tx(()=>{
        this.db.exec(`CREATE TABLE goal_chat_requests_new(request_id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES goal_chat_messages(id),state TEXT NOT NULL CHECK(state IN ('queued','running','completed','cancelled')),token TEXT,lease_until INTEGER,proposal_json TEXT,goal_id TEXT,reply_message_id TEXT,retry_count INTEGER NOT NULL DEFAULT 0,retry_after INTEGER);
          INSERT INTO goal_chat_requests_new(request_id,message_id,state,token,lease_until,proposal_json,goal_id,reply_message_id,retry_count,retry_after)
          SELECT request_id,message_id,state,token,lease_until,proposal_json,goal_id,${hasReply?'reply_message_id':'NULL'},${hasRetryCount?'retry_count':'0'},${hasRetryAfter?'retry_after':'NULL'} FROM goal_chat_requests;
          DROP TABLE goal_chat_requests;
          ALTER TABLE goal_chat_requests_new RENAME TO goal_chat_requests;`);
      });
    }else{
      if(!hasReply)this.db.exec('ALTER TABLE goal_chat_requests ADD COLUMN reply_message_id TEXT');
      if(!hasRetryCount)this.db.exec('ALTER TABLE goal_chat_requests ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
      if(!hasRetryAfter)this.db.exec('ALTER TABLE goal_chat_requests ADD COLUMN retry_after INTEGER');
    }
    if(!this.db.prepare('SELECT 1 FROM goal_chat_fts_state').get()){this.db.exec("INSERT INTO goal_chat_fts(goal_chat_fts) VALUES('rebuild'); INSERT INTO goal_chat_fts_state VALUES(1);");}
  }
  private tx<T>(f:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE');
    try{const v=f();this.db.exec('COMMIT');
      return v;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  submit(requestId:string,text:string,now:number){
    if(!/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)||!text.trim()||text.length>24000||!Number.isSafeInteger(now)||now<0)return null;
    return this.tx(()=>{
      const old=this.db.prepare('SELECT m.* FROM goal_chat_requests r JOIN goal_chat_messages m ON m.id=r.message_id WHERE r.request_id=?').get(requestId);
      if(old)return old.text===text?row(old):null;
      const id=randomUUID();
      this.db.prepare("INSERT INTO goal_chat_messages VALUES(?,'user',?,?)").run(id,text,now);
      this.db.prepare("INSERT INTO goal_chat_requests(request_id,message_id,state) VALUES(?,?,'queued')").run(requestId,id);
      return {id,role:'user' as const,text,at:now};
    });
  }
  hasPending(now:number):boolean{
    return !!this.db.prepare(`SELECT 1 FROM goal_chat_requests
      WHERE state='queued'
         OR (state='running' AND token IS NULL AND COALESCE(retry_after,lease_until)<=?)
         OR (state='running' AND lease_until<=?)
      LIMIT 1`).get(now,now);
  }
  claim(now:number){
    return this.tx(()=>{
      if(this.db.prepare("SELECT 1 FROM goal_chat_requests WHERE state='running' AND token IS NOT NULL AND lease_until>?").get(now))return null;
      const r=this.db.prepare(`SELECT r.*,m.text FROM goal_chat_requests r JOIN goal_chat_messages m ON m.id=r.message_id
        WHERE r.state='queued'
           OR (r.state='running' AND r.token IS NULL AND COALESCE(r.retry_after,r.lease_until)<=?)
           OR (r.state='running' AND r.lease_until<=?)
        ORDER BY m.rowid LIMIT 1`).get(now,now);
      if(!r)return null;
      const token=randomUUID();
      this.db.prepare("UPDATE goal_chat_requests SET state='running',token=?,lease_until=?,retry_after=NULL WHERE request_id=?").run(token,now+60000,String(r.request_id));
      return {requestId:String(r.request_id),messageId:String(r.message_id),text:String(r.text),token,proposal:r.proposal_json?JSON.parse(String(r.proposal_json)):null,retryCount:Number(r.retry_count??0)};
    });
  }
  saveProposal(c:GoalChatClaim,proposal:GoalChatProposal,now:number){
    return this.db.prepare("UPDATE goal_chat_requests SET proposal_json=? WHERE request_id=? AND token=? AND state='running' AND lease_until>? AND proposal_json IS NULL").run(JSON.stringify(proposal),c.requestId,c.token,now).changes===1;
  }
  defer(c:GoalChatClaim,retryAt:number){
    if(!Number.isSafeInteger(retryAt)||retryAt<0)return false;
    return this.db.prepare("UPDATE goal_chat_requests SET token=NULL,lease_until=?,retry_after=?,retry_count=retry_count+1 WHERE request_id=? AND token=? AND state='running'").run(retryAt,retryAt,c.requestId,c.token).changes===1;
  }
  cancelQueued(requestId:string){
    return this.db.prepare("UPDATE goal_chat_requests SET state='cancelled',token=NULL,lease_until=NULL,retry_after=NULL WHERE request_id=? AND (state='queued' OR (state='running' AND proposal_json IS NULL))").run(requestId).changes===1;
  }
  finish(c:GoalChatClaim,text:string,goalId:string|null,now:number){
    if(!text.trim()||text.length>24000)return false;
    return this.tx(()=>{
      const replyId=randomUUID();
      if(this.db.prepare("UPDATE goal_chat_requests SET state='completed',token=NULL,lease_until=NULL,retry_after=NULL,goal_id=?,reply_message_id=? WHERE request_id=? AND token=? AND state='running' AND lease_until>?").run(goalId,replyId,c.requestId,c.token,now).changes!==1)return false;
      this.db.prepare("INSERT INTO goal_chat_messages VALUES(?,'assistant',?,?)").run(replyId,text,now);
      return true;
    });
  }
  getReply(requestId:string):GoalChatMessage|null{
    const r=this.db.prepare(`SELECT m.* FROM goal_chat_requests req
      JOIN goal_chat_messages m ON m.id=req.reply_message_id
      WHERE req.request_id=? AND req.state='completed'`).get(requestId);
    return r?row(r):null;
  }
  getRequestState(requestId:string):'queued'|'running'|'completed'|'cancelled'|null{
    const r=this.db.prepare('SELECT state FROM goal_chat_requests WHERE request_id=?').get(requestId) as {state?:'queued'|'running'|'completed'|'cancelled'}|undefined;
    return r?.state??null;
  }
  history(limit:number){
    return this.db.prepare(`SELECT m.* FROM goal_chat_messages m LEFT JOIN goal_chat_requests req ON req.reply_message_id=m.id LEFT JOIN goal_chat_messages parent ON parent.id=req.message_id
      ORDER BY COALESCE(parent.rowid,m.rowid) DESC,CASE m.role WHEN 'assistant' THEN 1 ELSE 0 END DESC,m.rowid DESC LIMIT ?`).all(Math.max(1,Math.min(200,limit))).map(row).reverse();
  }
  searchBefore(id:string,query:string,limit:number,beforeAt?:number,afterAt?:number){
    const term=query.trim().slice(0,160),n=Math.max(1,Math.min(30,limit)),cutoff=this.db.prepare('SELECT rowid cursor FROM goal_chat_messages WHERE id=?').get(id);
    if(!cutoff||!term)return [];
    return this.searchAt(Number(cutoff.cursor),term,n,beforeAt,afterAt);
  }
  searchHistory(query:string,limit=20){return this.searchAt(Number.MAX_SAFE_INTEGER,query.trim().slice(0,160),Math.max(1,Math.min(30,limit)));}
  private searchAt(cursor:number,term:string,n:number,beforeAt?:number,afterAt?:number){
    if(!term)return [];
    const before=beforeAt??Number.MAX_SAFE_INTEGER,after=afterAt??0;
    if(!Number.isSafeInteger(before)||!Number.isSafeInteger(after)||before<after)return [];
    if([...term].length>=3){
      const literal='\"'+term.replaceAll('\"','\"\"')+'\"';
      return this.db.prepare(`SELECT m.* FROM goal_chat_fts f JOIN goal_chat_messages m ON m.rowid=f.rowid LEFT JOIN goal_chat_requests req ON req.reply_message_id=m.id LEFT JOIN goal_chat_messages parent ON parent.id=req.message_id
        WHERE goal_chat_fts MATCH ? AND COALESCE(parent.rowid,m.rowid)<? AND m.at BETWEEN ? AND ? ORDER BY rank,COALESCE(parent.rowid,m.rowid) DESC,m.rowid DESC LIMIT ?`).all(literal,cursor,after,before,n).map(row);
    }
    return this.db.prepare(`SELECT m.* FROM goal_chat_messages m LEFT JOIN goal_chat_requests req ON req.reply_message_id=m.id LEFT JOIN goal_chat_messages parent ON parent.id=req.message_id
      WHERE COALESCE(parent.rowid,m.rowid)<? AND m.at BETWEEN ? AND ? AND instr(lower(m.text),lower(?))>0 ORDER BY COALESCE(parent.rowid,m.rowid) DESC,m.rowid DESC LIMIT ?`).all(cursor,after,before,term,n).map(row);
  }
  recentBefore(id:string,limit:number){
    const r=this.db.prepare('SELECT rowid cursor FROM goal_chat_messages WHERE id=?').get(id);
    if(!r)return [];
    return this.db.prepare(`SELECT m.* FROM goal_chat_messages m LEFT JOIN goal_chat_requests req ON req.reply_message_id=m.id LEFT JOIN goal_chat_messages parent ON parent.id=req.message_id
      WHERE COALESCE(parent.rowid,m.rowid)<? ORDER BY COALESCE(parent.rowid,m.rowid) DESC,CASE m.role WHEN 'assistant' THEN 1 ELSE 0 END DESC,m.rowid DESC LIMIT ?`).all(Number(r.cursor),Math.max(1,Math.min(2048,limit))).map(row).reverse();
  }
}

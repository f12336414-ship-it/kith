import type {DatabaseSync} from 'node:sqlite';
import type {ChatAttachmentInput} from '../../contracts/types.js';
import type {SqliteArtifactStore} from './sqlite-artifacts.js';
import {validateChatAttachments} from '../../contracts/chat-attachment-policy.js';
import {SqliteGoalChatAttachments} from './sqlite-goal-chat-attachments.js';
import {randomUUID} from 'node:crypto';
import type {GoalChatClaim,GoalChatMessage,GoalChatPort,GoalChatProposal} from '../../contracts/goal-chat-types.js';
const row=(r:Record<string,unknown>):GoalChatMessage=>({id:String(r.id),role:r.role as GoalChatMessage['role'],text:String(r.text),at:Number(r.at)});
export class SqliteGoalChat implements GoalChatPort{
  private readonly attachments:SqliteGoalChatAttachments;
  constructor(private readonly db:DatabaseSync,artifacts?:SqliteArtifactStore){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_chat_messages(id TEXT PRIMARY KEY,role TEXT NOT NULL CHECK(role IN ('user','assistant')),text TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS goal_chat_requests(request_id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES goal_chat_messages(id),state TEXT NOT NULL CHECK(state IN ('queued','running','completed')),token TEXT,lease_until INTEGER,proposal_json TEXT,goal_id TEXT);
    CREATE VIRTUAL TABLE IF NOT EXISTS goal_chat_fts USING fts5(text,content='goal_chat_messages',content_rowid='rowid',tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS goal_chat_fts_insert AFTER INSERT ON goal_chat_messages BEGIN INSERT INTO goal_chat_fts(rowid,text) VALUES(new.rowid,new.text); END;
    CREATE TRIGGER IF NOT EXISTS goal_chat_fts_delete AFTER DELETE ON goal_chat_messages BEGIN INSERT INTO goal_chat_fts(goal_chat_fts,rowid,text) VALUES('delete',old.rowid,old.text); END;
    CREATE TRIGGER IF NOT EXISTS goal_chat_fts_update AFTER UPDATE ON goal_chat_messages BEGIN INSERT INTO goal_chat_fts(goal_chat_fts,rowid,text) VALUES('delete',old.rowid,old.text); INSERT INTO goal_chat_fts(rowid,text) VALUES(new.rowid,new.text); END;
    CREATE TABLE IF NOT EXISTS goal_chat_fts_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1));`);
    if(!this.db.prepare('SELECT 1 FROM goal_chat_fts_state').get()){this.db.exec("INSERT INTO goal_chat_fts(goal_chat_fts) VALUES('rebuild'); INSERT INTO goal_chat_fts_state VALUES(1);");}
    this.attachments=new SqliteGoalChatAttachments(db,artifacts);
  }
  private message(r:Record<string,unknown>){const m=row(r),a=this.attachments.metadata(m.id);return a.length?{...m,attachments:a}:m;}
  loadAttachments(messageId:string){return this.attachments.load(messageId);}
  earlierAttachment(id:string,messageId:string){return this.attachments.earlier(id,messageId);}
  attachment(id:string){return this.attachments.attachment(id);}
  attachmentsForGoal(id:string){return this.attachments.forGoal(id);}
  private tx<T>(f:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE');
    try{const v=f();this.db.exec('COMMIT');
      return v;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  submit(requestId:string,text:string,now:number,raw:readonly ChatAttachmentInput[]=[]){
    const attachments=validateChatAttachments(raw);
    if(!/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)||(!text.trim()&&!attachments.length)||text.length>24000||!Number.isSafeInteger(now)||now<0)return null;
    return this.tx(()=>{
      const old=this.db.prepare('SELECT m.* FROM goal_chat_requests r JOIN goal_chat_messages m ON m.id=r.message_id WHERE r.request_id=?').get(requestId);
      if(old)return old.text===text&&this.attachments.same(String(old.id),attachments)?this.message(old):null;
      const id=randomUUID();
      this.db.prepare("INSERT INTO goal_chat_messages VALUES(?,'user',?,?)").run(id,text,now);
      this.db.prepare("INSERT INTO goal_chat_requests VALUES(?,?,'queued',NULL,NULL,NULL,NULL)").run(requestId,id);
      this.attachments.save(id,attachments);
      return this.message({id,role:'user',text,at:now});
    });
  }
  claim(now:number){
    return this.tx(()=>{
      if(this.db.prepare("SELECT 1 FROM goal_chat_requests WHERE state='running' AND lease_until>?").get(now))return null;
      const r=this.db.prepare(`SELECT r.*,m.text FROM goal_chat_requests r JOIN goal_chat_messages m ON m.id=r.message_id
        WHERE r.state='queued' OR r.state='running' AND r.lease_until<=? ORDER BY m.rowid LIMIT 1`).get(now);
      if(!r)return null;
      const token=randomUUID();
      this.db.prepare("UPDATE goal_chat_requests SET state='running',token=?,lease_until=? WHERE request_id=?").run(token,now+60000,String(r.request_id));
      return {requestId:String(r.request_id),messageId:String(r.message_id),text:String(r.text),token,proposal:r.proposal_json?JSON.parse(String(r.proposal_json)):null};
    });
  }
  saveProposal(c:GoalChatClaim,proposal:GoalChatProposal,now:number){
    return this.db.prepare("UPDATE goal_chat_requests SET proposal_json=? WHERE request_id=? AND token=? AND state='running' AND lease_until>? AND proposal_json IS NULL").run(JSON.stringify(proposal),c.requestId,c.token,now).changes===1;
  }
  finish(c:GoalChatClaim,text:string,goalId:string|null,now:number){
    if(!text.trim()||text.length>24000)return false;
    return this.tx(()=>{
      if(this.db.prepare("UPDATE goal_chat_requests SET state='completed',token=NULL,lease_until=NULL,goal_id=? WHERE request_id=? AND token=? AND state='running' AND lease_until>?").run(goalId,c.requestId,c.token,now).changes!==1)return false;
      this.db.prepare("INSERT INTO goal_chat_messages VALUES(?,'assistant',?,?)").run(randomUUID(),text,now);
      return true;
    });
  }
  history(limit:number){return this.db.prepare('SELECT * FROM goal_chat_messages ORDER BY rowid DESC LIMIT ?').all(Math.max(1,Math.min(200,limit))).map(r=>this.message(r)).reverse();}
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
      return this.db.prepare('SELECT m.* FROM goal_chat_fts f JOIN goal_chat_messages m ON m.rowid=f.rowid WHERE goal_chat_fts MATCH ? AND m.rowid<? AND m.at BETWEEN ? AND ? ORDER BY rank,m.rowid DESC LIMIT ?').all(literal,cursor,after,before,n).map(r=>this.message(r));
    }
    return this.db.prepare('SELECT * FROM (SELECT * FROM goal_chat_messages WHERE rowid<? AND at BETWEEN ? AND ? ORDER BY rowid DESC LIMIT 2048) WHERE instr(lower(text),lower(?))>0 LIMIT ?').all(cursor,after,before,term,n).map(r=>this.message(r));
  }
  recentBefore(id:string,limit:number){
    const r=this.db.prepare('SELECT rowid cursor FROM goal_chat_messages WHERE id=?').get(id);
    return r?this.db.prepare('SELECT * FROM goal_chat_messages WHERE rowid<? ORDER BY rowid DESC LIMIT ?').all(Number(r.cursor),Math.max(1,Math.min(2048,limit))).map(r=>this.message(r)).reverse():[];
  }
}

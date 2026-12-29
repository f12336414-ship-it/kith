import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {ChatAttachmentInput} from '../../contracts/types.js';
import {GoalAttachmentUnavailable,goalTextAttachment} from '../../contracts/goal-attachment.js';
import type {GoalChatAttachment} from '../../contracts/goal-chat-types.js';
import {validateChatAttachments} from '../../contracts/chat-attachment-policy.js';
import {SqliteArtifactStore} from './sqlite-artifacts.js';
const digest=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
function bytes(a:ChatAttachmentInput){
  const data=Buffer.from(a.dataBase64,'base64');
  const head=data.subarray(0,12),tag=head.toString('ascii');
  if(a.mimeType==='image/png'&&!head.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||
    a.mimeType==='image/jpeg'&&(head[0]!==255||head[1]!==216||head[2]!==255)||
    a.mimeType==='image/gif'&&!/^GIF8[79]a/.test(tag)||
    a.mimeType==='image/webp'&&(!tag.startsWith('RIFF')||tag.slice(8,12)!=='WEBP')||
    a.mimeType==='application/pdf'&&!tag.startsWith('%PDF-'))throw Error('附件实际文件格式与声明类型不匹配');
  if(goalTextAttachment(a.mimeType))new TextDecoder('utf-8',{fatal:true}).decode(data);
  return data;
}
const meta=(r:Record<string,unknown>):GoalChatAttachment=>({id:String(r.id),name:String(r.name),mimeType:String(r.mime_type),bytes:Number(r.bytes)});
/** Existing local artifact store holds bytes, same Goal DB owns the immutable message relationship. */
export class SqliteGoalChatAttachments{
  constructor(private readonly db:DatabaseSync,private readonly artifacts?:SqliteArtifactStore){
    db.exec('CREATE TABLE IF NOT EXISTS goal_chat_attachments(id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES goal_chat_messages(id),ordinal INTEGER NOT NULL,name TEXT NOT NULL,mime_type TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,rel_path TEXT NOT NULL,UNIQUE(message_id,ordinal))');
  }
  metadata(messageId:string){return this.rows(messageId).map(meta);}
  private rows(messageId:string){return this.db.prepare('SELECT * FROM goal_chat_attachments WHERE message_id=? ORDER BY ordinal').all(messageId);}
  same(messageId:string,attachments:readonly ChatAttachmentInput[]){
    const rows=this.rows(messageId);
    return rows.length===attachments.length&&rows.every((r,i)=>r.name===attachments[i].name&&r.mime_type===attachments[i].mimeType&&r.sha256===digest(Buffer.from(attachments[i].dataBase64,'base64')));
  }
  save(messageId:string,attachments:readonly ChatAttachmentInput[]){
    if(attachments.length&&!this.artifacts)throw Error('Attachment storage unavailable');
    const payload=attachments.map(bytes);
    const insert=this.db.prepare('INSERT INTO goal_chat_attachments VALUES(?,?,?,?,?,?,?,?)');
    for(const [i,a] of attachments.entries()){
      const id=randomUUID(),data=payload[i],ext=a.name.split('.').at(-1)!;
      const rel=this.artifacts!.offloadArtifactBinary(messageId,id+'.'+ext,data);
      insert.run(id,messageId,i,a.name,a.mimeType,data.byteLength,digest(data),rel);
    }
  }
  private read(r:Record<string,unknown>){
    const found=this.artifacts?.readArtifactBinary(String(r.rel_path));
    return found&&found.data.byteLength===r.bytes&&digest(found.data)===r.sha256?found.data:null;
  }
  earlier(id:string,messageId:string){
    const row=this.db.prepare('SELECT a.id FROM goal_chat_attachments a JOIN goal_chat_messages m ON m.id=a.message_id WHERE a.id=? AND m.rowid<(SELECT rowid FROM goal_chat_messages WHERE id=?)').get(id,messageId);
    return row?this.attachment(String(row.id)):null;
  }
  attachment(id:string){
    const r=this.db.prepare('SELECT * FROM goal_chat_attachments WHERE id=?').get(id);
    if(!r)return null;
    const data=this.read(r);
    return data?{...meta(r),data}:null;
  }
  load(messageId:string):ChatAttachmentInput[]{
    return this.rows(messageId).map(r=>{
      const data=this.read(r);
      if(!data)throw new GoalAttachmentUnavailable('附件原件不存在或完整性校验失败；没有执行本次目标。');
      return {name:String(r.name),mimeType:String(r.mime_type),dataBase64:data.toString('base64')};
    });
  }
  forGoal(goalId:string){
    const row=this.db.prepare("SELECT message_id,proposal_json FROM goal_chat_requests WHERE goal_id=? OR json_extract(proposal_json,'$.definition.id')=? LIMIT 1").get(goalId,goalId);
    if(!row)return [];
    const files=this.load(String(row.message_id)),proposal=JSON.parse(String(row.proposal_json??'{}')),refs=proposal.attachmentRefs??[];
    if(!Array.isArray(refs)||files.length+refs.length>4||refs.some((id:unknown)=>typeof id!=='string'))throw new GoalAttachmentUnavailable('目标附件范围无效');
    for(const id of refs){
      const a=this.earlier(id,String(row.message_id));
      if(!a)throw new GoalAttachmentUnavailable('引用的历史附件不可用；未执行本次目标。');
      files.push({name:a.name,mimeType:a.mimeType,dataBase64:a.data.toString('base64')});
    }
    try{return validateChatAttachments(files);}catch{throw new GoalAttachmentUnavailable('目标引用的附件合计超限；原件保留，未执行目标。');}
  }
}

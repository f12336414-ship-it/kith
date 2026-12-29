import type {ChatAttachmentInput} from './types.js';
import type {GoalDefinition} from './goal-runtime-types.js';
export interface GoalChatAttachment{id:string;name:string;mimeType:string;bytes:number}
export interface GoalChatMessage{id:string;role:'user'|'assistant';text:string;at:number;attachments?:readonly GoalChatAttachment[]}
export type GoalChatProposal={kind:'reply';text:string}|{kind:'goal';definition:GoalDefinition;attachmentRefs?:readonly string[]};
export interface GoalChatClaim{requestId:string;messageId:string;text:string;token:string;proposal:GoalChatProposal|null}
export interface GoalChatPort{
  submit(requestId:string,text:string,now:number,attachments?:readonly ChatAttachmentInput[]):GoalChatMessage|null;
  earlierAttachment?(id:string,messageId:string):(GoalChatAttachment&{data:Uint8Array})|null;
  attachment?(id:string):(GoalChatAttachment&{data:Uint8Array})|null;
  loadAttachments?(messageId:string):readonly ChatAttachmentInput[];
  claim(now:number):GoalChatClaim|null;
  saveProposal(claim:GoalChatClaim,proposal:GoalChatProposal,now:number):boolean;
  finish(claim:GoalChatClaim,text:string,goalId:string|null,now:number):boolean;
  history(limit:number):readonly GoalChatMessage[];
  recentBefore(messageId:string,limit:number):readonly GoalChatMessage[];
  searchHistory?(query:string,limit:number):readonly GoalChatMessage[];
  searchBefore(messageId:string,query:string,limit:number,beforeAt?:number,afterAt?:number):readonly GoalChatMessage[];
}

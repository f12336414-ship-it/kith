import type {GoalDefinition} from './goal-runtime-types.js';
export interface GoalChatMessage{id:string;role:'user'|'assistant';text:string;at:number}
export type GoalChatProposal=
  |{kind:'reply';text:string}
  |{kind:'goal';definition:GoalDefinition}
  |{kind:'revise_goal';goalId:string;expectedRevision:number;definition:GoalDefinition;cadenceOnly:boolean}
  |{kind:'run_goal';goalId:string;title:string;triggerId:string}
  |{kind:'pause_goal';goalId:string;expectedRevision:number;title:string}
  |{kind:'resume_goal';goalId:string;expectedRevision:number;title:string};
export interface GoalChatClaim{requestId:string;messageId:string;text:string;token:string;proposal:GoalChatProposal|null;retryCount?:number}
export interface GoalChatPort{
  submit(requestId:string,text:string,now:number):GoalChatMessage|null;
  claim(now:number):GoalChatClaim|null;
  saveProposal(claim:GoalChatClaim,proposal:GoalChatProposal,now:number):boolean;
  defer?(claim:GoalChatClaim,retryAt:number):boolean;
  cancelQueued?(requestId:string):boolean;
  finish(claim:GoalChatClaim,text:string,goalId:string|null,now:number):boolean;
  getReply?(requestId:string):GoalChatMessage|null;
  getRequestState?(requestId:string):'queued'|'running'|'completed'|'cancelled'|null;
  history(limit:number):readonly GoalChatMessage[];
  recentBefore(messageId:string,limit:number):readonly GoalChatMessage[];
  searchHistory?(query:string,limit:number):readonly GoalChatMessage[];
  searchBefore(messageId:string,query:string,limit:number,beforeAt?:number,afterAt?:number):readonly GoalChatMessage[];
}

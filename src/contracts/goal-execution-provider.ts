import type {GoalSourceEvent} from './goal-event-trigger.js';
import type {ChatAttachmentInput} from './types.js';
import type {ModelPin} from './model-types.js';
import type {GoalAuthorizationRule,GoalEffectProof,VerifiedGoalOperation} from './goal-authority-types.js';
export interface GoalModelTool {name:string;description:string;inputSchema:Record<string,unknown>;invoke(args:Readonly<Record<string,unknown>>,signal:AbortSignal):Promise<unknown>}
export interface GoalModelResult{text:string;stopReason:string;modelSteps:number;toolCalls:number;inputTokens:number|null;outputTokens:number|null;durationMs:number}
export interface GoalPromptLimits{steps:number;outputTokens:number;toolCalls:number;outputFormat?:'json-object'}
export interface GoalProviderSession{
  pin:ModelPin;
  prompt(text:string,tools:readonly GoalModelTool[],limits:GoalPromptLimits,signal:AbortSignal,attachments?:readonly ChatAttachmentInput[]):Promise<GoalModelResult>;
  stop():Promise<{confirmed:boolean;evidence:string}>;
}
export interface GoalManagedAdapterTool{
  name:string;description:string;inputSchema:Record<string,unknown>;binding:{id:string;version:string};
  /** Host-trusted static target admission for dispatch; execution still requires the operation boundary. */
  acceptsTarget?(rule:Pick<GoalAuthorizationRule,'capability'|'target'|'targetMatch'>):boolean;
  classify(args:Readonly<Record<string,unknown>>,event?:GoalSourceEvent):{operation:VerifiedGoalOperation;logicalActionKey:string}|null;
  call(args:Readonly<Record<string,unknown>>,signal:AbortSignal,confirm:()=>boolean,context?:{attemptId:string;taskId:string;leaseToken:string;event?:GoalSourceEvent;canReadTarget?:(target:string)=>boolean;actionId?:string}):Promise<unknown>;
  matchesEffect?(operation:VerifiedGoalOperation):boolean;
  reconcileEffect?(operation:VerifiedGoalOperation,actionId:string,signal:AbortSignal,confirm:()=>boolean):Promise<GoalEffectProof>;
  verifyEffect?(args:Readonly<Record<string,unknown>>,result:unknown,signal:AbortSignal):Promise<GoalEffectProof>;
}
export interface GoalReadReceipt{attemptId:string;capability:string;bindingId:string;bindingVersion:string;target:string;result:string;argumentDigest?:string;risk?:VerifiedGoalOperation['risk'];at?:number}
export interface GoalEvidenceFact{ref:string;kind:'observation'|'artifact'|'read_receipt'|'action_receipt'|'task_acceptance';text:string;capability?:string}
export interface GoalEvidence{criteria:readonly string[];facts:readonly GoalEvidenceFact[];requiredCapabilities:readonly string[];requiresWrite:boolean}

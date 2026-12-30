import {goalRuleMatches,type GoalAuthorization,type OperationRisk} from '../contracts/goal-authority-types.js';
import type {EvidenceRequirement,GoalBrowserReadStatus,RecoveryMode,VerificationIssue} from '../contracts/goal-execution-provider.js';
export interface VisibleTaskReceiptInput{
  id:string;attempt:number;capability:string;bindingId:string;bindingVersion:string;target:string;
  argumentDigest:string;risk:string;observedAt:number;content:string;
  browserStatus?:GoalBrowserReadStatus;contentDigest?:string;truncated?:boolean;requirementIds?:readonly string[];
}
export interface PriorStagedArtifactSummary{
  attemptId:string;attemptNumber:number;artifactKey:string;content:string;digest:string;
}
/** Historical reads are retained immutable, narrowed against current Goal authority, never asserted as current state. */
export function visibleTaskReceipts(
  receipts:readonly VisibleTaskReceiptInput[],
  capabilities:readonly string[],
  root:GoalAuthorization|null,
  now:number,
  options?:{maxReceipts?:number;maxCharsPerReceipt?:number},
){
  if(!root||root.revokedAt!==null||now<root.validFrom||now>=root.validUntil)return [];
  const risks=['low','medium','high','critical'];
  const maxReceipts=Math.max(1,options?.maxReceipts??6);
  const maxChars=Math.max(1,options?.maxCharsPerReceipt??6000);
  return receipts.filter(r=>{
    if(!capabilities.includes(r.capability)||!risks.includes(r.risk))return false;
    const rules=root.rules.filter(rule=>goalRuleMatches(rule,{adapterId:r.bindingId,capability:r.capability,target:r.target,argumentDigest:r.argumentDigest,risk:r.risk as OperationRisk,effect:'read',verified:true,systemBoundary:'permitted'}));
    return !rules.some(rule=>rule.mode==='deny')&&rules.some(rule=>risks.indexOf(rule.maxRisk)>=risks.indexOf(r.risk));
  }).slice(0,maxReceipts).map(r=>{
    const sliced=r.content.length>maxChars;
    const truncated=sliced||r.truncated===true;
    return {
      ...r,
      content:sliced?r.content.slice(0,maxChars):r.content,
      ...(truncated?{truncated:true}:{}),
    };
  });
}
export function buildRepairContextText(input:{
  recoveryMode?:RecoveryMode|null;
  repairFeedback?:string|null;
  repairIssues?:readonly VerificationIssue[]|null;
  priorStagedArtifacts?:readonly PriorStagedArtifactSummary[];
  evidenceRequirements?:readonly EvidenceRequirement[];
  collectedRequirementIds?:readonly string[];
  maxPreviewChars?:number;
}):string{
  const lines:string[]=[];
  const collected=new Set(input.collectedRequirementIds??[]);
  if(input.recoveryMode==='collect_evidence'){
    lines.push('Bounded repair attempt (collect_evidence): read-only evidence collection only. External writes are disabled.');
  }else if(input.recoveryMode==='revise_output'){
    lines.push('Bounded repair attempt (revise_output): zero external tools. Revise the final output using existing evidence and prior staged drafts only.');
  }
  if(input.repairFeedback?.trim()){
    lines.push(`Repair feedback: ${input.repairFeedback.trim()}`);
  }
  if(input.repairIssues?.length){
    lines.push('Verification issues to address: '+JSON.stringify(input.repairIssues.map(issue=>({
      criterionId:issue.criterionId,
      code:issue.code,
      description:issue.description,
      missingEvidence:issue.missingEvidence.map(m=>({id:m.id,kind:m.kind,label:m.label,capability:m.capability,hint:m.hint})),
    }))));
  }
  if(input.evidenceRequirements?.length){
    lines.push('Evidence checklist: '+input.evidenceRequirements.map(req=>{
      const mark=collected.has(req.id)?'✓':'✗';
      const cap=req.capability?` [${req.capability}]`:'';
      const fresh=req.freshness&&req.freshness!=='any'?` (${req.freshness})`:'';
      return `${mark} ${req.label}${cap}${fresh}`;
    }).join(' | '));
  }
  if(input.priorStagedArtifacts?.length){
    const previewCap=Math.max(100,input.maxPreviewChars??1200);
    const manifests=input.priorStagedArtifacts.map(a=>({
      artifactKey:a.artifactKey,
      attemptNumber:a.attemptNumber,
      totalChars:a.content.length,
      digest:a.digest,
      preview:a.content.slice(0,previewCap),
    }));
    lines.push('Prior staged artifacts (drafts from earlier attempts; call read_prior_artifact to read full content before editing): '+JSON.stringify(manifests));
  }
  return lines.join('\n');
}

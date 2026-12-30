import {z} from 'zod';

import {decodeGoalObject,GoalModelOutputError} from '../../contracts/goal-model-output.js';
import type {VerificationDecision,VerificationIssue} from '../../contracts/goal-execution-provider.js';
export {readArtifactOutput,GoalModelOutputError} from '../../contracts/goal-model-output.js';

// Syntax/shape only. Authority, live evidence, lease, output identity and graph validity
// still belong to the domain services, even when the API claims to enforce structured output.
const nonempty=(max:number)=>z.string().min(1).max(max).refine(s=>s.trim().length>0);
const key=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const capability=z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/);
const criteria=z.array(nonempty(1000)).min(1).max(16);
const capabilities=z.array(capability).min(1).max(32);
const target=z.strictObject({capability,target:nonempty(2048),targetMatch:z.enum(['exact','origin']).optional()});
const authority=target.extend({maxRisk:z.enum(['low','medium','high','critical']),mode:z.enum(['automatic','notify','approve'])});
export const verificationIssueCodeSchema=z.enum([
  'missing_evidence','stale_evidence','incomplete_output','quality_insufficient',
  'effect_unknown','access_required','provider_unavailable','goal_conflict','budget_exhausted',
]);
export const evidenceRequirementSchema=z.strictObject({
  id:key,
  kind:z.enum(['structured_data','screenshot','link_list','text_report','action_receipt','read_receipt','custom']),
  label:nonempty(200),
  required:z.boolean(),
  capability:capability.optional(),
  freshness:z.enum(['any','same_business_day','current_attempt']).optional(),
  minItems:z.int().min(1).max(1000).optional(),
  hint:nonempty(500).optional(),
});
export const verificationIssueSchema=z.strictObject({
  criterionId:nonempty(128),
  code:verificationIssueCodeSchema,
  description:nonempty(2000),
  evidenceRefs:z.array(nonempty(2048)).max(128),
  missingEvidence:z.array(evidenceRequirementSchema).max(16),
});
export const intakeOutput=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('reply'),text:nonempty(12000)}),
  z.strictObject({kind:z.literal('goal'),title:nonempty(200),goalKind:z.enum(['once','recurring']),acceptance:criteria,capabilities,authorizationTargets:z.array(authority).max(16).optional()}),
  z.strictObject({kind:z.literal('revise_goal'),goalId:nonempty(200),title:nonempty(200).optional(),objective:nonempty(6000).optional(),acceptance:criteria.optional(),capabilities:capabilities.optional(),authorizationTargets:z.array(authority).max(16).optional()}),
  z.strictObject({kind:z.literal('run_goal'),goalId:nonempty(200)}),
  z.strictObject({kind:z.literal('pause_goal'),goalId:nonempty(200)}),
  z.strictObject({kind:z.literal('resume_goal'),goalId:nonempty(200)}),
]);
export const plannerOutput=z.strictObject({tasks:z.array(z.strictObject({key,objective:nonempty(6000),acceptance:criteria,
  capabilities:z.array(capability).min(1).max(16),dependsOn:z.array(key).max(32),effectRisk:z.enum(['read_only','possible_write']),
  maxAttempts:z.int().min(1).max(3),outputs:z.array(key).max(8).optional(),inputs:z.array(z.strictObject({taskKey:key,artifactKey:key})).max(16).optional(),
  evidenceRequirements:z.array(evidenceRequirementSchema).max(16).optional(),
  maxRecoveryRounds:z.int().min(0).max(2).optional(),
})).min(1).max(64)});
const verifierCriterion=z.strictObject({index:z.int().nonnegative(),passed:z.boolean(),
  refs:z.array(nonempty(2048)).max(128),reason:nonempty(6000)});
export const verifierOutput=z.strictObject({criteria:z.array(verifierCriterion).min(1).max(16)});
const verifierIssueInputSchema=z.strictObject({
  criterionId:z.union([nonempty(128),z.int().nonnegative().transform(String)]),
  code:verificationIssueCodeSchema,
  description:nonempty(2000),
  evidenceRefs:z.array(nonempty(2048)).max(128).default([]),
  missingEvidence:z.array(evidenceRequirementSchema).max(16).default([]),
});
const structuredDecisionOutput=z.strictObject({
  verdict:z.enum(['accepted','rejected','inconclusive']),
  summary:nonempty(6000),
  issues:z.array(verifierIssueInputSchema).max(32),
  criteria:z.array(verifierCriterion).min(1).max(16).optional(),
});
export const verifierDecisionOutput:z.ZodType<VerificationDecision>=z.union([
  structuredDecisionOutput,
  verifierOutput.transform((legacy):VerificationDecision=>{
    const failed=legacy.criteria.filter(c=>!c.passed);
    const verdict=failed.length===0?'accepted':'rejected';
    const issues:VerificationIssue[]=failed.map(c=>({
      criterionId:String(c.index),
      code:c.refs.length===0?'missing_evidence':'quality_insufficient',
      description:c.reason,
      evidenceRefs:c.refs,
      missingEvidence:[],
    }));
    const summary=failed.length===0
      ?`All ${legacy.criteria.length} verification criteria passed`
      :failed.map(c=>`[#${c.index}] ${c.reason}`).join('; ').slice(0,6000);
    return {verdict,summary,issues,criteria:legacy.criteria};
  }),
]);
export const legacyReviewOutput=z.strictObject({acceptance:criteria,capabilities,authorizationTargets:z.array(authority).max(32).optional(),
  triggerScopes:z.array(z.strictObject({triggerId:key,objective:nonempty(6000),acceptance:criteria,requiredCapabilities:capabilities,
    authorizationTargets:z.array(target).max(32).optional()})).max(16).optional()});
function formatZodIssuePaths(error:z.ZodError):string{
  const items:string[]=[];
  const walk=(issues:readonly z.core.$ZodIssue[])=>{
    for(const issue of issues){
      if(items.length>=6)return;
      if(issue.code==='invalid_union'&&Array.isArray((issue as {errors?:unknown[]}).errors)){
        const branches=(issue as {errors:readonly (readonly z.core.$ZodIssue[])[]}).errors;
        if(branches[0])walk(branches[0]);
        continue;
      }
      const path=issue.path.length?issue.path.join('.'):'<root>';
      items.push(`${path}(${issue.code})`);
    }
  };
  walk(error.issues);
  return items.join(', ');
}
export function readGoalModelOutput<T>(text:string,schema:z.ZodType<T>):T{
  const parsed=schema.safeParse(decodeGoalObject(text));
  if(!parsed.success){
    const detail=formatZodIssuePaths(parsed.error);
    throw new GoalModelOutputError(detail?`Invalid Goal model output shape: ${detail}`:'Invalid Goal model output shape');
  }
  return parsed.data;
}

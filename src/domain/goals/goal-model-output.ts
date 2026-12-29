import {z} from 'zod';

import {decodeGoalObject,GoalModelOutputError} from '../../contracts/goal-model-output.js';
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
})).min(1).max(64)});
export const verifierOutput=z.strictObject({criteria:z.array(z.strictObject({index:z.int().nonnegative(),passed:z.boolean(),
  refs:z.array(nonempty(2048)).max(128),reason:nonempty(6000)})).min(1).max(16)});
export const legacyReviewOutput=z.strictObject({acceptance:criteria,capabilities,authorizationTargets:z.array(authority).max(32).optional(),
  triggerScopes:z.array(z.strictObject({triggerId:key,objective:nonempty(6000),acceptance:criteria,requiredCapabilities:capabilities,
    authorizationTargets:z.array(target).max(32).optional()})).max(16).optional()});
export function readGoalModelOutput<T>(text:string,schema:z.ZodType<T>):T{
  const parsed=schema.safeParse(decodeGoalObject(text));
  if(!parsed.success)throw new GoalModelOutputError('Invalid Goal model output shape');
  return parsed.data;
}

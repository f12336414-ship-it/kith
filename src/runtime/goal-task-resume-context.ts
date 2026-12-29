import {goalRuleMatches,type GoalAuthorization,type OperationRisk} from '../contracts/goal-authority-types.js';
interface Receipt{id:string;attempt:number;capability:string;bindingId:string;bindingVersion:string;target:string;argumentDigest:string;risk:string;observedAt:number;content:string}
/** Historical reads are retained immutable, narrowed against current Goal authority, never asserted as current state. */
export function visibleTaskReceipts(receipts:readonly Receipt[],capabilities:readonly string[],root:GoalAuthorization|null,now:number){
  if(!root||root.revokedAt!==null||now<root.validFrom||now>=root.validUntil)return [];
  const risks=['low','medium','high','critical'];
  return receipts.filter(r=>{
    if(!capabilities.includes(r.capability)||!risks.includes(r.risk))return false;
    const rules=root.rules.filter(rule=>goalRuleMatches(rule,{adapterId:r.bindingId,capability:r.capability,target:r.target,argumentDigest:r.argumentDigest,risk:r.risk as OperationRisk,effect:'read',verified:true,systemBoundary:'permitted'}));
    return !rules.some(rule=>rule.mode==='deny')&&rules.some(rule=>risks.indexOf(rule.maxRisk)>=risks.indexOf(r.risk));
  }).slice(0,6).map(r=>({...r,content:r.content.slice(0,1600)}));
}

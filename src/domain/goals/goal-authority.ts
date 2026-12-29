import type {GoalAuthorization,OperationRisk,TaskAuthorization,VerifiedGoalOperation} from '../../contracts/goal-authority-types.js';
export const riskLevel=(r:OperationRisk)=>['low','medium','high','critical'].indexOf(r);
const value=(x:unknown,max=256):x is string=>typeof x==='string'&&x.trim().length>0&&x.length<=max;
const timestamp=(x:number)=>Number.isSafeInteger(x)&&x>=0;
function validOrigin(s:string){try{const u=new URL(s);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&u.origin===s.replace(/\/$/,'');}catch{return false;}}
export function validateGoalAuthorization(root:GoalAuthorization){
  if(!value(root.id)||!value(root.goalId)||!Number.isSafeInteger(root.revision)||root.revision<1||!Number.isSafeInteger(root.goalRevision)||root.goalRevision<1||
    !timestamp(root.validFrom)||!timestamp(root.validUntil)||root.validUntil<=root.validFrom||root.revokedAt!==null&&!timestamp(root.revokedAt)||
    !Array.isArray(root.rules)||!root.rules.length||root.rules.length>128||new Set(root.rules.map(r=>r.id)).size!==root.rules.length)throw Error('Invalid root authorization');
  for(const r of root.rules)if(!value(r.id)||!value(r.capability,128)||!value(r.target,2048)||riskLevel(r.maxRisk)<0||r.targetMatch!==undefined&&!['exact','origin'].includes(r.targetMatch)||r.targetMatch==='origin'&&!validOrigin(r.target)||!['automatic','notify','approve','deny'].includes(r.mode))throw Error('Invalid authorization rule');
}
export function validateTaskAuthorization(child:TaskAuthorization,root:GoalAuthorization,now:number){
  return value(child.id)&&child.rootId===root.id&&child.rootRevision===root.revision&&child.goalId===root.goalId&&child.goalRevision===root.goalRevision&&
    root.revokedAt===null&&now>=root.validFrom&&now<root.validUntil&&child.revokedAt===null&&timestamp(child.validUntil)&&child.validUntil>now&&child.validUntil<=root.validUntil&&
    riskLevel(child.maxRisk)>=0&&child.ruleIds.length>0&&new Set(child.ruleIds).size===child.ruleIds.length&&child.ruleIds.every(id=>root.rules.some(r=>r.id===id));
}
export function validOperation(op:VerifiedGoalOperation){
  return !!op&&op.verified===true&&op.systemBoundary==='permitted'&&value(op.adapterId)&&value(op.capability,128)&&value(op.target,2048)&&/^[a-f0-9]{64}$/.test(op.argumentDigest)&&riskLevel(op.risk)>=0&&['read','write'].includes(op.effect)&&
    (op.reviewPreview===undefined||typeof op.reviewPreview==='string'&&op.reviewPreview.length<=12000);
}

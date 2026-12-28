import type {GoalAuthorization,GoalOperationRequest,GoalOperationAdmission,TaskAuthorization} from '../contracts/goal-authority-types.js';
import {validateGoalAuthorization,validateTaskAuthorization,validOperation} from '../domain/goals/goal-authority.js';
interface AuthorityPort{
  installOwnerAuthorization(root:GoalAuthorization):boolean;
  restrictTaskAuthorization(child:TaskAuthorization,now:number,validate:typeof validateTaskAuthorization):boolean;
  authorize(req:GoalOperationRequest,valid:typeof validOperation,validate:typeof validateTaskAuthorization):GoalOperationAdmission;
}
export class GoalAuthorityService{
  constructor(private readonly port:AuthorityPort){}
  installOwnerAuthorization(root:GoalAuthorization){validateGoalAuthorization(root);return this.port.installOwnerAuthorization(root);}
  restrictToTask(child:TaskAuthorization,now:number){return this.port.restrictTaskAuthorization(child,now,validateTaskAuthorization);}
  authorize(req:GoalOperationRequest){return this.port.authorize(req,validOperation,validateTaskAuthorization);}
}

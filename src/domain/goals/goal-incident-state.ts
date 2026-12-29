import type {GoalIncidentState} from '../../contracts/goal-incident.js';
const edges:Record<GoalIncidentState,readonly GoalIncidentState[]>={
  observed:['investigating','mitigated','blocked','closed_unresolved'],
  investigating:['reproduced','mitigated','verifying','blocked','closed_unresolved'],
  reproduced:['mitigated','verifying','resolved','blocked','closed_unresolved'],
  mitigated:['investigating','verifying','resolved','blocked','closed_unresolved'],
  verifying:['investigating','resolved','blocked','closed_unresolved'],
  blocked:['investigating','mitigated','closed_unresolved'],
  resolved:[],closed_unresolved:[]
};
export const canMoveIncident=(from:GoalIncidentState,to:GoalIncidentState)=>edges[from].includes(to);

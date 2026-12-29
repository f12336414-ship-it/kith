import type {GoalIncidentState} from '../../contracts/goal-incident.js';
const edges:Record<GoalIncidentState,readonly GoalIncidentState[]>={observed:['investigating','mitigated','blocked'],investigating:['reproduced','mitigated','blocked'],reproduced:['mitigated','resolved','blocked'],mitigated:['investigating','resolved','blocked'],blocked:['investigating','mitigated'],resolved:[]};
export const canMoveIncident=(from:GoalIncidentState,to:GoalIncidentState)=>edges[from].includes(to);

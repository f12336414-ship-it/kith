/** Read-only projection of existing workstream goals and mission plans. Counters
 * describe durable receipts or plan-node settlement, never inferred success. */
export interface GoalOverview {
  id: string;
  kind: 'workstream' | 'mission';
  scopeId: string;
  parentGoalId?: string;
  title: string;
  objective: string;
  status: string;
  updatedAt: string;
  revision?: string;
  progress: { completed: number; total: number; latest?: { summary: string; at: string } };
  current?: { id: string; title: string; status: string; taskId?: string; worker?: {id:string;name:string}; waitingReason?: 'worker_unconfigured'|'worker_capacity' };
  next?: { title: string; at?: string };
  pendingDecision?: string;
  triggers?: Array<{id:string;kind:'schedule'|'monitor'|'event'|'wakeup';label:string;status:string;nextAt?:string}>;
  plan: { id: string; kind: 'recurring' | 'finite'; state: string; revision?: number };
  actions: { canTrigger: boolean; canPause: boolean; canResume: boolean };
}

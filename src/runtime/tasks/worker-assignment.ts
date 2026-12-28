import { hasWorkerModelRequest, workerMatchesTask, workerTaskModelPin, type WorkerAssignment, type WorkerProfile, type WorkerRepo } from '../../contracts/worker-types.js';
import type { TaskRepo } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import type { ResourceLockManager } from './resource-lock.js';

export type WorkerQueueReason = 'worker_unconfigured' | 'worker_capacity';
export type ClaimResult = { task: TaskRecord; keys: string[] } | { blockedKey?: string; reason?: WorkerQueueReason; retry?: boolean };

const active = new Set(['running', 'waiting_approval']);
const priority = (p: WorkerProfile): number => Number(p.mode !== 'general') * 4 + Number(Boolean(p.model)) * 2 + Number(p.id !== 'default');
const slotKey = (workerId: string, slot: number): string => `worker:${workerId}:${slot}`;

/** The existing lane remains the scheduler. A profile is a reusable capacity and
 * compatibility boundary; it never supplies a goal scope, task grant or memory. */
export function claimExecution(
  task: TaskRecord, keys: string[], live: Iterable<{ task: TaskRecord }>,
  deps: { taskRepo: TaskRepo; locks: ResourceLockManager; workerProfiles?: Pick<WorkerRepo, 'list'> },
): ClaimResult {
  const pin = workerTaskModelPin(task);
  if (!pin && hasWorkerModelRequest(task)) return { reason: 'worker_unconfigured' };
  if (!pin || !deps.workerProfiles) return tryClaim(task, keys, deps);
  const eligible = deps.workerProfiles.list().filter(p => workerMatchesTask(p, task))
    .sort((a, b) => priority(b) - priority(a) || a.id.localeCompare(b.id));
  if (!eligible.length) return { reason: 'worker_unconfigured' };
  const occupied = new Set<string>();
  const remember = (running: TaskRecord) => {
    const a = running.workerAssignment;
    if (a) occupied.add(slotKey(a.workerId, a.slot));
  };
  // Waiting for human approval still occupies a worker slot even when the
  // shared site/resource leases are temporarily released by the approval gate.
  for (const row of deps.taskRepo.listActive()) if (active.has(row.status)) remember(row);
  for (const row of live) remember(row.task);
  let blockedKey: string | undefined;
  for (const profile of eligible) {
    if ([...occupied].filter(key => key.startsWith(`worker:${profile.id}:`)).length >= profile.maxConcurrency) continue;
    for (let slot = 0; slot < profile.maxConcurrency; slot++) {
      const key = slotKey(profile.id, slot);
      if (occupied.has(key)) continue;
      const assignment: WorkerAssignment = {
        workerId: profile.id, workerName: profile.name, workerRole: profile.role,
        workerRevision: profile.revision, slot, assignedAt: new Date().toISOString(), model: pin,
      };
      const claim = tryClaim(task, [...keys, key].sort(), deps, assignment);
      if ('task' in claim || claim.retry) return claim;
      if (claim.blockedKey !== key) return claim; // a business resource, not worker capacity, is busy
      blockedKey = key;
    }
  }
  return { reason: 'worker_capacity', blockedKey };
}

function tryClaim(task: TaskRecord, keys: string[], deps: Pick<Parameters<typeof claimExecution>[3], 'taskRepo' | 'locks'>, assignment?: WorkerAssignment): ClaimResult {
  const locked = deps.locks.acquire(task.id, keys);
  if (!locked.acquired) return { blockedKey: locked.blockedBy?.resourceKey };
  try {
    if (deps.taskRepo.claim(task, assignment)) {
      if (!assignment) return {task,keys};
      const stored=deps.taskRepo.getById(task.id)?.workerAssignment;
      if (!stored || stored.workerId!==assignment.workerId || stored.slot!==assignment.slot || stored.workerRevision!==assignment.workerRevision) {
        deps.taskRepo.updateStatus(task.id,'needs_human_check',undefined,'model_review');
        throw new Error('Worker assignment was not durably claimed');
      }
      return {task:{...task,workerAssignment:stored},keys};
    }
    deps.locks.releaseAll(task.id);
    return { retry: true };
  } catch (err) {
    deps.locks.releaseAll(task.id);
    throw err;
  }
}

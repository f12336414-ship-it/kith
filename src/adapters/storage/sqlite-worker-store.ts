import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeWorkerInput, workerMatchesTask, workerTaskModelPin, type WorkerAssignment, type WorkerProfile, type WorkerProfileInput, type WorkerRepo, type WorkerRun } from '../../contracts/worker-types.js';
import type { ModelPin } from '../../contracts/model-types.js';
import type { TaskRecord } from '../../contracts/types.js';

function mapProfile(row: Record<string, unknown>): WorkerProfile {
  const {model,...rest} = normalizeWorkerInput(JSON.parse(String(row.profile_json)));
  return {...rest,...(model ? {model} : {}),id:String(row.id),revision:Number(row.revision),createdAt:String(row.created_at),updatedAt:String(row.updated_at)};
}

function mapRun(r: Record<string,unknown>): WorkerRun {
  return {runId:String(r.id),taskId:String(r.task_id),scopeId:String(r.scope_id),title:String(r.title),status:String(r.status) as WorkerRun['status'],
    assignedAt:String(r.assigned_at),...(r.finished_at ? {finishedAt:String(r.finished_at)} : {}),workerAssignment:JSON.parse(String(r.assignment_json))};
}

export class SqliteWorkerStore implements WorkerRepo {
  constructor(private readonly db: DatabaseSync) {}
  list(): WorkerProfile[] {
    return this.db.prepare('SELECT * FROM worker_profiles ORDER BY created_at,id').all().map(mapProfile);
  }
  get(id: string): WorkerProfile|null {
    const row=this.db.prepare('SELECT * FROM worker_profiles WHERE id=?').get(id);
    return row ? mapProfile(row) : null;
  }
  create(input: WorkerProfileInput): WorkerProfile {
    const spec=normalizeWorkerInput(input), now=new Date().toISOString(), id='worker_'+randomUUID();
    this.db.prepare('INSERT INTO worker_profiles VALUES (?,?,?,?,?)').run(id,JSON.stringify(spec),1,now,now);
    return this.get(id)!;
  }
  update(id: string, expectedRevision: number, input: Partial<WorkerProfileInput>): WorkerProfile | null {
    const current=this.get(id);
    if (!current || current.revision!==expectedRevision) return null;
    const spec=normalizeWorkerInput({...current,...input}), now=new Date().toISOString();
    if (this.db.prepare('UPDATE worker_profiles SET profile_json=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?')
      .run(JSON.stringify(spec),now,id,expectedRevision).changes!==1) return null;
    return this.get(id)!;
  }
  history(workerId: string, limit=30): WorkerRun[] {
    const take=Math.max(1,Math.min(200,Number.isFinite(limit)?Math.trunc(limit):30));
    return this.db.prepare('SELECT * FROM worker_runs WHERE worker_id=? ORDER BY assigned_at DESC,rowid DESC LIMIT ?').all(workerId,take).map(mapRun);
  }
  openRuns(workerId: string): WorkerRun[] {
    return this.db.prepare('SELECT * FROM worker_runs WHERE worker_id=? AND finished_at IS NULL ORDER BY assigned_at').all(workerId).map(mapRun);
  }
}

function samePin(a: ModelPin|undefined,b: ModelPin): boolean {
  return !!a && a.connectionId===b.connectionId && a.model===b.model && a.version===b.version && a.source===b.source && a.name===b.name
    && !!a.requiresBrowser===!!b.requiresBrowser && !!a.builtInOnly===!!b.builtInOnly && a.browserProfile===b.browserProfile;
}

/** Called inside task's claim transaction; it can never mint a broader task permission. */
export function reserveWorkerAttemptInTx(db: DatabaseSync, durable: TaskRecord, prepared: TaskRecord, requested: WorkerAssignment, now: string): WorkerAssignment | null {
  const profile = new SqliteWorkerStore(db).get(requested.workerId), pin=workerTaskModelPin(durable), preparedPin=workerTaskModelPin(prepared);
  if (!profile || !pin || !preparedPin || !workerMatchesTask(profile,durable) || !workerMatchesTask(profile,prepared) ||
      requested.workerRevision!==profile.revision || requested.workerName!==profile.name || requested.workerRole!==profile.role ||
      !Number.isInteger(requested.slot) || requested.slot<0 || requested.slot>=profile.maxConcurrency ||
      !samePin(preparedPin,pin) || !samePin(requested.model,pin)) return null;
  const key=`worker:${profile.id}:${requested.slot}`;
  if (!db.prepare('SELECT 1 FROM resource_locks WHERE resource_key=? AND owner_task_id=? AND lease_expires_at>?').get(key,durable.id,now)) return null;
  const active=db.prepare('SELECT COUNT(*) AS count FROM worker_runs WHERE worker_id=? AND finished_at IS NULL').get(profile.id);
  if (Number(active?.count??0)>=profile.maxConcurrency || db.prepare('SELECT 1 FROM worker_runs WHERE worker_id=? AND slot=? AND finished_at IS NULL').get(profile.id,requested.slot)) return null;
  const assignment={workerId:profile.id,workerName:profile.name,workerRole:profile.role,workerRevision:profile.revision,slot:requested.slot,assignedAt:now,model:pin};
  db.prepare('INSERT INTO worker_runs VALUES (?,?,?,?,?,?,?,?,?,NULL)').run('run_'+randomUUID(),profile.id,durable.id,durable.scopeId??'main',durable.title,
    'running',requested.slot,JSON.stringify(assignment),now);
  return assignment;
}

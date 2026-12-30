import type { ModelChoice, ModelPin } from './model-types.js';
import type { TaskCapabilityCeiling } from './task-control-types.js';

export interface WorkerRoutingRequirements {kind:string;sideEffect:boolean;effectStarted?:boolean;capabilityCeiling?:TaskCapabilityCeiling}
interface WorkerEligibleTask extends WorkerRoutingRequirements {payloadJson:string}

export type WorkerMode = 'general' | 'read_only' | 'specialist';
export interface WorkerProfileInput {
  name: string;
  role: string;
  enabled: boolean;
  maxConcurrency: number;
  model?: ModelChoice | null;
  offerModel?: boolean;
  mode: WorkerMode;
  taskKinds?: string[];
}
export interface WorkerProfile extends Omit<WorkerProfileInput,'model'> {
  id: string;
  revision: number;
  model?: ModelChoice;
  createdAt: string;
  updatedAt: string;
}
export interface WorkerAssignment {
  workerId: string;
  workerName: string;
  workerRole: string;
  workerRevision: number;
  slot: number;
  assignedAt: string;
  model?: ModelPin;
}
export interface WorkerRun {
  runId: string;
  taskId: string;
  scopeId: string;
  title: string;
  status: 'queued'|'running'|'waiting_approval'|'needs_human_check'|'done'|'failed'|'cancelled'|'interrupted';
  assignedAt: string;
  finishedAt?: string;
  workerAssignment: WorkerAssignment;
}
export interface WorkerRepo {
  list(): WorkerProfile[];
  get(id: string): WorkerProfile | null;
  create(input: WorkerProfileInput): WorkerProfile;
  update(id: string, expectedRevision: number, input: Partial<WorkerProfileInput>): WorkerProfile | null;
  history(workerId: string, limit?: number): WorkerRun[];
  openRuns(workerId: string): WorkerRun[];
}
export interface WorkerConnectionSummary {
  id: string; name: string; kind: 'acp' | 'api'; models: string[]; maxTasks: number;
}
export type WorkerOverview = WorkerProfile & {
  state: 'available' | 'busy' | 'disabled' | 'unconfigured';
  /** Observed live executions, distinct from durable occupied slots. */
  activeCount: number;
  occupiedCount: number;
  runs: WorkerRun[];
  unreconciledRuns: WorkerRun[];
  recentRuns: WorkerRun[];
};

export const DEFAULT_WORKER_ID = 'default';
export const MAX_WORKER_CONCURRENCY = 7;
const token = (value: unknown, max: number) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
const roleSlug = (raw: string) => raw.trim().toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,48);

export function normalizeWorkerInput(input: WorkerProfileInput): WorkerProfileInput {
  if (!input || !token(input.name,80) || !token(input.role,80) || typeof input.enabled !== 'boolean' ||
    !Number.isInteger(input.maxConcurrency) || input.maxConcurrency < 1 || input.maxConcurrency > MAX_WORKER_CONCURRENCY ||
    !['general','read_only','specialist'].includes(input.mode)) throw new Error('无效 Worker 名称、角色、模式或并发上限（1–7）');
  if (input.mode === 'specialist' && !roleSlug(input.role)) throw new Error('专业角色需包含可匹配的英文/数字角色标识');
  if (input.model != null && (!token(input.model.connectionId,160) || typeof input.model.model !== 'string' || input.model.model.length > 200)) throw new Error('无效 Worker 模型');
  if (input.offerModel !== undefined && typeof input.offerModel !== 'boolean') throw new Error('无效 Worker 模型提供设置');
  if (input.taskKinds !== undefined && (!Array.isArray(input.taskKinds) || input.taskKinds.length > 32 ||
    input.taskKinds.some(k => typeof k !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(k)))) throw new Error('无效任务类型限制');
  return {name:input.name.trim(),role:input.role.trim(),enabled:input.enabled,maxConcurrency:input.maxConcurrency,mode:input.mode,
    ...(input.model ? {model:{connectionId:input.model.connectionId.trim(),model:input.model.model.trim()}, ...(input.offerModel?{offerModel:true}:{})} : {}),
    ...(input.taskKinds?.length ? {taskKinds:[...new Set(input.taskKinds)]} : {})};
}

export function hasWorkerModelRequest(task: WorkerEligibleTask): boolean {
  try {
    const p=JSON.parse(task.payloadJson);
    return task.kind!=='system-sandbox' && typeof p?.sandboxCommand!=='string' && !!p && Object.hasOwn(p,'_model');
  } catch { return true; }
}

/** The host stamps _model on dispatch after stripping untrusted reserved keys. Never infer assignment or capabilities from payload. */
export function workerTaskModelPin(task: WorkerEligibleTask): ModelPin | undefined {
  try {
    const p = JSON.parse(task.payloadJson), m = p?._model;
    if (task.kind === 'system-sandbox' || typeof p?.sandboxCommand === 'string' || !m || !token(m.connectionId,160) ||
      !token(m.name,160) || typeof m.model !== 'string' || m.model.length > 200 || !Number.isInteger(m.version) || m.version < 1 ||
      !['default','workstream','once','worker'].includes(m.source)) return;
    return {connectionId:m.connectionId,model:m.model,name:m.name,version:m.version,source:m.source,
      ...(m.requiresBrowser === true ? {requiresBrowser:true} : {}),...(m.builtInOnly === true ? {builtInOnly:true} : {}),
      ...(typeof m.browserProfile === 'string' ? {browserProfile:m.browserProfile} : {})};
  } catch { return; }
}

export function workerMatchesTask(profile: WorkerProfile, task: WorkerEligibleTask): boolean {
  const pin = workerTaskModelPin(task);
  return !!pin && workerMatchesRequirements(profile,task) && (!profile.model || (profile.model.connectionId===pin.connectionId && profile.model.model===pin.model));
}

export function workerMatchesRequirements(profile:WorkerProfile,task:WorkerRoutingRequirements):boolean {
  if (!profile.enabled || profile.taskKinds?.length && !profile.taskKinds.includes(task.kind)) return false;
  if (profile.mode === 'general') return true;
  const ceiling = task.capabilityCeiling;
  if (profile.mode === 'read_only') return ceiling?.readOnly === true && task.sideEffect === false && task.effectStarted !== true;
  return profile.mode === 'specialist' && task.kind === 'temp-worker' && ceiling?.ephemeralWorker === true && ceiling.denyPlatformWrites === true
    && typeof ceiling.tempRole === 'string' && !!roleSlug(profile.role) && roleSlug(profile.role) === ceiling.tempRole;
}

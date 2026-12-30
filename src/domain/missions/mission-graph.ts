import {
  DEFAULT_MAX_MISSION_NODES,
  DEFAULT_MISSION_ACCEPTANCE_CRITERIA,
  DEFAULT_MAX_NODE_RETRIES,
  type CreateMissionInput,
  type MissionNodeRecord,
  type MissionStatus,
} from '../../contracts/mission-types.js';
import { projectSlug } from '../../kernel/project-slug.js';

const NODE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface NormalizedMissionStep {
  nodeKey: string;
  title: string;
  objective: string;
  acceptanceCriteria: string[];
  workerType: 'workstream' | 'temp';
  targetSlug?: string;
  tempRole?: string;
  dependsOn: string[];
  maxRetries: number;
}

export interface UpstreamDeliverable {
  nodeKey: string;
  title: string;
  workerType: 'workstream' | 'temp';
  owner: string;
  summary: string;
  artifacts: string[];
}

export function normalizeRoleSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'temp-specialist';
}

function clampRetries(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(DEFAULT_MAX_NODE_RETRIES, Math.trunc(value)));
}

function normalizeStep(rawInput: unknown, defaultRetries: number): NormalizedMissionStep {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new Error('Each mission step must be an object');
  }
  const raw = rawInput as Record<string, unknown>;
  if (typeof raw.nodeKey !== 'string') {
    throw new Error('Mission step requires string nodeKey');
  }
  const nodeKey = raw.nodeKey.trim().toLowerCase();
  if (!NODE_KEY_RE.test(nodeKey)) {
    throw new Error(`Invalid mission nodeKey "${raw.nodeKey}": expected [a-z0-9][a-z0-9_-]{0,31}`);
  }
  if (typeof raw.title !== 'string' || typeof raw.objective !== 'string') {
    throw new Error(`Mission step "${nodeKey}" requires string title and objective`);
  }
  const title = raw.title.trim();
  const objective = raw.objective.trim();
  if (!title || !objective) {
    throw new Error(`Mission step "${nodeKey}" requires non-empty title and objective`);
  }
  if (title.length > 100) {
    throw new Error(`Mission step "${nodeKey}" title exceeds 100 characters`);
  }
  if (objective.length > 2000) {
    throw new Error(`Mission step "${nodeKey}" objective exceeds 2000 characters`);
  }
  if (raw.workerType !== 'workstream' && raw.workerType !== 'temp') {
    throw new Error(`Mission step "${nodeKey}" has invalid workerType`);
  }
  let targetSlug: string | undefined;
  let tempRole: string | undefined;
  if (raw.workerType === 'workstream') {
    if (typeof raw.targetSlug !== 'string' || !raw.targetSlug.trim()) {
      throw new Error(`Workstream step "${nodeKey}" requires targetSlug`);
    }
    const slugRaw = raw.targetSlug.trim();
    if (slugRaw.length > 64) throw new Error(`Workstream step "${nodeKey}" targetSlug exceeds 64 characters`);
    targetSlug = projectSlug(slugRaw);
  } else {
    if (typeof raw.tempRole !== 'string' || !raw.tempRole.trim()) {
      throw new Error(`Temp worker step "${nodeKey}" requires tempRole`);
    }
    const roleRaw = raw.tempRole.trim();
    if (roleRaw.length > 64) throw new Error(`Temp worker step "${nodeKey}" tempRole exceeds 64 characters`);
    tempRole = normalizeRoleSlug(roleRaw);
  }
  if (raw.dependsOn !== undefined && (!Array.isArray(raw.dependsOn) || !raw.dependsOn.every((d) => typeof d === 'string'))) {
    throw new Error(`Mission step "${nodeKey}" dependsOn must be an array of strings`);
  }
  const dependsOn = [...new Set(((raw.dependsOn as string[] | undefined) ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean))];
  const rawCriteria = raw.acceptanceCriteria;
  if (rawCriteria !== undefined && (!Array.isArray(rawCriteria) || rawCriteria.length < 1 || rawCriteria.length > 6
      || !rawCriteria.every(v => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 300))) {
    throw new Error(`Mission step "${nodeKey}" acceptanceCriteria must have 1..6 nonempty entries of at most 300 characters`);
  }
  const acceptanceCriteria = rawCriteria === undefined ? [...DEFAULT_MISSION_ACCEPTANCE_CRITERIA]
    : [...new Set((rawCriteria as string[]).map(v => v.trim()))];
  return {
    nodeKey,
    title,
    objective,
    acceptanceCriteria,
    workerType: raw.workerType,
    targetSlug,
    tempRole,
    dependsOn,
    maxRetries: clampRetries(raw.maxRetries, defaultRetries),
  };
}

export function validateMissionPlan(
  input: CreateMissionInput,
  maxNodes = DEFAULT_MAX_MISSION_NODES,
): { title: string; goal: string; maxRetries: number; steps: NormalizedMissionStep[] } {
  if (!input || typeof input !== 'object') throw new Error('Mission input must be an object');
  if (typeof input.title !== 'string' || typeof input.goal !== 'string') {
    throw new Error('Mission requires string title and goal');
  }
  const title = input.title.trim();
  const goal = input.goal.trim();
  if (!title || !goal) throw new Error('Mission requires non-empty title and goal');
  if (title.length > 100) throw new Error('Mission title exceeds 100 characters');
  if (goal.length > 1000) throw new Error('Mission goal exceeds 1000 characters');
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    throw new Error('Mission requires at least one step');
  }
  if (input.steps.length > maxNodes) {
    throw new Error(`Mission exceeds limit of ${maxNodes} steps (got ${input.steps.length})`);
  }
  const maxRetries = clampRetries(input.maxRetries, DEFAULT_MAX_NODE_RETRIES);
  const steps = input.steps.map((s) => normalizeStep(s, maxRetries));
  const byKey = new Map<string, NormalizedMissionStep>();
  for (const step of steps) {
    if (byKey.has(step.nodeKey)) throw new Error(`Duplicate mission nodeKey: ${step.nodeKey}`);
    byKey.set(step.nodeKey, step);
  }
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const step of steps) {
    inDegree.set(step.nodeKey, step.dependsOn.length);
    for (const dep of step.dependsOn) {
      if (dep === step.nodeKey) throw new Error(`Mission step "${step.nodeKey}" cannot depend on itself`);
      if (!byKey.has(dep)) throw new Error(`Mission step "${step.nodeKey}" references unknown dependency "${dep}"`);
      const list = dependents.get(dep) ?? [];
      list.push(step.nodeKey);
      dependents.set(dep, list);
    }
  }
  const queue = steps.filter((s) => (inDegree.get(s.nodeKey) ?? 0) === 0).map((s) => s.nodeKey);
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const next of dependents.get(cur) ?? []) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (visited !== steps.length) {
    throw new Error('Mission dependency graph contains a cycle');
  }
  return { title, goal, maxRetries, steps };
}

export function findReadyNodes(nodes: readonly MissionNodeRecord[]): MissionNodeRecord[] {
  const statusByKey = new Map(nodes.map((n) => [n.nodeKey, n.status]));
  return nodes.filter((node) => {
    if (node.status !== 'pending') return false;
    return node.dependsOn.every((dep) => statusByKey.get(dep) === 'done');
  });
}

export function evaluateMissionState(nodes: readonly MissionNodeRecord[]): Extract<MissionStatus, 'active' | 'paused' | 'done' | 'failed' | 'cancelled'> {
  if (nodes.length === 0) return 'done';
  if (nodes.some((n) => n.status === 'needs_review')) return 'paused';
  if (nodes.every((n) => n.status === 'cancelled')) return 'cancelled';
  if (nodes.some((n) => n.status === 'done') && nodes.every((n) => n.status === 'done' || n.status === 'skipped')) {
    return 'done';
  }
  if (nodes.some((n) => n.status === 'running')) return 'active';
  if (findReadyNodes(nodes).length > 0) return 'active';
  if (nodes.some((n) => n.status === 'failed')) return 'failed';
  if (nodes.some((n) => n.status === 'cancelled')) return 'cancelled';
  return 'failed';
}

export function buildUpstreamDeliverables(
  node: MissionNodeRecord,
  allNodes: readonly MissionNodeRecord[],
): UpstreamDeliverable[] {
  const byKey = new Map(allNodes.map((n) => [n.nodeKey, n]));
  const deliverables: UpstreamDeliverable[] = [];
  for (const depKey of node.dependsOn) {
    const dep = byKey.get(depKey);
    if (!dep || dep.status !== 'done') continue;
    deliverables.push({
      nodeKey: dep.nodeKey,
      title: dep.title,
      workerType: dep.workerType,
      owner: dep.workerType === 'workstream' ? `ws:${dep.targetSlug}` : `temp:${dep.tempRole}`,
      summary: (dep.outputSummary ?? '').slice(0, 2000),
      artifacts: [...dep.outputArtifacts],
    });
  }
  return deliverables;
}

import { assessMissionAttempt, missionTaskMatchesNode } from '../../contracts/mission-evidence.js';
import type { MissionDetailRecord } from '../../contracts/mission-types.js';
import {
  buildTempRoleRunEntry, convergeMissionState, dispatchReadyMissionNodes, extractMissionArtifacts,
  summarizeMissionReceipt, type MissionDispatchDeps,
} from './mission-dispatch.js';

/** Re-evaluate original durable evidence, never override a worker report or mint a new attempt. */
export function reviewMissionNode(deps: MissionDispatchDeps, missionId: string, nodeId: string): MissionDetailRecord | null {
  const detail = deps.missionRepo.getMissionDetail(missionId);
  if (!detail) return null;
  const node = detail.nodes.find(n => n.id === nodeId);
  if (!node) return null;
  if (detail.mission.status !== 'paused' || node.status !== 'needs_review' || !node.taskId) return detail;
  const task = deps.tasks.inspectTask(node.taskId);
  if (!missionTaskMatchesNode(task,node)) return detail;
  const result = assessMissionAttempt(task,deps.listTaskActions(node.taskId));
  if (result.status !== 'done' || !result.receipt) return detail;
  const receipt = result.receipt;
  const firstPass = extractMissionArtifacts(receipt,undefined,missionId,node.nodeKey,deps.verifyArtifact);
  if (receipt.artifactPath && !firstPass.includes(receipt.artifactPath.trim())) return detail;
  const raw = receipt.artifactPath ? deps.readArtifact?.(receipt.artifactPath) ?? undefined : receipt.summary;
  const artifacts = extractMissionArtifacts(receipt,raw,missionId,node.nodeKey,deps.verifyArtifact);
  if (receipt.artifactPath && !artifacts.includes(receipt.artifactPath.trim())) return detail;
  const summary = summarizeMissionReceipt(receipt);
  const committed = deps.missionRepo.settleNodeAttempt({nodeId,expectedTaskId:node.taskId,expectedState:'needs_review',
    status:'done',finishedAt:receipt.finishedAt,outputSummary:summary,outputArtifacts:artifacts,
    tempRoleRecord:buildTempRoleRunEntry(node,node.taskId,'done',summary,artifacts,receipt.finishedAt)});
  if (committed && convergeMissionState(deps,missionId) === 'active') {
    deps.eventBus.emit('mission.updated',{missionId,status:'active',summary:node.nodeKey+' 复核完成'});
    dispatchReadyMissionNodes(deps,missionId);
  }
  return deps.missionRepo.getMissionDetail(missionId);
}

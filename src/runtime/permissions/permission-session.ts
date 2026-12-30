import path from 'node:path';
import { isPlanWorker } from './worker-authority.js';
import { applyMailMandate, type MailGateServices } from './mail-approval.js';
import { applyCsdnMandate, type CsdnGateServices } from './csdn-approval.js';
import type { ApprovalNotice, PermissionJournal, RuleMatch } from '../../contracts/permissions.js';
import type { MemoryConstraintCheckInput, MemoryConstraintCheckResult } from '../../contracts/memory-constraints.js';
import type { PermissionRequest, TaskRecord } from '../../contracts/types.js';
import { matchRule, privateNotice } from './permission-match.js';
import { decideTaskPermission, type PermissionContext, type PermissionVerdict } from './permission-policy.js';
import type { ActionLookup } from './permission-target.js';
import { restrictAutonomy } from '../workstreams/workstream-context.js';

export interface PermissionServices extends MailGateServices, CsdnGateServices {
  getNotices?: () => readonly ApprovalNotice[] | undefined;
  journal?: PermissionJournal;
  lookup?: ActionLookup;
  autonomy?: (scope: string) => string | undefined;
  workstreamStatus?: (scope: string) => string | undefined;
  recordChatNotice?: (scope: string, text: string) => void;
  resolveWorkId?: (slug: string) => string | undefined;
  isTaskPlanActive?: (task: TaskRecord) => boolean;
  checkMemoryConstraint?: (input: MemoryConstraintCheckInput) => MemoryConstraintCheckResult | null;
}

export function taskLimits(task: TaskRecord, autonomy?: PermissionServices['autonomy'], workstreamStatus?: PermissionServices['workstreamStatus']) {
  const scopeId = task.scopeId ?? 'main';
  const work = task.kind === 'workstream-step';
  const payload = work || task.kind === 'system-sandbox' || task.kind === 'ops' ? JSON.parse(task.payloadJson || '{}') : {};
  const current = autonomy ? autonomy(scopeId) : payload.autonomy;
  const ceiling = task.capabilityCeiling;
  const ephemeralWorker = Boolean(ceiling?.ephemeralWorker);
  const previewOnly = Boolean(ceiling?.previewOnly || payload.previewOnly === true);
  const explicitLimit = typeof payload.autonomyLimit === 'string' ? payload.autonomyLimit : undefined;
  let effective = explicitLimit
    ? restrictAutonomy(explicitLimit, current)
    : (work ? restrictAutonomy(payload.autonomy, current) : current);
  if (ceiling?.autonomy) effective = restrictAutonomy(ceiling.autonomy, effective ?? ceiling.autonomy);
  const wsStatus = scopeId.startsWith('ws:') && scopeId !== 'ws:discovery' ? workstreamStatus?.(scopeId) : undefined;
  const inactive = wsStatus !== undefined && wsStatus !== 'active';
  const full = !ephemeralWorker && !inactive && !previewOnly && !ceiling?.readOnly && (work ? effective === 'full' : Boolean(scopeId !== 'main' && autonomy && effective === 'full'));
  const readOnly = Boolean(ceiling?.readOnly || payload.recoveryMode === 'reconcile_readonly' || inactive);
  const denyPlatformWrites = Boolean(ephemeralWorker || previewOnly || readOnly || ceiling?.denyPlatformWrites || inactive);
  const monitorPlatform = typeof payload.monitorPlatform === 'string' && payload.monitorPlatform.trim()
    ? payload.monitorPlatform.trim()
    : undefined;
  return {
    scopeId, fullWorkstream: full, limited: ephemeralWorker || inactive || previewOnly || (work ? !full : scopeId !== 'main' && effective !== 'full'),
    readOnly, denyPlatformWrites, ephemeralWorker,
    monitorProbe: task.kind === 'system-sandbox' && payload.systemSource === 'monitor',
    monitorPlatform,
  };
}

const routingNotification = ({ notification, notificationSource }: RuleMatch) => ({ notification, notificationSource });

/**
 * Unified 4-stage permission pipeline:
 * 1. Host constructs ActionIntent + enforces system hard floor (`decideTaskPermission`)
 * 2. User explicit restrictions (`checkMemoryConstraint`) — always outrank business mandates
 * 3. Controlled business mandate match (`mail.send`, `csdn.draft`, `csdn.publish`) — ONLY when `intent.verifiable && intent.grantable`
 * 4. Orthogonal notification routing (`notify_after` / `ApprovalNotice`)
 */
export class PermissionSession {
  constructor(private readonly services: PermissionServices) {}

  evaluate(task: TaskRecord, req: PermissionRequest, ctx: PermissionContext, excludeReservation?: string): PermissionVerdict {
    const notices = this.services.getNotices?.() ?? [];
    const limits = taskLimits(task, this.services.autonomy, this.services.workstreamStatus);
    let allowedReadRoots = ctx.allowedReadRoots;
    if (limits.ephemeralWorker && !allowedReadRoots) {
      const baseRoots = [...(ctx.allowedWriteRoots ?? task.capabilityCeiling?.allowedWriteRoots ?? [])];
      if (ctx.workspaceDir && task.capabilityCeiling?.missionId) {
        baseRoots.push(path.resolve(ctx.workspaceDir, 'artifacts', 'missions', task.capabilityCeiling.missionId));
      }
      allowedReadRoots = baseRoots;
    }

    // Stage 1: Host ActionIntent + system hard floor.
    let v = decideTaskPermission(req, { ...ctx, ...limits, planWorker: isPlanWorker(task), allowedReadRoots, lookup: this.services.lookup, notices });
    const needsPolicy = v.facts.rules.some((rule) => rule !== 'read' && rule !== 'action');
    if (v.decision !== 'deny' && needsPolicy && !this.services.checkMemoryConstraint) {
      return { ...v, decision: 'deny' as const, source: 'DENY_SYSTEM', detail: '本地执行策略服务不可用', reason: '本地执行策略服务不可用' };
    }
    if (v.decision === 'deny') return v;

    // Stage 2: Controlled business mandate match (strictly gated on host-verified grantable ActionIntent).
    if (v.intent.verifiable && v.intent.grantable) {
      if (v.intent.operation === 'mail.send') {
        v = applyMailMandate(v, task.id, req, this.services.mailMandates, excludeReservation);
      } else if (v.intent.operation === 'csdn.draft' || v.intent.operation === 'csdn.publish') {
        v = applyCsdnMandate(v, task.id, req, this.services.csdnMandates, excludeReservation);
      }
    }
    if (v.decision === 'deny' || !this.services.checkMemoryConstraint) return v;

    // Stage 3: User explicit restrictions (localConstraints) always dominate or tighten mandates.
    let ask: PermissionVerdict | undefined;
    const slug = limits.scopeId.startsWith('ws:') ? limits.scopeId.slice(3) : undefined;
    for (const rule of v.facts.rules) {
      try {
        const hit = this.services.checkMemoryConstraint({
          scopeId: limits.scopeId,
          workId: slug ? this.services.resolveWorkId?.(slug) : undefined,
          rule,
          toolName: req.toolName,
          platform: v.facts.platform,
          account: rule === 'mail' ? (req.rawInput as { account?: string })?.account?.toLowerCase() : v.facts.account,
          unverifiedExternal: !v.intent.verifiable && (
            rule === 'externalTool'
            || (rule === 'restricted' && !v.tool)
            || (rule === 'sandbox' && (req.rawInput as { allowNetwork?: boolean })?.allowNetwork === true)
          ),
          rawInput: req.rawInput,
        });
        if (hit?.decision === 'deny') {
          return { ...v, rule, decision: 'deny', source: '本地执行策略', reason: hit.reason, detail: hit.reason };
        }
        if (hit?.decision === 'ask' && (v.decision === 'allow' || v.decision === 'ask')) {
          const routing = matchRule(rule, v.facts, notices);
          if (ask) ask = { ...ask, ...privateNotice(ask, routing) };
          else {
            ask = {
              ...v, rule, decision: 'ask', source: '本地执行策略', reason: hit.reason, detail: hit.reason,
              ...(v.decision === 'ask' ? privateNotice(v, routing) : routingNotification(routing)),
            };
          }
        }
      } catch {
        return { ...v, rule, decision: 'deny', source: 'DENY_SYSTEM', reason: '本地执行策略无法验证', detail: '本地执行策略无法验证' };
      }
    }
    return ask ?? v;
  }
}

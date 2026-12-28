import path from 'node:path';
import { applyMailMandate, type MailGateServices } from './mail-approval.js';
import {
  ApprovalConfigError, DEFAULT_APPROVALS, type ApprovalPolicy, type PermissionJournal,
} from '../../contracts/permissions.js';
import type { MemoryConstraintCheckInput, MemoryConstraintCheckResult } from '../../contracts/memory-constraints.js';
import type { PermissionRequest, TaskRecord } from '../../contracts/types.js';
import { stableJson } from '../../kernel/stable-json.js';
import { decideTaskPermission, type PermissionContext, type PermissionVerdict } from './permission-policy.js';
import { canReuse, targetKey } from './permission-match.js';
import type { ActionLookup } from './permission-target.js';
import { restrictAutonomy } from '../workstreams/workstream-context.js';

export interface PermissionServices extends MailGateServices {
  getPolicy?: () => ApprovalPolicy | undefined;
  savePolicy?: (policy: ApprovalPolicy) => void;
  journal?: PermissionJournal;
  lookup?: ActionLookup;
  autonomy?: (scope: string) => string | undefined;
  workstreamStatus?: (scope: string) => string | undefined;
  recordChatNotice?: (scope: string, text: string) => void;
  resolveWorkId?: (slug: string) => string | undefined;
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

// A settings change invalidates temporary grants even before the task is finished.
export class PermissionSession {
  private grants = new Map<string, Map<string, string>>();
  constructor(private readonly services: PermissionServices) {}
  private policy() { return this.services.getPolicy?.() ?? DEFAULT_APPROVALS; }
  clear(id?: string) {
    if (id) this.grants.delete(id);
    else this.grants.clear();
  }

  evaluate(task: TaskRecord, req: PermissionRequest, ctx: PermissionContext, excludeMailReservation?: string) {
    const policy = this.policy();
    const limits = taskLimits(task, this.services.autonomy, this.services.workstreamStatus);
    let allowedReadRoots = ctx.allowedReadRoots;
    if (limits.ephemeralWorker && !allowedReadRoots) {
      const baseRoots = [...(ctx.allowedWriteRoots ?? task.capabilityCeiling?.allowedWriteRoots ?? [])];
      if (ctx.workspaceDir && task.capabilityCeiling?.missionId) {
        baseRoots.push(path.resolve(ctx.workspaceDir, 'artifacts', 'missions', task.capabilityCeiling.missionId));
      }
      allowedReadRoots = baseRoots;
    }
    let v = decideTaskPermission(req, { ...ctx, ...limits, allowedReadRoots, lookup: this.services.lookup, policy });
    if (v.tool === 'kith_send_email' && v.decision !== 'deny' && !this.services.checkMemoryConstraint) {
      return { ...v, decision: 'deny' as const, source: 'DENY_SYSTEM', detail: '本地执行策略服务不可用', reason: '本地执行策略服务不可用' };
    }
    v = applyMailMandate(v, task.id, req, this.services.mailMandates, excludeMailReservation);
    if (v.decision === 'ask' && canReuse(v.facts, v.rule)) {
      const value = this.grants.get(task.id)?.get(targetKey(v.facts) + v.rule);
      if (value && value === stableJson(policy)) v = { ...v, decision: 'allow' as const, reason: null, source: '本任务授权' };
    }
    if (v.decision !== 'deny' && this.services.checkMemoryConstraint) {
      const slug = limits.scopeId.startsWith('ws:') ? limits.scopeId.slice(3) : undefined;
      const hit = this.services.checkMemoryConstraint({
        scopeId: limits.scopeId,
        workId: slug ? this.services.resolveWorkId?.(slug) : undefined,
        rule: v.rule,
        toolName: req.toolName,
        platform: v.facts.platform,
        account: v.rule === 'mail' ? (req.rawInput as { account?: string })?.account?.toLowerCase() : v.facts.account,
        rawInput: req.rawInput,
      });
      if (hit?.decision === 'deny') {
        return { ...v, decision: 'deny' as const, source: '本地执行策略', reason: hit.reason, detail: hit.reason };
      }
      if (hit?.decision === 'ask' && (v.decision === 'allow' || v.decision === 'ask')) {
        return { ...v, decision: 'ask' as const, source: '本地执行策略', reason: hit.reason, detail: hit.reason };
      }
    }
    return v;
  }

  grantCallback(task: TaskRecord, v: PermissionVerdict, stillValid: () => boolean) {
    const snapshot = stableJson(this.policy());
    return (duration: 'task' | 'scope') => {
      if (v.source === '长期记忆约束' || v.source === '本地执行策略') {
        throw new ApprovalConfigError('执行约束不可通过扩大授权绕过，请先显式撤销或修订该约束。');
      }
      const policy = this.policy();
      if (!canReuse(v.facts, v.rule) || snapshot !== stableJson(policy) || !stillValid()) {
        throw new ApprovalConfigError('审批条件已变更，请刷新后重新检查。');
      }
      const { scopeId, platform, account } = v.facts;
      if (duration === 'task') {
        const grants = this.grants.get(task.id) ?? new Map();
        grants.set(targetKey(v.facts) + v.rule, snapshot);
        this.grants.set(task.id, grants);
        return;
      }
      if (!this.services.savePolicy) throw new ApprovalConfigError('策略存储不可用');
      const next = structuredClone(policy);
      if (platform) {
        const rows = next.targets ??= [];
        let row = rows.find(t => targetKey(t) === targetKey(v.facts));
        if (!row) {
          row = { scopeId, platform, account, rules: {} };
          rows.push(row);
        }
        Object.assign(row.rules, { [v.rule]: 'allow' });
      } else {
        const rules = next.scopes[scopeId] ??= {};
        Object.assign(rules, { [v.rule]: 'allow' });
      }
      this.services.savePolicy(next);
    };
  }
}

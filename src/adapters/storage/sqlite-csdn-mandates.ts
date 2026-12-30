import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  localCsdnClock,
  normalizeCsdnMandateSpec,
  normalizeCsdnOperations,
  type CsdnActionIntent,
  type CsdnDecision,
  type CsdnDispatchPermit,
  type CsdnMandate,
  type CsdnMandateSpec,
  type CsdnMandateStore,
  type CsdnOperation,
  type CsdnTaskGrant,
} from '../../contracts/csdn-mandates.js';
import type { TaskRecord } from '../../contracts/types.js';

type Row = Record<string, unknown>;
const hard = (reason: string): CsdnDecision => ({ mode: 'DENY_USER_POLICY', reason });
const system = (reason: string): CsdnDecision => ({ mode: 'DENY_SYSTEM', reason });
const sourceRef = (s: string) => {
  if (typeof s !== 'string' || !s.trim() || s.length > 256) throw new Error('Missing authenticated owner action reference');
  return s;
};

function readMandate(r: Row): CsdnMandate {
  return {
    ...(JSON.parse(String(r.spec_json)) as CsdnMandateSpec),
    id: String(r.id),
    version: Number(r.version),
    status: r.status === 'active' ? 'active' : 'revoked',
    createdAt: String(r.created_at),
    sourceMessageId: String(r.source_id),
    ...(r.revoked_at ? { revokedAt: String(r.revoked_at), revokeSourceMessageId: String(r.revoke_source_id) } : {}),
  };
}

/** Attenuate a requested CSDN mandate slice onto a task inside task creation transaction. */
export function sliceCsdnGrantInTx(db: DatabaseSync, task: TaskRecord): void {
  const raw = (JSON.parse(task.payloadJson || '{}') as { csdnRequest?: { mandateId?: unknown; operations?: unknown } }).csdnRequest;
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || typeof raw.mandateId !== 'string' || !Array.isArray(raw.operations)) {
    throw new Error('Invalid requested CSDN capability');
  }
  const ceiling = task.capabilityCeiling;
  if (task.scopeId === 'ws:discovery' || ceiling?.readOnly || ceiling?.previewOnly || ceiling?.denyPlatformWrites || ceiling?.ephemeralWorker) {
    throw new Error('Task cannot receive CSDN publish capability');
  }
  const row = db.prepare('SELECT * FROM csdn_mandates WHERE id = ?').get(raw.mandateId) as Row | undefined;
  if (!row) throw new Error('Unknown CSDN mandate');
  const m = readMandate(row);
  if (m.status !== 'active' || m.scopeId !== (task.scopeId ?? 'main') || Date.parse(m.expiresAt) <= Date.now()) {
    throw new Error('CSDN mandate inactive or outside task scope');
  }
  let ceilingOps = m.operations;
  if (task.parentTaskId || task.originKind === 'subtask') {
    const p = db.prepare('SELECT * FROM csdn_task_grants WHERE task_id = ?').get(task.parentTaskId ?? '') as Row | undefined;
    if (!p || p.mandate_id !== m.id || Number(p.mandate_version) !== m.version) {
      throw new Error('Parent has no matching CSDN grant');
    }
    ceilingOps = JSON.parse(String(p.operations_json)) as CsdnOperation[];
  }
  const operations = normalizeCsdnOperations(raw.operations).filter((op) => ceilingOps.includes(op) && m.operations.includes(op));
  if (!operations.length) throw new Error('Empty requested CSDN capability after attenuation');
  db.prepare('INSERT INTO csdn_task_grants (task_id, mandate_id, mandate_version, operations_json) VALUES (?, ?, ?, ?)')
    .run(task.id, m.id, m.version, JSON.stringify(operations));
}

export class SqliteCsdnMandates implements CsdnMandateStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: () => Date = () => new Date(),
    private readonly sanitizeGoal?: (text: string) => string,
  ) {}

  preview(input: unknown, now = this.clock()): CsdnMandateSpec {
    const clean = normalizeCsdnMandateSpec(input, now);
    if (clean.goal && (!this.sanitizeGoal || this.sanitizeGoal(clean.goal) !== clean.goal)) {
      throw new Error('目标文字不能包含密钥或凭据，或安全检查不可用。');
    }
    return clean;
  }

  list(): CsdnMandate[] {
    return (this.db.prepare('SELECT * FROM csdn_mandates ORDER BY rowid DESC').all() as Row[]).map(readMandate);
  }

  issue(spec: CsdnMandateSpec, sourceMessageId: string): CsdnMandate {
    const now = this.clock();
    const clean = this.preview(spec, now);
    const id = 'csdn_mandate_' + randomUUID();
    this.db
      .prepare("INSERT INTO csdn_mandates (id, spec_json, version, status, source_id, created_at) VALUES (?, ?, 1, 'active', ?, ?)")
      .run(id, JSON.stringify(clean), sourceRef(sourceMessageId), now.toISOString());
    return readMandate(this.db.prepare('SELECT * FROM csdn_mandates WHERE id = ?').get(id) as Row);
  }

  revoke(id: string, expectedVersion: number, sourceMessageId: string): CsdnMandate {
    const r = this.db
      .prepare("UPDATE csdn_mandates SET status = 'revoked', version = version + 1, revoked_at = ?, revoke_source_id = ? WHERE id = ? AND version = ? AND status = 'active'")
      .run(this.clock().toISOString(), sourceRef(sourceMessageId), id, expectedVersion);
    if (!r.changes) throw Object.assign(new Error('CSDN mandate no longer active at this version'), { statusCode: 409 });
    return readMandate(this.db.prepare('SELECT * FROM csdn_mandates WHERE id = ?').get(id) as Row);
  }

  getTaskGrant(taskId: string): CsdnTaskGrant | null {
    const row = this.db.prepare('SELECT * FROM csdn_task_grants WHERE task_id = ?').get(taskId) as Row | undefined;
    return row
      ? {
          taskId,
          mandateId: String(row.mandate_id),
          mandateVersion: Number(row.mandate_version),
          operations: JSON.parse(String(row.operations_json)) as CsdnOperation[],
        }
      : null;
  }

  inspect(taskId: string, intent: CsdnActionIntent, excludeReservation?: string): CsdnDecision {
    if (intent.operation !== 'csdn.draft' && intent.operation !== 'csdn.publish') {
      return system('无有效的受控 CSDN 动作');
    }
    const task = this.db.prepare('SELECT status, scope_id, origin_kind, parent_task_id, capability_json FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
    if (!task || !['running', 'waiting_approval'].includes(String(task.status))) return system('任务未运行');
    const ceiling = JSON.parse(String(task.capability_json || '{}')) as TaskRecord['capabilityCeiling'];
    if (task.scope_id === 'ws:discovery' || ceiling?.readOnly || ceiling?.denyPlatformWrites || ceiling?.previewOnly || ceiling?.ephemeralWorker) {
      return system('只读或受限任务不可执行 CSDN 写入/发布');
    }
    const scopeId = String(task.scope_id ?? 'main');
    if (
      this.db
        .prepare("SELECT 1 FROM external_actions WHERE scope_id = ? AND platform = 'csdn' AND account = ? AND action_type IN ('publish', 'draft_save') AND status = 'uncertain' LIMIT 1")
        .get(scopeId, intent.account.toLowerCase())
    ) {
      return system('同工位 CSDN 账号有未核实的发布或草稿动作，请先人工核验');
    }
    const grant = this.db
      .prepare('SELECT g.operations_json AS grant_ops, g.mandate_version, m.* FROM csdn_task_grants g JOIN csdn_mandates m ON m.id = g.mandate_id WHERE g.task_id = ?')
      .get(taskId) as Row | undefined;
    if (!grant) {
      return task.parent_task_id || task.origin_kind === 'subtask'
        ? system('子任务未继承 CSDN 业务授权')
        : { mode: 'ASK_UNCOVERED', reason: '未签发 CSDN 委托切片，仅可确认本次精确操作' };
    }
    const m = readMandate(grant);
    if (m.status !== 'active' || m.version !== Number(grant.mandate_version)) return hard('CSDN 委托已撤销或已变更');
    const now = this.clock();
    if (now.getTime() >= Date.parse(m.expiresAt)) return hard('CSDN 委托已过期');
    if (scopeId !== m.scopeId || intent.account !== m.account) return hard('CSDN 账号或工位超出业务委托');
    const grantedOps = JSON.parse(String(grant.grant_ops)) as CsdnOperation[];
    if (!grantedOps.includes(intent.operation) || !m.operations.includes(intent.operation)) {
      return hard(`操作 ${intent.operation} 未包含在 CSDN 业务委托中`);
    }
    if (m.maxTitleLength !== undefined && intent.title.length > m.maxTitleLength) {
      return hard(`标题长度超出 CSDN 委托上限（${m.maxTitleLength}）`);
    }
    if (m.allowedCategories?.length && !intent.categories.every((c) => m.allowedCategories!.includes(c))) {
      return hard('文章分类超出 CSDN 业务委托白名单');
    }
    const local = localCsdnClock(now, m.timeZone);
    if (!m.weekdays.includes(local.weekday) || local.minute < m.startMinute || local.minute >= m.endMinute) {
      return hard('当前不在 CSDN 业务委托时间窗');
    }
    const used = this.db
      .prepare(
        `SELECT count(*) AS n FROM csdn_reservations r JOIN external_actions a ON a.id = r.action_id
         WHERE r.mandate_id = ? AND r.quota_day = ? AND r.action_id IS NOT ?
           AND (a.status != 'failed_safe' OR r.started_at IS NOT NULL)`
      )
      .get(m.id, local.day, excludeReservation ?? null) as { n?: unknown } | undefined;
    if (Number(used?.n ?? 0) >= m.dailyLimit) return hard('CSDN 业务委托当天额度已用完');
    return {
      mode: m.softCriteria?.length ? 'ASK_UNCOVERED' : 'ALLOW',
      mandateId: m.id,
      quotaDay: local.day,
      review: { id: m.id, version: m.version, ...(m.goal ? { goal: m.goal } : {}), softCriteria: m.softCriteria ?? [] },
      reason: m.softCriteria?.length ? '请核对 CSDN 委托语义条件：' + m.softCriteria.join('；') : `受控 CSDN 委托 (${intent.operation})`,
    };
  }

  private validate(intent: CsdnActionIntent, permit: CsdnDispatchPermit, exclude?: string) {
    if (permit.digest !== intent.digest) throw new Error('CSDN approval does not match actual article payload');
    const d = this.inspect(permit.taskId, intent, exclude);
    if (d.mode.startsWith('DENY')) throw new Error(d.reason);
    const { once, approvalId } = permit.check(exclude);
    if (once && (!approvalId || !this.db.prepare("SELECT 1 FROM approvals WHERE id = ? AND task_id = ? AND status = 'approved'").get(approvalId, permit.taskId))) {
      throw new Error('Missing exact CSDN approval receipt');
    }
    if (d.mode !== 'ALLOW' && !once) throw new Error(d.reason);
    return { d, approvalId };
  }

  recordReservation(actionId: string, intent: CsdnActionIntent, permit: CsdnDispatchPermit): void {
    if (!this.db.isTransaction) throw new Error('CSDN debit must accompany action reservation transaction');
    const { d, approvalId } = this.validate(intent, permit);
    this.db
      .prepare('INSERT INTO csdn_reservations (action_id, intent_digest, mandate_id, quota_day, consent) VALUES (?, ?, ?, ?, ?)')
      .run(actionId, intent.digest, d.mandateId ?? null, d.quotaDay ?? null, approvalId ?? 'mandate');
  }

  commitToDispatch(actionId: string, intent: CsdnActionIntent, permit: CsdnDispatchPermit): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { d } = this.validate(intent, permit, actionId);
      const claim = this.db
        .prepare(
          `UPDATE csdn_reservations SET started_at = ?
           WHERE action_id = ? AND started_at IS NULL AND intent_digest = ?
             AND mandate_id IS ? AND quota_day IS ?
             AND EXISTS (SELECT 1 FROM external_actions WHERE id = ? AND task_id = ? AND status = 'reserved')`
        )
        .run(this.clock().toISOString(), actionId, intent.digest, d.mandateId ?? null, d.quotaDay ?? null, actionId, permit.taskId);
      if (!claim.changes) throw new Error('CSDN reservation already started, superseded, or quota day changed');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

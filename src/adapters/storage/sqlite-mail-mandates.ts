import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { localMailClock, mailAddressList, normalizeMailMandateSpec, type MailActionIntent, type MailDecision,
  type MailMandate, type MailMandateSpec, type MailMandateStore, type MailSendPermit, type MailTaskGrant } from '../../contracts/mail-mandates.js';
import type { TaskRecord } from '../../contracts/types.js';

type Row = Record<string, unknown>;
const hard = (reason: string): MailDecision => ({ mode: 'DENY_USER_POLICY', reason });
const system = (reason: string): MailDecision => ({ mode: 'DENY_SYSTEM', reason });
const source = (s: string) => {
  if (typeof s !== 'string' || !s.trim() || s.length > 256) throw new Error('Missing authenticated owner action reference');
  return s;
};
function readMandate(r: Row): MailMandate {
  return { ...JSON.parse(String(r.spec_json)) as MailMandateSpec, id: String(r.id), version: Number(r.version),
    status: r.status === 'active' ? 'active' : 'revoked', createdAt: String(r.created_at), sourceMessageId: String(r.source_id),
    ...(r.revoked_at ? { revokedAt: String(r.revoked_at), revokeSourceMessageId: String(r.revoke_source_id) } : {}) };
}

// Only a request is read from model-controlled payload; every source of authority comes from trusted rows.
export function sliceMailGrantInTx(db: DatabaseSync, task: TaskRecord) {
  const raw = (JSON.parse(task.payloadJson || '{}') as { mailRequest?: {mandateId?: unknown; recipients?: unknown} }).mailRequest;
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || typeof raw.mandateId !== 'string' || !Array.isArray(raw.recipients)) throw new Error('Invalid requested mail capability');
  const ceiling = task.capabilityCeiling;
  if (task.scopeId === 'ws:discovery' || ceiling?.readOnly || ceiling?.previewOnly || ceiling?.denyPlatformWrites || ceiling?.ephemeralWorker) throw new Error('Task cannot receive mail capability');
  const row = db.prepare('SELECT * FROM mail_mandates WHERE id=?').get(raw.mandateId);
  if (!row) throw new Error('Unknown mail mandate');
  const m = readMandate(row);
  if (m.status !== 'active' || m.scopeId !== (task.scopeId ?? 'main') || Date.parse(m.expiresAt) <= Date.now()) throw new Error('Mail mandate inactive or outside task scope');
  let ceilingAddresses = m.recipients;
  if (task.parentTaskId || task.originKind === 'subtask') {
    const p = db.prepare('SELECT * FROM mail_task_grants WHERE task_id=?').get(task.parentTaskId ?? '');
    if (!p || p.mandate_id !== m.id || Number(p.mandate_version) !== m.version) throw new Error('Parent has no matching mail grant');
    ceilingAddresses = JSON.parse(String(p.recipients_json)) as string[];
  }
  const recipients = mailAddressList(raw.recipients).filter(a => ceilingAddresses.includes(a) && m.recipients.includes(a));
  if (!recipients.length) throw new Error('Empty requested mail capability after attenuation');
  db.prepare('INSERT INTO mail_task_grants VALUES (?,?,?,?)').run(task.id, m.id, m.version, JSON.stringify(recipients));
}

export class SqliteMailMandates implements MailMandateStore {
  constructor(private readonly db: DatabaseSync, private readonly clock: () => Date = () => new Date(),
    private readonly sanitizeGoal?: (text:string)=>string) {}
  preview(input:unknown, now=this.clock()): MailMandateSpec {
    const clean=normalizeMailMandateSpec(input,now);
    if (clean.goal && (!this.sanitizeGoal || this.sanitizeGoal(clean.goal) !== clean.goal)) throw new Error('目标文字不能包含密钥或凭据，或安全检查不可用。');
    return clean;
  }
  list(): MailMandate[] {
    return this.db.prepare('SELECT * FROM mail_mandates ORDER BY rowid DESC').all().map(readMandate);
  }
  issue(spec: MailMandateSpec, sourceMessageId: string): MailMandate {
    const now = this.clock();
    const clean = this.preview(spec, now);
    const id = 'mandate_' + randomUUID();
    this.db.prepare("INSERT INTO mail_mandates (id,spec_json,version,status,source_id,created_at) VALUES (?,?,1,'active',?,?)")
      .run(id, JSON.stringify(clean), source(sourceMessageId), now.toISOString());
    return readMandate(this.db.prepare('SELECT * FROM mail_mandates WHERE id=?').get(id)!);
  }
  revoke(id: string, expectedVersion: number, sourceMessageId: string): MailMandate {
    const r = this.db.prepare("UPDATE mail_mandates SET status='revoked',version=version+1,revoked_at=?,revoke_source_id=? WHERE id=? AND version=? AND status='active'")
      .run(this.clock().toISOString(), source(sourceMessageId), id, expectedVersion);
    if (!r.changes) throw Object.assign(new Error('Mail mandate no longer active at this version'), { statusCode: 409 });
    return readMandate(this.db.prepare('SELECT * FROM mail_mandates WHERE id=?').get(id)!);
  }
  getTaskGrant(taskId: string): MailTaskGrant | null {
    const row = this.db.prepare('SELECT * FROM mail_task_grants WHERE task_id=?').get(taskId);
    return row ? { taskId, mandateId: String(row.mandate_id), mandateVersion: Number(row.mandate_version),
      recipients: JSON.parse(String(row.recipients_json)) as string[] } : null;
  }
  inspect(taskId: string, intent: MailActionIntent, excludeReservation?: string): MailDecision {
    if (intent.operation !== 'mail.send' || !intent.destinations.length) return system('无有效的受控邮件动作');
    const task = this.db.prepare('SELECT status,scope_id,origin_kind,parent_task_id,capability_json FROM tasks WHERE id=?').get(taskId);
    if (!task || !['running','waiting_approval'].includes(String(task.status))) return system('任务未运行');
    const ceiling = JSON.parse(String(task.capability_json || '{}')) as TaskRecord['capabilityCeiling'];
    if (task.scope_id === 'ws:discovery' || ceiling?.readOnly || ceiling?.denyPlatformWrites || ceiling?.previewOnly || ceiling?.ephemeralWorker) return system('只读或受限任务不可发信');
    // Do not let a different task or slightly rewritten body turn an unknown SMTP outcome into a second send.
    if (this.db.prepare("SELECT 1 FROM external_actions WHERE scope_id=? AND platform='email' AND account=? AND action_type='send' AND status='uncertain' LIMIT 1")
      .get(String(task.scope_id ?? 'main'), intent.sender.toLowerCase())) return system('同工位发件箱有未核实的 SMTP 动作，请先人工核验');
    const grant = this.db.prepare('SELECT g.recipients_json AS grant_addresses,g.mandate_version,m.* FROM mail_task_grants g JOIN mail_mandates m ON m.id=g.mandate_id WHERE g.task_id=?').get(taskId);
    if (!grant) return task.parent_task_id || task.origin_kind === 'subtask'
      ? system('子任务未继承邮件权限') : { mode: 'ASK_UNCOVERED', reason: '未签发邮件切片，仅可确认本次精确动作' };
    const m = readMandate(grant);
    if (m.status !== 'active' || m.version !== Number(grant.mandate_version)) return hard('邮件委托已撤销或已变更');
    const now = this.clock();
    if (now.getTime() >= Date.parse(m.expiresAt)) return hard('邮件委托已过期');
    if (task.scope_id !== m.scopeId || intent.accountId !== m.accountId || intent.sender !== m.sender) return hard('发件身份或工位超出邮件委托');
    const selected = JSON.parse(String(grant.grant_addresses)) as string[];
    if (!intent.destinations.every(a => selected.includes(a) && m.recipients.includes(a))) return hard('收件人或回复地址超出任务权限');
    const local = localMailClock(now, m.timeZone);
    if (!m.weekdays.includes(local.weekday) || local.minute < m.startMinute || local.minute >= m.endMinute) return hard('当前不在邮件委托时间窗');
    const used = this.db.prepare(`SELECT count(*) AS n FROM mail_reservations r JOIN external_actions a ON a.id=r.action_id
      WHERE r.mandate_id=? AND r.quota_day=? AND r.action_id IS NOT ? AND (a.status!='failed_safe' OR r.started_at IS NOT NULL)`)
      .get(m.id, local.day, excludeReservation ?? null);
    if (Number(used?.n) >= m.dailyLimit) return hard('邮件委托当天额度已用完');
    return { mode: m.softCriteria?.length ? 'ASK_UNCOVERED' : 'ALLOW', mandateId: m.id, quotaDay: local.day,
      review: { id: m.id, version: m.version, ...(m.goal ? { goal: m.goal } : {}), softCriteria: m.softCriteria ?? [] },
      reason: m.softCriteria?.length ? '请核对委托的语义条件：' + m.softCriteria.join('；') : '受控邮件委托' };
  }
  private validate(intent: MailActionIntent, permit: MailSendPermit, exclude?: string) {
    if (permit.digest !== intent.digest) throw new Error('Mail approval does not match actual envelope/content');
    const d = this.inspect(permit.taskId, intent, exclude);
    if (d.mode.startsWith('DENY')) throw new Error(d.reason);
    // Gate's closure re-reads task/scheduler, sender, hard upper bounds, and trusted local bans.
    const { once, approvalId } = permit.check(exclude);
    if (once && (!approvalId || !this.db.prepare("SELECT 1 FROM approvals WHERE id=? AND task_id=? AND status='approved'").get(approvalId, permit.taskId))) throw new Error('Missing exact approval receipt');
    if (d.mode !== 'ALLOW' && !once) throw new Error(d.reason);
    return { d, approvalId };
  }
  recordReservation(actionId: string, intent: MailActionIntent, permit: MailSendPermit) {
    if (!this.db.isTransaction) throw new Error('Mail debit must accompany action reservation transaction');
    const { d, approvalId } = this.validate(intent, permit);
    this.db.prepare('INSERT INTO mail_reservations(action_id,intent_digest,mandate_id,quota_day,consent) VALUES (?,?,?,?,?)')
      .run(actionId, intent.digest, d.mandateId ?? null, d.quotaDay ?? null, approvalId ?? 'mandate');
  }
  commitToSend(actionId: string, intent: MailActionIntent, permit: MailSendPermit) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { d } = this.validate(intent, permit, actionId);
      const claim = this.db.prepare(`UPDATE mail_reservations SET started_at=? WHERE action_id=? AND started_at IS NULL
        AND intent_digest=? AND mandate_id IS ? AND quota_day IS ? AND EXISTS
        (SELECT 1 FROM external_actions WHERE id=? AND task_id=? AND status='reserved')`)
        .run(this.clock().toISOString(), actionId, intent.digest, d.mandateId ?? null, d.quotaDay ?? null, actionId, permit.taskId);
      if (!claim.changes) throw new Error('Mail reservation already started, superseded or its quota day changed');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

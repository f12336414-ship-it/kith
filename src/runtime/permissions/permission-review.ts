import { RULES, appliesToTarget, type ApprovalPolicy, type PermissionEntry, type PermissionJournal,
  type RuleId, type RuleTarget } from '../../contracts/permissions.js';
import type { ApprovalRepo, ExternalActionRepo, TaskRepo, WorkstreamRepo } from '../../contracts/ports.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import { matchPermissions, matchRule, canReuse, targetKey, isPublish } from './permission-match.js';
import { decideTaskPermission, internalToolName } from './permission-policy.js';
import { operationTarget, platformId } from './permission-target.js';
import { taskLimits } from './permission-session.js';

interface ReviewStorage {
  approvals: Pick<ApprovalRepo, 'listAll'>;
  tasks: Pick<TaskRepo, 'getById'>;
  journal: PermissionJournal;
  actions: Pick<ExternalActionRepo, 'getById' | 'listRecent'>;
  workstreams: Pick<WorkstreamRepo, 'getBySlug'>;
}

export class PermissionReview {
  constructor(private readonly store: ReviewStorage, private readonly workspaceDir: string) {}

  private estimate(row: ApprovalRecord): PermissionEntry | undefined {
    // Old prompts lack the provider's operation kind and working directory.
    // Keep these estimates separate from observed gate events and suggestions.
    const task = this.store.tasks.getById(row.taskId);
    if (!task || !row.rawInputJson) return;
    try {
      const rawInput = JSON.parse(row.rawInputJson);
      const toolName = row.toolName;
      const internal = internalToolName(toolName);
      if (internal === 'kith_send_email') return; // Without the live grant an old prompt cannot be reconstructed truthfully.
      let kind = 'other';
      if (/^(?:write|edit)_file$/.test(toolName)) kind = 'edit';
      else if (toolName === 'run_command' || rawInput?.CommandLine === toolName) kind = 'execute';
      else if (!internal && toolName !== 'task_budget') return;
      const req = { sessionId: task.id, kind, toolName, rawInput, title: '', options: [] };
      const v = decideTaskPermission(req, { ...taskLimits(task), workspaceDir: this.workspaceDir,
        lookup: id => this.store.actions.getById(id) });
      return { ...v.facts, taskId: task.id, time: row.createdAt, approvalId: row.id,
        outcome: row.status, decision: 'ask', rule: v.rule, reason: v.detail, source: '历史估算',
        notification: 'push', notificationSource: '历史估算', estimated: true };
    } catch { return; }
  }

  preview(draft: ApprovalPolicy, selection: RuleTarget, saved: ApprovalPolicy) {
    const { scopeId, platform, account } = selection;
    const slug = parseWorkstreamScopeSlug(scopeId);
    const work = slug ? this.store.workstreams.getBySlug(slug) : undefined;
    const full = work?.autonomy === 'full';
    const selected = { ...selection, full, limited: !!slug && !full };
    const effective = Object.fromEntries((Object.keys(RULES) as RuleId[]).map(key => {
      const row = matchRule(key, selected, draft);
      const choices = RULES[key].choices;
      const conditional = !draft.allowAll && full && !account && isPublish(key) && row.source === '系统默认';
      return [key, { ...row, choices, conditional, visible: appliesToTarget(key, selection) }];
    }));

    const entries = this.store.journal.recent(500);
    const known = new Set(entries.map(e => e.approvalId));
    let skipped = 0;
    for (const row of this.store.approvals.listAll(100)) {
      if (known.has(row.id)) {
        const entry = entries.find(e => e.approvalId === row.id);
        if (entry && !entry.outcome && row.status !== 'pending') entry.outcome = row.status;
        continue;
      }
      const estimate = this.estimate(row);
      if (estimate) entries.push(estimate);
      else skipped++;
    }
    const targets = new Map<string, RuleTarget>();
    function register(t: RuleTarget) {
      if (t.scopeId !== scopeId || !t.platform) return;
      const { scopeId: scope, platform: name, account: handle } = t;
      targets.set(targetKey(t), { scopeId: scope, platform: name, account: handle });
    }
    for (const name of work?.platforms ?? []) {
      const id = platformId(name);
      if (/^[\p{L}\p{N}@+_.-]{1,96}$/u.test(id)) register({ scopeId, platform: id });
    }
    for (const action of this.store.actions.listRecent({ limit: 100 })) {
      if (action.scopeId !== scopeId) continue;
      register(operationTarget(scopeId, 'kith_action_reserve', { sessionId: '', toolName: '', title: '', rawInput: action, options: [] }));
    }
    register(selection);
    draft.targets?.forEach(register);
    entries.forEach(register);

    const total = { reviewed: 0, estimated: 0, skipped, before: 0, after: 0, expanded: 0, pushesBefore: 0, pushesAfter: 0 };
    const counts = new Map<string, { target: RuleTarget; rule: RuleId; approved: number; denied: number }>();
    const rows = entries.filter(e => e.rule !== 'read' && e.rule !== 'action')
      .sort((a,b) => b.time.localeCompare(a.time)).map(e => {
        if (e.rule === 'mail' || e.rules.includes('mail')) {
          // A legacy policy draft cannot replay a prior mandate, quota or revocation.
          const observed = { rule: e.rule, decision: e.decision, source: e.source,
            notification: e.notification, notificationSource: e.notificationSource };
          return { ...e, before: observed, after: observed, observedOnly: true };
        }
        const before = matchPermissions(e, saved);
        const after = matchPermissions(e, draft);
        total.reviewed++;
        if (e.estimated) total.estimated++;
        if (before.decision === 'ask') total.before++;
        if (after.decision === 'ask') total.after++;
        if (before.decision === 'ask' && before.notification === 'push') total.pushesBefore++;
        if (after.decision === 'ask' && after.notification === 'push') total.pushesAfter++;
        if (before.decision !== 'allow' && after.decision === 'allow') total.expanded++;
        return { ...e, before, after, observedOnly: false };
      }).filter(e => (!scopeId || scopeId === e.scopeId) && (!platform || platform === e.platform)
        && (!account || account === e.account));
    for (const e of rows) {
      if (e.observedOnly || e.estimated || !e.outcome || e.after.decision !== 'ask' || !canReuse(e, e.rule)) continue;
      const key = targetKey(e) + e.rule;
      const value = counts.get(key) ?? { target: { scopeId: e.scopeId, platform: e.platform, account: e.account },
        rule: e.rule, approved: 0, denied: 0 };
      if (['once', 'task', 'scope'].includes(e.outcome)) value.approved++;
      else value.denied++;
      counts.set(key, value);
    }
    const suggestions = [...counts.values()].filter(c => c.approved >= 3 && !c.denied);
    return { effective, targets: [...targets.values()], total, rows, suggestions };
  }
}

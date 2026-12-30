import { ICONS } from './icons.js';
import { renderMarkdown } from './markdown.js';
import {
  blockerText,
  displayStatusText,
  goalReasonText,
  incidentLayerText,
  issueCodeText,
  recoveryModeText,
  scheduleText,
} from './goal-user-panels.js';

const RECOVERY_ACTION_LABELS = {
  reverify: '重新验收',
  collect_evidence: '补充证据',
  revise_output: '修订成果',
  retry_step: '重新执行此步骤',
  reconcile_effect: '核实执行结果',
  authorize: '补充授权',
  stop: '停止任务',
};

const VERDICT_LABELS = {
  accepted: '验收通过',
  rejected: '验收未通过',
  inconclusive: '证据不足',
};

const EFFECT_RESOLUTION_LABELS = {
  confirmed: '外部结果已确认',
  none: '无外部副作用',
};

const NON_BLOCKING_TASK_BLOCKERS = new Set(['dependencies', 'execution_stopping']);

export function hasBlockedVerification(run) {
  return Array.isArray(run?.verifications) && run.verifications.some((v) => v && v.state === 'blocked');
}

export function taskHasBlockedVerification(run, taskId) {
  return Array.isArray(run?.verifications)
    && run.verifications.some((v) => v && v.subject === 'task' && v.id === taskId && v.state === 'blocked');
}

export function isAutoRecoveringTask(task) {
  if (task?.displayStatus?.code) return task.displayStatus.code === 'auto_recovering';
  return (task?.recoveryMode === 'collect_evidence' || task?.recoveryMode === 'revise_output')
    && (task?.state === 'running' || task?.state === 'ready');
}

export function deriveTaskDisplayStatus(task, run = null) {
  if (run?.mode === 'cancelling' && task?.state === 'waiting' && task?.blocker === 'effect_unverified') {
    return { code: 'active_running', label: '正在取消（保留待核实记录）', reason: '', needsUserAction: false };
  }
  const blockedVerif = run ? taskHasBlockedVerification(run, task?.id) : false;
  if (task?.displayStatus?.code) {
    if (task.displayStatus.code === 'verifying' && blockedVerif) {
      return { ...task.displayStatus, code: 'pending_action', label: '验收待处理', needsUserAction: true };
    }
    return task.displayStatus;
  }
  switch (task?.state) {
    case 'succeeded':
      return { code: 'accepted', label: '已验收', reason: '', needsUserAction: false };
    case 'cancelled':
      return { code: 'cancelled', label: '已取消', reason: '', needsUserAction: false };
    case 'failed':
      return { code: 'failed', label: '失败', reason: '', needsUserAction: false };
    case 'verifying':
      return blockedVerif
        ? { code: 'pending_action', label: '验收待处理', reason: '', needsUserAction: true }
        : { code: 'verifying', label: '验收中', reason: '', needsUserAction: false };
    case 'running':
      if (isAutoRecoveringTask(task)) {
        return {
          code: 'auto_recovering',
          label: task.recoveryMode === 'collect_evidence' ? '自动补证中' : '自动修订中',
          reason: task.repairFeedback ?? '',
          needsUserAction: false,
        };
      }
      return { code: 'active_running', label: '执行中', reason: '', needsUserAction: false };
    case 'ready':
      if (isAutoRecoveringTask(task)) {
        return {
          code: 'auto_recovering',
          label: task.recoveryMode === 'collect_evidence' ? '等待自动补证' : '等待自动修订',
          reason: task.repairFeedback ?? '',
          needsUserAction: false,
        };
      }
      return { code: 'active_running', label: '待执行', reason: '', needsUserAction: false };
    case 'waiting':
      if (task.blocker === 'dependencies') return { code: 'active_running', label: '等待依赖', reason: '', needsUserAction: false };
      if (task.blocker === 'execution_stopping') return { code: 'active_running', label: '正在停止', reason: '', needsUserAction: false };
      return {
        code: 'pending_action',
        label: task.blocker ? blockerText(task.blocker) : '等待中',
        reason: task.repairFeedback ?? '',
        needsUserAction: true,
      };
    default:
      return { code: 'active_running', label: displayStatusText(task?.state), reason: '', needsUserAction: false };
  }
}

export function deriveRunDisplayStatus(run) {
  if (!run) return { code: 'failed', label: '失败', reason: '', needsUserAction: false };
  if (run.state === 'succeeded') return run.displayStatus?.code === 'accepted' ? run.displayStatus : { code: 'accepted', label: '已验收', reason: '', needsUserAction: false };
  if (run.state === 'cancelled') return run.displayStatus?.code === 'cancelled' ? run.displayStatus : { code: 'cancelled', label: '已取消', reason: '', needsUserAction: false };
  if (run.state === 'failed') return run.displayStatus?.code === 'failed' ? run.displayStatus : { code: 'failed', label: '失败', reason: '', needsUserAction: false };
  if (run.mode === 'paused') return run.displayStatus?.code === 'paused' ? run.displayStatus : { code: 'paused', label: '已暂停', reason: '', needsUserAction: true };
  const blockedVerif = hasBlockedVerification(run);
  if (run.displayStatus?.code) {
    if (blockedVerif && run.displayStatus.code !== 'pending_action') {
      return { ...run.displayStatus, code: 'pending_action', label: '待处理', needsUserAction: true };
    }
    return run.displayStatus;
  }
  const taskStatuses = (run.tasks ?? []).map((t) => deriveTaskDisplayStatus(t, run));
  if (blockedVerif || taskStatuses.some((s) => s.code === 'pending_action')) {
    return { code: 'pending_action', label: '待处理', reason: '', needsUserAction: true };
  }
  if (taskStatuses.some((s) => s.code === 'auto_recovering')) {
    return { code: 'auto_recovering', label: '自动修复中', reason: '', needsUserAction: false };
  }
  if (run.state === 'verifying' || (taskStatuses.some((s) => s.code === 'verifying') && !taskStatuses.some((s) => s.code === 'active_running'))) {
    return { code: 'verifying', label: '验收中', reason: '', needsUserAction: false };
  }
  return { code: 'active_running', label: '执行中', reason: '', needsUserAction: false };
}

export function computeTaskMetrics(snapshot) {
  const goals = snapshot?.goals ?? [];
  const runs = snapshot?.runs ?? [];
  const activeGoals = goals.filter((g) => g.state === 'active').length;
  const pausedGoals = goals.filter((g) => g.state === 'paused').length;
  const acceptedRuns = runs.filter((r) => Boolean(r.accepted)).length;
  const runningRuns = runs.filter((r) => deriveRunDisplayStatus(r).code === 'active_running' && r.mode !== 'cancelling').length;
  const autoRecoveringRuns = runs.filter((r) => matchesStateFilter(r, 'runs', 'auto_recovering')).length;
  let pendingTasks = 0;
  for (const r of runs) {
    if (!['active', 'verifying'].includes(r.state) || r.mode === 'paused' || r.mode === 'cancelling') continue;
    let countedInRun = 0;
    for (const t of r.tasks ?? []) {
      const ds = deriveTaskDisplayStatus(t, r);
      if (ds.code === 'pending_action' || t.blocker === 'human_review' || taskHasBlockedVerification(r, t.id)) {
        pendingTasks++;
        countedInRun++;
      }
    }
    if (countedInRun === 0 && hasBlockedVerification(r)) {
      pendingTasks++;
    }
  }
  const pending = (snapshot?.approvals?.length ?? 0) + (snapshot?.scopeRequests?.length ?? 0) + pendingTasks;
  return { activeGoals, runningRuns, autoRecoveringRuns, pending, pausedGoals, acceptedRuns };
}

function defaultEsc(s) {
  return String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function renderEvidenceChecklistMarkup(t, ds, esc) {
  const reqs = Array.isArray(t.evidenceRequirements) ? t.evidenceRequirements : [];
  const issues = Array.isArray(t.repairIssues) ? t.repairIssues : [];
  if (!reqs.length && !issues.length) return '';
  const missingById = new Map();
  const extraMissing = [];
  const standaloneIssues = [];
  for (const issue of issues) {
    const missing = Array.isArray(issue?.missingEvidence) ? issue.missingEvidence : [];
    if (!missing.length) {
      standaloneIssues.push(issue);
      continue;
    }
    for (const m of missing) {
      if (m?.id && reqs.some((req) => req.id === m.id)) missingById.set(m.id, issue);
      else extraMissing.push({ item: m, issue });
    }
  }
  const rows = [];
  const hasVerdictContext = issues.length > 0 || ds.code === 'accepted' || Boolean(t.accepted) || t.state === 'verifying';
  for (const req of reqs) {
    const miss = missingById.get(req.id);
    if (miss) {
      const detail = [issueCodeText(miss.code), miss.description].filter(Boolean).join(' · ');
      rows.push(`<li class="run-evidence-item" data-met="false" data-req-id="${esc(req.id)}"><span class="run-evidence-mark" aria-hidden="true">✗</span><span><strong>${esc(req.label)}</strong>${detail ? `<span class="run-evidence-detail">${esc(detail)}</span>` : ''}</span></li>`);
    } else if (hasVerdictContext) {
      rows.push(`<li class="run-evidence-item" data-met="true" data-req-id="${esc(req.id)}"><span class="run-evidence-mark" aria-hidden="true">✓</span><span>${esc(req.label)}</span></li>`);
    } else {
      rows.push(`<li class="run-evidence-item" data-met="pending" data-req-id="${esc(req.id)}"><span class="run-evidence-mark" aria-hidden="true">·</span><span>${esc(req.label)}</span></li>`);
    }
  }
  for (const { item, issue } of extraMissing) {
    const detail = [issueCodeText(issue.code), issue.description].filter(Boolean).join(' · ');
    rows.push(`<li class="run-evidence-item" data-met="false"><span class="run-evidence-mark" aria-hidden="true">✗</span><span><strong>${esc(item?.label ?? issueCodeText(issue.code))}</strong>${detail ? `<span class="run-evidence-detail">${esc(detail)}</span>` : ''}</span></li>`);
  }
  for (const issue of standaloneIssues) {
    rows.push(`<li class="run-evidence-item" data-met="false"><span class="run-evidence-mark" aria-hidden="true">✗</span><span><strong>${esc(issueCodeText(issue.code))}</strong>${issue.description ? `<span class="run-evidence-detail">${esc(issue.description)}</span>` : ''}</span></li>`);
  }
  return rows.length ? `<ul class="run-evidence-list" aria-label="证据核验清单">${rows.join('')}</ul>` : '';
}

export function runHasActiveWork(run) {
  return (run?.tasks ?? []).some((t) => {
    const ds = deriveTaskDisplayStatus(t, run);
    return (ds.code === 'active_running' && t.blocker !== 'dependencies')
      || ds.code === 'auto_recovering'
      || ds.code === 'verifying';
  });
}

export function extractWorkerSummary(task) {
  const attempts = Array.isArray(task?.attempts) ? task.attempts : [];
  const latest = attempts.length ? attempts[attempts.length - 1] : null;
  const raw = typeof latest?.observation === 'string' ? latest.observation.trim() : '';
  if (!raw) return '';
  let text = raw;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.answer === 'string' && parsed.answer.trim()) {
        text = parsed.answer.trim();
      }
    } catch {
      // Keep plain text fallback
    }
  }
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  return singleLine.length > 260 ? `${singleLine.slice(0, 259).trimEnd()}…` : singleLine;
}

function buildActionButtonsForTask(t, r, esc, opts = {}) {
  if (r?.mode === 'cancelling') {
    if (t?.state === 'waiting' && t?.blocker === 'effect_unverified') {
      return [`<button type="button" class="btn btn-sm" data-action="run-cancel" data-id="${esc(r.id)}" data-revision="${esc(r.revision)}">立即取消</button>`];
    }
    return [];
  }
  if (!Array.isArray(t.availableActions)) return [];
  const buttons = [];
  const attemptId = t.latestAttemptId ?? '';
  const isHumanReview = t.state === 'waiting' && t.blocker === 'human_review';
  let primaryAssigned = false;
  const primaryClass = (action) => {
    if (action === 'retry_step') {
      primaryAssigned = true;
      return ' btn-primary';
    }
    if (opts.highlightPrimary && !primaryAssigned && action !== 'stop') {
      primaryAssigned = true;
      return ' btn-primary';
    }
    return '';
  };
  for (const action of t.availableActions) {
    const label = RECOVERY_ACTION_LABELS[action];
    if (!label) continue;
    const cls = `btn btn-sm${primaryClass(action)}`;
    if (action === 'authorize') {
      buttons.push(`<button type="button" class="${cls}" data-authorize-goal="${esc(r.goalId)}">${esc(label)}</button>`);
    } else if (action === 'stop') {
      if (isHumanReview) {
        buttons.push(`<button type="button" class="btn btn-sm" data-action="recover-task" data-task-id="${esc(t.id)}" data-attempt-id="${esc(attemptId)}" data-mode="cancel" data-human-review="true">${esc(label)}</button>`);
      } else {
        buttons.push(`<button type="button" class="btn btn-sm" data-action="run-cancel" data-id="${esc(r.id)}" data-revision="${esc(r.revision)}">${esc(label)}</button>`);
      }
    } else if (action === 'retry_step') {
      buttons.push(`<button type="button" class="${cls}" data-action="recover-task" data-task-id="${esc(t.id)}" data-attempt-id="${esc(attemptId)}" data-mode="retry_step" data-human-review="true">${esc(label)}</button>`);
    } else if (action === 'reverify' || action === 'collect_evidence' || action === 'revise_output' || action === 'reconcile_effect') {
      buttons.push(`<button type="button" class="${cls}" data-action="recover-task" data-task-id="${esc(t.id)}" data-attempt-id="${esc(attemptId)}" data-mode="${esc(action)}">${esc(label)}</button>`);
    }
  }
  return buttons;
}

function renderTaskActionsMarkup(t, r, esc) {
  const buttons = buildActionButtonsForTask(t, r, esc);
  if (!buttons.length) return '';
  if (r?.mode === 'cancelling') {
    return `<div class="run-step-actions">${buttons.join('')}</div>`;
  }
  return `<div class="run-step-actions">${buttons.join('')}</div><p class="meta run-recover-feedback" data-recover-feedback="${esc(t.id)}" hidden></p>`;
}

/** Build a prominent first-screen action panel whenever an active/verifying Run needs user action. */
export function buildPendingActionPanelMarkup(snapshot, r, opts = {}) {
  const esc = opts.esc ?? defaultEsc;
  const blockerLabels = opts.blockers ?? {};
  const makeBtn = opts.btn ?? ((label, action, id, rev = '') => `<button type="button" class="btn btn-sm" data-action="${esc(action)}" data-id="${esc(id)}"${rev !== '' ? ` data-revision="${esc(rev)}"` : ''}>${esc(label)}</button>`);
  const activeRun = r && (r.state === 'active' || r.state === 'verifying');
  if (!activeRun || r.mode === 'cancelling' || r.mode === 'paused') {
    return { html: '', coveredTaskIds: new Set(), coversRunBlocked: false };
  }
  const tasks = Array.isArray(r.tasks) ? r.tasks : [];
  const pendingItems = [];
  const coveredTaskIds = new Set();
  for (let idx = 0; idx < tasks.length; idx++) {
    const t = tasks[idx];
    const ds = deriveTaskDisplayStatus(t, r);
    const tv = (r.verifications ?? []).find((v) => v && v.subject === 'task' && v.id === t.id);
    if (ds.code === 'pending_action' || t.blocker === 'human_review' || tv?.state === 'blocked') {
      coveredTaskIds.add(t.id);
      pendingItems.push({ t, idx, ds, tv });
    }
  }
  const runBlocked = (r.verifications ?? []).find((v) => v && v.subject === 'run' && v.state === 'blocked');
  if (!pendingItems.length && !runBlocked) {
    return { html: '', coveredTaskIds, coversRunBlocked: false };
  }

  const cards = [];
  for (const { t, idx, ds, tv } of pendingItems) {
    const blockerLabel = t.blocker ? (blockerLabels[t.blocker] ?? blockerText(t.blocker)) : ds.label;
    const reasons = [];
    if (tv?.state === 'blocked' && tv.reason) reasons.push(goalReasonText(tv.reason));
    const extraReason = goalReasonText(t.repairFeedback || ds.reason);
    if (extraReason && !reasons.includes(extraReason)) reasons.push(extraReason);
    const missingLabels = [];
    for (const issue of Array.isArray(t.repairIssues) ? t.repairIssues : []) {
      const missing = Array.isArray(issue?.missingEvidence) ? issue.missingEvidence : [];
      if (missing.length) {
        for (const m of missing) {
          if (m?.label) missingLabels.push(m.label);
        }
      } else if (issue?.code) {
        missingLabels.push(issueCodeText(issue.code));
      }
    }
    const uniqueMissing = [...new Set(missingLabels)];
    const workerSummary = extractWorkerSummary(t);
    const safetyHint = t.hasExternalEffects === false
      ? '本步骤尚未执行外部写入，可安全「重新执行此步骤」或停止任务。'
      : t.hasExternalEffects === true
        ? '本步骤已有外部操作记录，系统不会重复执行外部写入。'
        : '';
    const actionButtons = buildActionButtonsForTask(t, r, esc, { highlightPrimary: true });
    if (t.blocker === 'budget' && r.budget) {
      actionButtons.unshift(`<button type="button" class="btn btn-sm btn-primary" data-action="budget-run" data-id="${esc(r.id)}" data-revision="${esc(r.budget.version ?? '')}">调整本次预算</button>`);
    }
    if (t.blocker === 'provider') {
      actionButtons.unshift('<button type="button" class="btn btn-sm btn-primary" data-action="model-retry" data-id="task">重试模型连接</button>');
    }
    const hasTopApproval = (snapshot?.approvals ?? []).some((a) => a.taskId === t.id)
      || (snapshot?.scopeRequests ?? []).some((q) => q.taskId === t.id);
    if (hasTopApproval || t.blocker === 'approval') {
      actionButtons.unshift('<button type="button" class="btn btn-sm btn-primary" data-scroll-approvals>前往顶部审批</button>');
    }
    if (tv?.state === 'blocked' && !Array.isArray(t.availableActions)) {
      actionButtons.unshift(makeBtn('重新验收', 'retry-verification', JSON.stringify({ subject: tv.subject, id: tv.id })));
    }
    actionButtons.push(`<button type="button" class="btn btn-sm" data-scroll-step="step-${esc(t.id)}">定位到步骤 ${idx + 1}</button>`);

    cards.push(`<div class="pending-action-item" data-pending-task-id="${esc(t.id)}">
      <div class="pending-action-head">
        <span class="pending-action-title">${ICONS.alert}<strong>需要你处理</strong></span>
        <span class="task-meta-chip">步骤 ${idx + 1} / ${tasks.length}</span>
        <span class="task-mini-pill" data-tone="warn">${esc(blockerLabel)}</span>
      </div>
      <p class="pending-action-step-name">${esc(t.title)}</p>
      ${reasons.length ? `<div class="pending-action-reasons">${reasons.map((msg) => `<p>${esc(msg)}</p>`).join('')}</div>` : ''}
      ${uniqueMissing.length ? `<div class="pending-action-missing"><span>缺失项：</span>${uniqueMissing.map((m) => `<span class="task-mini-pill" data-tone="warn">✗ ${esc(m)}</span>`).join('')}</div>` : ''}
      ${safetyHint ? `<p class="pending-action-safety">${esc(safetyHint)}</p>` : ''}
      <div class="pending-action-buttons">${actionButtons.join('')}</div>
      <p class="meta run-recover-feedback" data-recover-feedback="${esc(t.id)}" hidden></p>
      ${workerSummary ? `<p class="pending-action-worker"><strong>执行说明：</strong>${esc(workerSummary)}</p>` : ''}
    </div>`);
  }

  let coversRunBlocked = false;
  if (runBlocked) {
    coversRunBlocked = true;
    const isProvider = runBlocked.reason === 'goal_provider_unavailable';
    const reasonText = isProvider
      ? '等待模型环境恢复后继续验收，不会重复执行外部操作。'
      : goalReasonText(runBlocked.reason || 'acceptance_not_verified');
    const runActions = isProvider
      ? ['<button type="button" class="btn btn-sm btn-primary" data-action="model-retry" data-id="task">重试模型连接</button>']
      : [makeBtn('重新验收整次执行', 'retry-verification', JSON.stringify({ subject: runBlocked.subject, id: runBlocked.id }))];
    cards.push(`<div class="pending-action-item" data-pending-run-verification="true">
      <div class="pending-action-head">
        <span class="pending-action-title">${ICONS.alert}<strong>整体验收待处理</strong></span>
        <span class="task-mini-pill" data-tone="warn">待人工复核</span>
      </div>
      <div class="pending-action-reasons"><p>${esc(reasonText)}</p></div>
      <div class="pending-action-buttons">${runActions.join('')}</div>
    </div>`);
  }

  return {
    html: `<section class="task-pending-action-card" data-pending-action-panel aria-label="需要你处理的事项">${cards.join('')}</section>`,
    coveredTaskIds,
    coversRunBlocked,
  };
}

function renderTaskHistoryMarkup(t, r, esc) {
  const recovery = Array.isArray(t.recoveryHistory) ? t.recoveryHistory : [];
  const verifications = Array.isArray(r?.verificationHistory)
    ? r.verificationHistory.filter((v) => v && v.subject === 'task' && v.subjectId === t.id)
    : [];
  if (!recovery.length && !verifications.length) return '';
  const items = [];
  for (const rec of recovery) {
    items.push({
      at: Number(rec.createdAt ?? 0),
      html: `<li class="run-history-item" data-kind="recovery"><div class="run-history-head"><strong>${esc(recoveryModeText(rec.mode))}</strong><span class="task-meta-chip">${rec.source === 'manual' ? '手动触发' : '自动触发'}</span>${rec.createdAt ? `<span class="meta">${esc(formatDateTime(rec.createdAt))}</span>` : ''}</div><span class="run-history-reason">${esc(goalReasonText(rec.reason))}${rec.issues?.length ? ` · ${esc(rec.issues.map((i) => issueCodeText(i.code)).join('、'))}` : ''}</span></li>`,
    });
  }
  for (const v of verifications) {
    const verdict = Object.hasOwn(VERDICT_LABELS, v.verdict) ? VERDICT_LABELS[v.verdict] : v.verdict;
    const issues = v.decision?.issues ?? [];
    items.push({
      at: Number(v.at ?? 0),
      html: `<li class="run-history-item" data-kind="verification"><div class="run-history-head"><strong>${esc(verdict)}</strong><span class="task-meta-chip">独立验收</span>${v.at ? `<span class="meta">${esc(formatDateTime(v.at))}</span>` : ''}</div><span class="run-history-reason">${esc(goalReasonText(v.reason))}${issues.length ? ` · ${esc(issues.map((i) => issueCodeText(i.code)).join('、'))}` : ''}</span></li>`,
    });
  }
  items.sort((a, b) => b.at - a.at);
  return `<details class="run-history-details"><summary>修复与验收记录（${items.length}）</summary><ul class="run-history-list">${items.map((x) => x.html).join('')}</ul></details>`;
}

/** Build structured step progress, repair badges, evidence checklist, actions, and history HTML for a task. */
export function buildTaskRecoveryMarkup(t, r, opts = {}) {
  const esc = opts.esc ?? defaultEsc;
  const taskIndex = Number.isInteger(opts.taskIndex) ? opts.taskIndex : 0;
  const taskTotal = Number.isInteger(opts.taskTotal) && opts.taskTotal > 0 ? opts.taskTotal : 1;
  const ds = deriveTaskDisplayStatus(t, r);
  const progressText = `步骤 ${taskIndex + 1} / ${taskTotal} · ${ds.label}`;
  const badges = [];
  const recoveryCount = Number(t.recoveryCount ?? 0);
  if (recoveryCount > 0) {
    badges.push(`<span class="run-repair-badge" data-repair-badge>自动修复第 ${esc(recoveryCount)} 次</span>`);
  }
  if (t.recoveryMode) {
    badges.push(`<span class="run-repair-badge" data-tone="muted">${esc(recoveryModeText(t.recoveryMode))}</span>`);
  }
  if (recoveryCount > 0 || t.recoveryMode) {
    if (t.hasExternalEffects === true) {
      badges.push('<span class="run-repair-badge" data-tone="muted">已有外部操作记录，不会重复执行</span>');
    } else if (t.hasExternalEffects === false || t.recoveryMode === 'collect_evidence' || t.recoveryMode === 'revise_output') {
      badges.push('<span class="run-repair-badge" data-tone="muted">预计执行只读操作，不涉及发布</span>');
    }
  }
  const checklist = renderEvidenceChecklistMarkup(t, ds, esc);
  const actions = renderTaskActionsMarkup(t, r, esc);
  const history = renderTaskHistoryMarkup(t, r, esc);
  const feedback = t.repairFeedback && (ds.code === 'auto_recovering' || ds.code === 'pending_action')
    ? `<p class="meta">${esc(goalReasonText(t.repairFeedback))}</p>`
    : '';
  return `<p class="run-step-progress">${esc(progressText)}</p>${badges.length ? `<div class="run-repair-badges">${badges.join('')}</div>` : ''}${feedback}${checklist}${actions}${history}`;
}

const GENERIC_HEADING_RE = /^(?:目标与定位|目标|定位|背景|说明|概述|简介|摘要|任务目标|核心目标|SOP|规则|约束|执行说明)$/i;
const INTAKE_PREFIX_RE = /^\s*请创建(?:一次性|长期)目标(?:（[^）]*）|\([^)]*\))?[：:]\s*/;

const CAPABILITY_LABELS = {
  'goal.compute': '本地分析与计算',
  'capability.unresolved': '待核实能力',
  'browser.read': '网页只读',
  'browser.write': '网页写入',
  'csdn.write': 'CSDN 发布 / 草稿',
  'csdn.read': 'CSDN 只读',
  'x.read': 'X 热点只读',
  'email.read': '邮件读取',
  'email.send': '邮件发送',
};

const FRONTMATTER_LABELS = {
  status: '档案状态',
  autonomy: '自治模式',
  platform: '平台',
  account: '账号',
  category: '专栏',
  owner: '负责人',
};

const FRONTMATTER_VALUES = {
  active: '启用',
  paused: '暂停',
  draft: '草稿确认',
  full: '自动执行',
  manual: '仅手动',
};

/** Parse leading YAML frontmatter into key-value pairs and body text. */
export function extractFrontmatter(raw) {
  const src = String(raw ?? '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
  if (!match) return { meta: [], body: src };
  const meta = [];
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key && value) meta.push([key, value]);
  }
  return { meta, body: src.slice(match[0].length).replace(/^\s+/, '') };
}

function stripInlineMarkdown(text) {
  return String(text ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1');
}

/** Produce a concise 1–2 sentence plain-text summary for list rows. */
export function summarizeObjective(raw, title = '') {
  const { body } = extractFrontmatter(raw);
  const cleaned = body.replace(INTAKE_PREFIX_RE, '');
  const normTitle = String(title ?? '').trim().toLowerCase();
  const parts = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^```/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) continue;
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const heading = stripInlineMarkdown(headingMatch[1]).trim();
      if (!heading || heading.toLowerCase() === normTitle || GENERIC_HEADING_RE.test(heading)) continue;
      continue;
    }
    const line = stripInlineMarkdown(
      trimmed
        .replace(/^>\s*/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
    ).replace(/\s+/g, ' ').trim();
    if (!line || line.toLowerCase() === normTitle) continue;
    parts.push(line);
    if (parts.join(' ').length >= 180) break;
  }
  const summary = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (!summary) return '暂无目标说明';
  return summary.length > 160 ? `${summary.slice(0, 159).trimEnd()}…` : summary;
}

/** Format a compact schedule badge label for a Goal definition. */
export function formatShortSchedule(g) {
  if (!g || g.kind !== 'recurring') return '一次性';
  const specs = (g.triggerSpec ?? []).filter((t) => t && t.kind !== 'manual');
  if (!specs.length) return '手动触发';
  const labels = specs.map((t) => {
    if (t.kind === 'interval' && Number.isFinite(t.intervalMs) && t.intervalMs > 0) {
      const minutes = t.intervalMs / 60000;
      if (minutes >= 1440 && minutes % 1440 === 0) return `每 ${minutes / 1440} 天`;
      if (minutes >= 60 && minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
      return `每 ${Math.round(minutes)} 分钟`;
    }
    if (t.kind === 'daily') return `每天 ${t.scheduleLocalTime ?? ''}`.trim();
    return '事件触发';
  });
  return labels.length > 2 ? `${labels[0]} 等 ${labels.length} 项` : labels.join(' · ');
}

/** Convert internal capability identifiers into readable Chinese labels. */
export function humanCapability(cap) {
  const key = String(cap ?? '').trim();
  return Object.hasOwn(CAPABILITY_LABELS, key) ? CAPABILITY_LABELS[key] : key;
}

const PLACEHOLDER_ACCEPTANCE = '原目标及验收条件需核实；历史记录不视为新执行证明';
const TERMINAL_LEGACY_STATES = new Set(['done', 'completed', 'archived', 'cancelled', 'failed']);

/** Extract structured failure reasons from incidents associated with failed tasks in a Run. */
export function runFailureDetails(snapshot, run) {
  if (!run || !Array.isArray(run.tasks)) return [];
  const failedTasks = run.tasks.filter((t) => t && t.state === 'failed');
  const failedIds = new Set(failedTasks.map((t) => t.id));
  const seen = new Set();
  const out = [];
  const pushIncident = (taskId, inc) => {
    if (!inc || !inc.evidence) return;
    const code = String(inc.evidence.code ?? '');
    const detail = String(inc.evidence.detail ?? '').trim();
    const dedupe = inc.id ? `id:${inc.id}` : `${taskId}:${code}:${detail}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    out.push({ taskId, code, label: goalReasonText(code), detail, at: Number(inc.updatedAt ?? inc.evidence.at ?? 0) });
  };
  for (const t of failedTasks) {
    for (const inc of t.incidents ?? []) pushIncident(t.id, inc);
  }
  for (const inc of snapshot?.incidents ?? []) {
    if (!inc) continue;
    const evTaskId = inc.evidence?.taskId;
    if (evTaskId && failedIds.has(evTaskId)) {
      pushIncident(evTaskId, inc);
      continue;
    }
    const matched = (inc.affectedTaskIds ?? []).find((id) => failedIds.has(id));
    if (matched) pushIncident(matched, inc);
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Surface failure reasons when a Goal's newest Run ended in state='failed'. */
export function latestFailedRunIssue(snapshot, goalId) {
  const run = (snapshot?.runs ?? []).find((r) => r.goalId === goalId);
  if (!run || run.state !== 'failed') return null;
  const items = runFailureDetails(snapshot, run);
  const details = items.length
    ? [...new Set(items.map((item) => {
        const suffix = item.detail && item.detail !== item.code ? `（${item.detail.slice(0, 180)}）` : '';
        return `最近执行失败：${item.label}${suffix}`;
      }))]
    : ['最近一次执行未完成，请查看执行步骤详情。'];
  return { runId: run.id, details };
}

/** Summarize live queued/planning/running state for a Goal row or detail panel. */
export function activeTriggerStatus(snapshot, goalId) {
  const run = (snapshot?.runs ?? []).find((r) => r.goalId === goalId && ['active', 'verifying'].includes(r.state));
  if (run) {
    if (run.mode === 'cancelling') {
      return {
        kind: 'cancelling',
        label: '正在取消',
        detail: '正在完成取消收尾，不会继续执行后续步骤。',
        runId: run.id,
      };
    }
    const ds = deriveRunDisplayStatus(run);
    if (ds.code === 'pending_action') {
      return {
        kind: 'pending_action',
        label: ds.label || '待处理',
        detail: ds.reason || '当前执行需要人工复核或补充条件，点击右侧按钮查看详情。',
        runId: run.id,
      };
    }
    if (ds.code === 'paused') {
      return {
        kind: 'paused',
        label: '已暂停',
        detail: '当前执行已暂停，未在后台继续运行。',
        runId: run.id,
      };
    }
    if (ds.code === 'verifying') {
      return {
        kind: 'verifying',
        label: ds.label || '验收中',
        detail: '当前执行正在等待独立验收结果，不会重复执行外部操作。',
        runId: run.id,
      };
    }
    if (ds.code === 'auto_recovering') {
      return {
        kind: 'auto_recovering',
        label: ds.label || '自动修复中',
        detail: ds.reason || '当前执行正在后台自动补证或修订成果。',
        runId: run.id,
      };
    }
    return {
      kind: 'running',
      label: '后台执行中',
      detail: '当前有执行正在后台推进，点击右侧按钮查看实时步骤与回执。',
      runId: run.id,
    };
  }
  const occ = (snapshot?.occurrences ?? []).find((o) => o.goalId === goalId && ['queued', 'planning'].includes(o.state));
  if (occ) {
    return occ.state === 'planning'
      ? {
          kind: 'planning',
          label: '规划中…',
          detail: '已触发执行，Kith 正在规划执行步骤（通常 15–60 秒），完成后自动开始。',
          runId: null,
        }
      : {
          kind: 'queued',
          label: '排队中…',
          detail: '已入队，正在等待规划调度…',
          runId: null,
        };
  }
  return null;
}

/** Detect paused or verification-blocked status on a Goal's latest active/verifying Run. */
export function latestRunIssue(snapshot, goalId, blockerLabels = {}) {
  const run = (snapshot?.runs ?? []).find((r) => r.goalId === goalId && ['active', 'verifying'].includes(r.state));
  if (!run || run.mode === 'cancelling') return null;
  const paused = run.mode === 'paused';
  const blockedVerifications = (run.verifications ?? []).filter((v) => v.state === 'blocked');
  const blockedReasons = [...new Set(
    blockedVerifications
      .map((v) => (v.reason === 'goal_provider_unavailable' ? '等待模型环境恢复后继续验收' : goalReasonText(v.reason)))
      .filter(Boolean)
  )];
  const taskBlockers = [...new Set(
    (run.tasks ?? [])
      .filter((t) => t.blocker && !NON_BLOCKING_TASK_BLOCKERS.has(t.blocker))
      .map((t) => blockerLabels[t.blocker] ?? blockerText(t.blocker))
  )];
  if (!paused && !blockedReasons.length && !taskBlockers.length) return null;
  const pills = [];
  if (paused) pills.push('执行已暂停');
  if (blockedVerifications.length) pills.push('验收未通过');
  else if (taskBlockers.length) pills.push(taskBlockers[0]);
  const details = [];
  if (paused) details.push('最近一次执行已暂停，未在后台继续运行。');
  for (const reason of blockedReasons) details.push(`验收阻塞：${reason}`);
  for (const blocker of taskBlockers) details.push(`步骤阻塞：${blocker}`);
  return { runId: run.id, paused, blockedVerifications: blockedVerifications.length, pills, details };
}

/** Extract editable schedule state for a Goal detail modal. */
export function extractEditableSchedule(g) {
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!g || g.kind !== 'recurring') {
    return { editable: false, mode: 'manual', dailyTime: '09:00', intervalMinutes: '360', timeZone: defaultTz, upstreamGoalId: '' };
  }
  const specs = g.triggerSpec ?? [];
  const isUpstream = (t) => t && t.kind === 'event' && t.eventType === 'goal.run.succeeded';
  const upstreamGoalId = String(specs.find(isUpstream)?.sourceId ?? '');
  const nonManual = specs.filter((t) => t && t.kind !== 'manual' && !isUpstream(t));
  if (specs.some((t) => t && ((t.kind === 'event' && !isUpstream(t)) || t.objective)) || nonManual.length > 1) {
    return { editable: false, mode: 'manual', dailyTime: '09:00', intervalMinutes: '360', timeZone: defaultTz, upstreamGoalId };
  }
  const first = nonManual[0];
  if (!first) {
    return { editable: true, mode: 'manual', dailyTime: '09:00', intervalMinutes: '360', timeZone: defaultTz, upstreamGoalId };
  }
  if (first.kind === 'daily') {
    return {
      editable: true,
      mode: 'daily',
      dailyTime: String(first.scheduleLocalTime || '09:00'),
      intervalMinutes: '360',
      timeZone: String(first.scheduleTimeZone || defaultTz),
      upstreamGoalId,
    };
  }
  if (first.kind === 'interval' && Number.isFinite(first.intervalMs) && first.intervalMs > 0) {
    return {
      editable: true,
      mode: 'interval',
      dailyTime: '09:00',
      intervalMinutes: String(Math.max(1, Math.round(first.intervalMs / 60000))),
      timeZone: defaultTz,
      upstreamGoalId,
    };
  }
  return { editable: false, mode: 'manual', dailyTime: '09:00', intervalMinutes: '360', timeZone: defaultTz, upstreamGoalId };
}

/** Find a newly created non-legacy Goal relative to a prior ID snapshot. */
export function findAdoptedGoal(goals, existingIds, expectedKind) {
  const created = (goals ?? []).filter((g) => g && !g.legacy && !existingIds.has(g.id));
  if (!created.length) return null;
  return created.find((g) => g.kind === expectedKind) ?? created[0];
}

/** Build a concise editable draft so the owner can confirm and reactivate a legacy paused Goal. */
export function buildAdoptDraft(g) {
  const kind = g?.kind === 'recurring' ? 'recurring' : 'once';
  const intervalTrigger = (g?.triggerSpec ?? []).find((t) => t && t.kind === 'interval' && Number.isFinite(t.intervalMs) && t.intervalMs > 0);
  const intervalMinutes = intervalTrigger ? Math.max(1, Math.round(intervalTrigger.intervalMs / 60000)) : '';
  const title = String(g?.title ?? '').trim();
  const summary = summarizeObjective(g?.objective, title);
  const lines = [];
  if (title) lines.push(title);
  if (summary && summary !== '暂无目标说明' && summary !== title) lines.push(summary);
  const triggerObjectives = (g?.triggerSpec ?? [])
    .map((t) => (t && typeof t.objective === 'string' ? t.objective.trim() : ''))
    .filter((o) => o && o !== summary);
  if (triggerObjectives.length) {
    const joined = triggerObjectives.join('；');
    lines.push(`定时计划：${joined.length > 260 ? `${joined.slice(0, 259).trimEnd()}…` : joined}`);
  }
  const realAcceptance = (g?.acceptance ?? [])
    .map((x) => String(x ?? '').trim())
    .filter((x) => x && x !== PLACEHOLDER_ACCEPTANCE);
  const acceptance = realAcceptance.length ? realAcceptance.join('；') : '按计划完成目标并提供可核实的结果';
  const objective = lines.join('\n').trim();
  return {
    kind,
    intervalMinutes: kind === 'recurring' ? intervalMinutes : '',
    objective: objective.length > 600 ? `${objective.slice(0, 599).trimEnd()}…` : objective,
    acceptance,
  };
}

function goalStateGroup(state) {
  if (state === 'active') return 'active';
  if (state === 'paused') return 'paused';
  if (state === 'completed') return 'completed';
  return 'archived';
}

/** Check whether a Goal or Run matches the active tab and status filter. */
export function matchesStateFilter(item, tab, filter) {
  if (tab === 'runs') {
    if (!filter || filter === 'all') return true;
    const ds = deriveRunDisplayStatus(item);
    if (filter === 'running') return ds.code === 'active_running' && item.mode !== 'cancelling';
    if (filter === 'auto_recovering') {
      return ['active', 'verifying'].includes(item.state)
        && item.mode !== 'paused'
        && item.mode !== 'cancelling'
        && (ds.code === 'auto_recovering' || (item.tasks ?? []).some(isAutoRecoveringTask));
    }
    if (filter === 'pending_action') {
      return ['active', 'verifying'].includes(item.state)
        && item.mode !== 'paused'
        && item.mode !== 'cancelling'
        && (ds.code === 'pending_action'
          || hasBlockedVerification(item)
          || (item.tasks ?? []).some((t) => deriveTaskDisplayStatus(t, item).code === 'pending_action' || t.blocker === 'human_review'));
    }
    if (filter === 'verifying') return ds.code === 'verifying';
    if (filter === 'accepted') return Boolean(item.accepted);
    if (filter === 'failed') return ['failed', 'cancelled'].includes(item.state);
    return true;
  }
  if (!filter || filter === 'all') return item.state !== 'archived';
  return item.state === filter;
}

function goalHintPills(g, occReason) {
  const pills = [];
  if (g.legacy && g.requiredCapabilities?.includes('capability.unresolved')) {
    pills.push({ text: '迁移待核实', cls: 'warn' });
  } else if ((g.capabilityGaps ?? []).length > 0) {
    pills.push({ text: '能力待就绪', cls: 'warn' });
  }
  if (g.authorizationRef) {
    const now = Date.now();
    const root = g.authorization;
    const valid = root && root.goalRevision === g.revision && root.revokedAt === null && root.validFrom <= now && root.validUntil > now;
    if (!valid && g.state !== 'archived') pills.push({ text: '待授权', cls: 'warn' });
  }
  if (occReason && String(occReason).includes('预算')) {
    pills.push({ text: '预算受限', cls: 'danger' });
  }
  return pills;
}

function formatDateTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  return new Date(ts).toLocaleString();
}

function formatFrontmatterEntry(key, value) {
  const kLabel = Object.hasOwn(FRONTMATTER_LABELS, key) ? FRONTMATTER_LABELS[key] : key;
  const vLabel = Object.hasOwn(FRONTMATTER_VALUES, value) ? FRONTMATTER_VALUES[value] : value;
  return [kLabel, vLabel];
}

function runCountsLabel(tasks) {
  const list = tasks ?? [];
  const accepted = list.filter((t) => t.accepted).length;
  return { accepted, total: list.length, pct: list.length ? Math.round((accepted / list.length) * 100) : 0 };
}

/**
 * Create a stateful master-detail Task workbench controller.
 * Preserves selection, status filter, expanded markdown objectives, and mobile detail mode across refreshes.
 */
export function createTasksController(deps) {
  const {
    esc,
    chip,
    btn,
    empty,
    states,
    blockers,
    goalAuthorization,
    triggerScopes,
    capabilityGaps,
    legacyPanel,
    occurrenceBudget,
    onSelectTab,
  } = deps;

  let selectedGoalId = null;
  let selectedRunId = null;
  let statusFilter = 'all';
  let mobileDetailOpen = false;
  let currentTab = 'once';
  let lastSnapshot = null;
  const expandedObjectives = new Set();

  const el = (id) => document.getElementById(id);

  function workerName(snapshot, workerId) {
    const match = (snapshot.workers ?? []).find((w) => w.id === workerId);
    return match?.title || workerId;
  }

  function statusChip(code, label) {
    return `<span class="chip" data-status="${esc(code)}">${esc(label || displayStatusText(code))}</span>`;
  }

  function metricMatches(key, tab, filter) {
    if (key === 'active' && tab !== 'runs' && filter === 'active') return true;
    if (key === 'running' && tab === 'runs' && filter === 'running') return true;
    if (key === 'auto_recovering' && tab === 'runs' && filter === 'auto_recovering') return true;
    if (key === 'pending_action' && tab === 'runs' && filter === 'pending_action') return true;
    if (key === 'paused' && tab !== 'runs' && filter === 'paused') return true;
    if (key === 'accepted' && tab === 'runs' && filter === 'accepted') return true;
    return false;
  }

  function renderMetrics(snapshot, tab) {
    const host = el('task-metrics');
    if (!host) return;
    const { activeGoals, runningRuns, autoRecoveringRuns, pending, pausedGoals, acceptedRuns } = computeTaskMetrics(snapshot);
    const items = [
      { key: 'active', label: '跟进中', count: activeGoals, tone: 'accent' },
      { key: 'running', label: '执行中', count: runningRuns, tone: 'accent' },
      { key: 'auto_recovering', label: '自动修复', count: autoRecoveringRuns, tone: autoRecoveringRuns > 0 ? 'warn' : 'muted' },
      { key: 'pending_action', label: '待处理', count: pending, tone: pending > 0 ? 'warn' : 'muted' },
      { key: 'paused', label: '已暂停', count: pausedGoals, tone: pausedGoals > 0 ? 'warn' : 'muted' },
      { key: 'accepted', label: '已验收', count: acceptedRuns, tone: 'ok' },
    ];
    host.innerHTML = items.map((item) => {
      const pressed = metricMatches(item.key, tab, statusFilter);
      return `<button type="button" class="task-kpi-pill" data-kpi="${item.key}" data-tone="${item.tone}" aria-pressed="${pressed}"><i></i><span>${esc(item.label)}</span><strong>${item.count}</strong></button>`;
    }).join('');
  }

  function renderStateFilters(snapshot, tab) {
    const host = el('task-state-filters');
    if (!host) return;
    let defs;
    if (tab === 'runs') {
      const runs = snapshot.runs;
      defs = [
        ['all', '全部', runs.length],
        ['running', '执行中', runs.filter((r) => matchesStateFilter(r, 'runs', 'running')).length],
        ['auto_recovering', '自动修复', runs.filter((r) => matchesStateFilter(r, 'runs', 'auto_recovering')).length],
        ['pending_action', '待处理', runs.filter((r) => matchesStateFilter(r, 'runs', 'pending_action')).length],
        ['verifying', '验收中', runs.filter((r) => matchesStateFilter(r, 'runs', 'verifying')).length],
        ['accepted', '已验收', runs.filter((r) => matchesStateFilter(r, 'runs', 'accepted')).length],
        ['failed', '未完成', runs.filter((r) => matchesStateFilter(r, 'runs', 'failed')).length],
      ];
    } else {
      const goals = snapshot.goals.filter((g) => g.kind === tab);
      const visibleGoals = goals.filter((g) => g.state !== 'archived');
      const archivedCount = goals.length - visibleGoals.length;
      if (statusFilter === 'archived' && archivedCount === 0) statusFilter = 'all';
      defs = [
        ['all', '全部', visibleGoals.length],
        ['active', '跟进中', goals.filter((g) => g.state === 'active').length],
        ['paused', '暂停', goals.filter((g) => g.state === 'paused').length],
        ['completed', '已完成', goals.filter((g) => g.state === 'completed').length],
      ];
      if (archivedCount > 0) defs.push(['archived', '已归档', archivedCount]);
    }
    host.innerHTML = defs.map(([key, label, count]) => (
      `<button type="button" class="task-filter-pill" data-state-filter="${key}" aria-pressed="${statusFilter === key}">${esc(label)} <span>${count}</span></button>`
    )).join('');
  }

  function renderGoalRow(snapshot, g) {
    const occReason = goalReasonText(snapshot.occurrences.find((o) => o.goalId === g.id)?.reason);
    const runCount = snapshot.runs.filter((r) => r.goalId === g.id).length;
    const latestRun = snapshot.runs.find((r) => r.goalId === g.id);
    const summary = summarizeObjective(g.objective, g.title);
    const schedule = formatShortSchedule(g);
    const pills = goalHintPills(g, occReason);
    const runIssue = latestRunIssue(snapshot, g.id, blockers);
    const liveStatus = activeTriggerStatus(snapshot, g.id);
    if (runIssue) {
      for (const text of runIssue.pills) pills.push({ text, cls: 'warn' });
    } else if (liveStatus) {
      const okKinds = new Set(['running', 'queued', 'planning']);
      pills.push({ text: liveStatus.label, cls: okKinds.has(liveStatus.kind) ? 'ok' : 'warn' });
    }
    const latestRunText = latestRun
      ? (runIssue?.paused ? ' · 最近执行已暂停' : runIssue?.blockedVerifications ? ' · 最近验收阻塞' : ` · 最近${states[latestRun.state] ?? latestRun.state}`)
      : '';
    const selected = g.id === selectedGoalId;
    const unresolvedLegacy = g.legacy && g.requiredCapabilities?.includes('capability.unresolved');
    const quickBtns = [];
    if (g.kind === 'recurring' && g.state === 'active') {
      if (liveStatus?.runId) quickBtns.push(`<button type="button" class="btn btn-sm" data-run-link="${esc(liveStatus.runId)}">查看执行</button>`);
      else if (liveStatus) quickBtns.push(`<button type="button" class="btn btn-sm" disabled>${esc(liveStatus.label)}</button>`);
      else quickBtns.push(btn('执行一次', 'goal-run', g.id));
    }
    if (g.state === 'active') quickBtns.push(btn('暂停', 'goal-pause', g.id, g.revision));
    else if (g.state === 'paused' && unresolvedLegacy) {
      const rs = g.legacyReviewStatus;
      if (rs && !rs.canAutoReview && !TERMINAL_LEGACY_STATES.has(rs.originalState ?? '')) {
        quickBtns.push(`<button type="button" class="btn btn-sm btn-primary" data-adopt-legacy="${esc(g.id)}">确认恢复</button>`);
      }
    } else if (g.state === 'paused') quickBtns.push(btn('恢复', 'goal-resume', g.id, g.revision));

    return `<article class="task-row" data-goal-id="${esc(g.id)}" data-state="${esc(g.state)}" data-selected="${selected}" tabindex="0" role="button" aria-pressed="${selected}">
      <div class="task-row-head">
        <span class="task-dot" data-state="${esc(g.state)}" aria-hidden="true"></span>
        <strong class="task-row-title">${esc(g.title)}</strong>
        ${chip(g.state)}
        ${pills.map((p) => `<span class="task-mini-pill" data-tone="${p.cls}">${esc(p.text)}</span>`).join('')}
      </div>
      <p class="task-row-summary">${esc(summary)}</p>
      <div class="task-row-foot">
        <div class="task-row-meta">
          <span class="task-meta-chip">${esc(schedule)}</span>
          <span class="task-meta-text">${runCount} 次执行${latestRunText}</span>
          ${occReason ? `<span class="task-meta-warn">${esc(occReason)}</span>` : ''}
        </div>
        ${quickBtns.length ? `<div class="task-row-actions">${quickBtns.join('')}</div>` : ''}
      </div>
    </article>`;
  }

  function renderRunRow(r) {
    const progress = runCountsLabel(r.tasks);
    const ds = deriveRunDisplayStatus(r);
    const selected = r.id === selectedRunId;
    const activeRun = r.state === 'active' || r.state === 'verifying';
    const isCancelling = activeRun && r.mode === 'cancelling';
    const hasStoppingAttempt = isCancelling && (r.tasks ?? []).some((t) => t.state === 'running' || t.blocker === 'execution_stopping');
    const showPauseOrResume = r.mode === 'paused' || runHasActiveWork(r);
    const quickBtns = !activeRun
      ? []
      : isCancelling
        ? (hasStoppingAttempt ? ['<button type="button" class="btn btn-sm" disabled>正在停止…</button>'] : [btn('立即取消', 'run-cancel', r.id, r.revision)])
        : [
            ...(showPauseOrResume ? [btn(r.mode === 'paused' ? '恢复' : '暂停', r.mode === 'paused' ? 'run-resume' : 'run-pause', r.id, r.revision)] : []),
            btn('取消', 'run-cancel', r.id, r.revision),
          ];

    return `<article class="task-row" data-run-id="${esc(r.id)}" data-state="${esc(r.state)}" data-display-status="${esc(ds.code)}" data-selected="${selected}" tabindex="0" role="button" aria-pressed="${selected}">
      <div class="task-row-head">
        <span class="task-dot" data-state="${esc(r.state)}" aria-hidden="true"></span>
        <strong class="task-row-title">${esc(r.title)}</strong>
        ${statusChip(ds.code, ds.label)}
      </div>
      <div class="task-run-progress">
        <div class="task-progress-bar" aria-hidden="true"><span style="width:${progress.pct}%"></span></div>
        <span class="task-meta-text">${r.accepted ? '业务目标已验收' : '业务目标未验收'} · ${progress.accepted}/${progress.total} 项已验收</span>
      </div>
      <div class="task-row-foot">
        <div class="task-row-meta">
          ${r.mode === 'paused' ? '<span class="task-mini-pill" data-tone="warn">已暂停</span>' : ''}
          ${ds.code === 'pending_action' ? '<span class="task-mini-pill" data-tone="warn">待处理</span>' : ''}
          ${ds.code === 'auto_recovering' ? '<span class="task-mini-pill" data-tone="warn">自动修复中</span>' : ''}
          <span class="task-meta-text">${r.tasks?.length ?? 0} 个步骤</span>
        </div>
        ${quickBtns.length ? `<div class="task-row-actions">${quickBtns.join('')}</div>` : ''}
      </div>
    </article>`;
  }

  function renderGoalDetail(snapshot, g) {
    const { meta, body } = extractFrontmatter(g.objective);
    const cleanedBody = body.replace(INTAKE_PREFIX_RE, '').trim();
    const isLong = cleanedBody.length > 420;
    const isExpanded = expandedObjectives.has(g.id);
    const occ = snapshot.occurrences.find((o) => o.goalId === g.id);
    const occReason = goalReasonText(occ?.reason);
    const goalRuns = snapshot.runs.filter((r) => r.goalId === g.id);
    const runIssue = latestRunIssue(snapshot, g.id, blockers);
    const acceptedCount = goalRuns.filter((r) => r.accepted).length;
    const unresolvedLegacy = g.legacy && g.requiredCapabilities?.includes('capability.unresolved');
    const now = Date.now();
    const root = g.authorization;
    const authValid = root && root.goalRevision === g.revision && root.revokedAt === null && root.validFrom <= now && root.validUntil > now;
    const authLabel = !g.authorizationRef
      ? '无需额外授权'
      : authValid
        ? (root.validUntil === 253402300799999 ? '已授权 · 直到撤销' : `已授权 · ${new Date(root.validUntil).toLocaleDateString()} 到期`)
        : '待你授权';

    const liveStatus = activeTriggerStatus(snapshot, g.id);
    const actionButtons = [];
    if (g.kind === 'recurring' && g.state === 'active') {
      if (liveStatus?.runId) actionButtons.push(`<button type="button" class="btn btn-sm btn-primary" data-run-link="${esc(liveStatus.runId)}">查看实时执行</button>`);
      else if (liveStatus) actionButtons.push(`<button type="button" class="btn btn-sm" disabled>${esc(liveStatus.label)}</button>`);
      else actionButtons.push(btn('执行一次', 'goal-run', g.id));
    }
    if (g.state === 'active' || (g.state === 'paused' && !unresolvedLegacy)) {
      actionButtons.push(btn(g.state === 'paused' ? '恢复目标' : '暂停目标', g.state === 'paused' ? 'goal-resume' : 'goal-pause', g.id, g.revision));
    }
    if (['active', 'paused'].includes(g.state) && !unresolvedLegacy) {
      actionButtons.push(`<button type="button" class="btn btn-sm" data-edit-goal="${esc(g.id)}">编辑目标</button>`);
    }
    const reviewStatus = g.legacyReviewStatus;
    const terminalLegacy = TERMINAL_LEGACY_STATES.has(reviewStatus?.originalState ?? '');
    if (unresolvedLegacy && g.state === 'paused') {
      if (reviewStatus && !reviewStatus.canAutoReview) {
        actionButtons.push(`<button type="button" class="btn btn-sm ${terminalLegacy ? '' : 'btn-primary'}" data-adopt-legacy="${esc(g.id)}">${terminalLegacy ? '以此为模板新建' : '确认并恢复为新版任务'}</button>`);
      } else {
        actionButtons.push(btn('核实能力并准备恢复', 'goal-review-legacy', g.id, g.revision));
        actionButtons.push(`<button type="button" class="btn btn-sm" data-adopt-legacy="${esc(g.id)}">确认并重建启用</button>`);
      }
    }
    if (g.state !== 'archived') actionButtons.push(btn('停止并归档', 'goal-archive', g.id, g.revision));

    const alerts = [];
    if (unresolvedLegacy && g.state === 'paused') {
      if (reviewStatus && !reviewStatus.canAutoReview) {
        for (const reason of reviewStatus.reasons ?? []) alerts.push(reason);
        alerts.push(
          terminalLegacy
            ? '此记录在旧版中已结束，不会自动恢复；如需再次执行，可点击「以此为模板新建」。'
            : '点击上方「确认并恢复为新版任务」确认目标与周期，即可作为新版任务立即启用（提交时可自动归档原旧版暂停记录）。'
        );
      } else {
        alerts.push('此任务来自旧版迁移，当前默认暂停。请先核实能力与执行范围后再恢复，不会自动重放历史操作。');
      }
    } else if (occReason) {
      alerts.push(`最近触发状态：${occReason}`);
    }
    if ((g.capabilityGaps ?? []).length > 0 && !unresolvedLegacy) {
      alerts.push(`有 ${g.capabilityGaps.length} 项执行条件尚未满足，请在下方查看详情。`);
    }

    const triggerDetails = (g.triggerSpec ?? []).filter((t) => t && (t.objective || t.scope || t.kind !== 'manual'));
    const nextDueList = (g.nextDue ?? []).filter((n) => n.at !== null).sort((a, b) => a.at - b.at);

    return `<div class="task-detail-inner">
      <button type="button" class="btn btn-sm task-mobile-back" data-task-back>← 返回任务列表</button>
      <header class="task-detail-head">
        <div class="task-detail-kicker">
          <span class="task-kind-pill">${g.kind === 'recurring' ? '长期任务' : '临时任务'}</span>
          ${chip(g.state)}
          <span class="task-id-hint">v${esc(g.revision)}</span>
        </div>
        <h3>${esc(g.title)}</h3>
      </header>

      ${actionButtons.length ? `<div class="task-detail-actions">${actionButtons.join('')}</div>` : ''}
      ${runIssue ? `<div class="task-callout compact" data-tone="warn">${ICONS.alert}<div>${runIssue.details.map((d) => `<p>${esc(d)}</p>`).join('')}</div><button type="button" class="btn btn-sm" data-run-link="${esc(runIssue.runId)}">查看卡点执行</button></div>` : liveStatus ? `<div class="task-callout compact" data-tone="ok"><div><p>${esc(liveStatus.detail)}</p></div>${liveStatus.runId ? `<button type="button" class="btn btn-sm" data-run-link="${esc(liveStatus.runId)}">查看实时执行</button>` : ''}</div>` : (() => {
        const failedIssue = latestFailedRunIssue(snapshot, g.id);
        return failedIssue ? `<div class="task-callout compact" data-tone="warn">${ICONS.alert}<div>${failedIssue.details.map((d) => `<p>${esc(d)}</p>`).join('')}</div><button type="button" class="btn btn-sm" data-run-link="${esc(failedIssue.runId)}">查看失败执行</button></div>` : '';
      })()}
      ${alerts.length ? `<div class="task-callout" data-tone="warn">${ICONS.alert}<div>${alerts.map((a) => `<p>${esc(a)}</p>`).join('')}${occurrenceBudget(g)}</div>${occ && occ.state === 'blocked' && occ.reason !== 'goal_budget_exhausted' && g.state === 'active' ? btn('重试规划', 'retry-plan', JSON.stringify({ goalId: occ.goalId, key: occ.key })) : ''}</div>` : occurrenceBudget(g)}

      <div class="task-facts-grid">
        <div class="task-fact"><dt>调度计划</dt><dd>${esc(g.kind === 'recurring' ? (scheduleText(g) || formatShortSchedule(g)) : '一次性委托')}${nextDueList.length && g.state === 'active' ? `<small>下次：${esc(formatDateTime(nextDueList[0].at))}</small>` : ''}</dd></div>
        <div class="task-fact"><dt>执行统计</dt><dd>${goalRuns.length} 次执行 · ${acceptedCount} 次已验收</dd></div>
        <div class="task-fact"><dt>所需能力</dt><dd class="task-cap-list">${(g.requiredCapabilities ?? []).length ? (g.requiredCapabilities ?? []).map((c) => `<span class="task-meta-chip">${esc(humanCapability(c))}</span>`).join('') : '<span>待装配</span>'}</dd></div>
        <div class="task-fact"><dt>授权状态</dt><dd>${esc(authLabel)}</dd></div>
      </div>

      ${meta.length ? `<div class="task-fm-row">${meta.map(([k, v]) => {
        const [kl, vl] = formatFrontmatterEntry(k, v);
        return `<span class="task-fm-badge"><em>${esc(kl)}</em><strong>${esc(vl)}</strong></span>`;
      }).join('')}</div>` : ''}

      <section class="task-detail-section">
        <h4>目标说明</h4>
        <div class="task-md-wrap${isLong && !isExpanded ? ' clamped' : ''}">
          <div class="task-md-prose">${renderMarkdown(cleanedBody || '暂无目标说明')}</div>
        </div>
        ${isLong ? `<button type="button" class="btn btn-sm task-expand-btn" data-toggle-objective="${esc(g.id)}">${isExpanded ? '收起说明' : '展开完整说明'}</button>` : ''}
      </section>

      ${(g.acceptance ?? []).length ? `<section class="task-detail-section">
        <h4>验收标准</h4>
        <ol class="task-checklist">${g.acceptance.map((item) => `<li>${esc(item)}</li>`).join('')}</ol>
      </section>` : ''}

      ${triggerDetails.length ? `<section class="task-detail-section">
        <h4>触发计划明细（${triggerDetails.length}）</h4>
        <div class="task-trigger-cards">${triggerDetails.map((t) => {
          const single = formatShortSchedule({ kind: 'recurring', triggerSpec: [t] });
          const next = (g.nextDue ?? []).find((n) => n.id === t.id && n.at !== null);
          return `<div class="task-trigger-card">
            <div class="task-trigger-card-head"><strong>${esc(single)}</strong>${next ? `<span>下次 ${esc(formatDateTime(next.at))}</span>` : ''}</div>
            ${t.objective ? `<p>${esc(t.objective)}</p>` : ''}
          </div>`;
        }).join('')}</div>
      </section>` : ''}

      ${triggerScopes(g)}
      ${goalAuthorization(g)}
      ${capabilityGaps(g)}

      <section class="task-detail-section">
        <h4>关联执行记录（${goalRuns.length}）</h4>
        ${goalRuns.length
          ? `<ul class="task-linked-runs">${goalRuns.slice(0, 6).map((r) => `<li>
              <button type="button" class="task-linked-run" data-run-link="${esc(r.id)}">
                <span class="task-dot" data-state="${esc(r.state)}" aria-hidden="true"></span>
                <span class="task-linked-run-title">${esc(r.title)}</span>
                ${chip(r.state)}
                ${r.mode === 'paused' && ['active', 'verifying'].includes(r.state) ? '<span class="task-mini-pill" data-tone="warn">已暂停</span>' : ''}
                ${r.verifications?.some((v) => v.state === 'blocked') ? '<span class="task-mini-pill" data-tone="warn">验收阻塞</span>' : ''}
                <span class="task-meta-text">${r.accepted ? '已验收' : '未验收'}</span>
              </button>
            </li>`).join('')}</ul>`
          : '<p class="meta">暂无执行记录，触发后将在此展示。</p>'}
      </section>

      ${legacyPanel(g)}
    </div>`;
  }

  function renderRunDetail(snapshot, r) {
    const progress = runCountsLabel(r.tasks);
    const runDs = deriveRunDisplayStatus(r);
    const activeRun = r.state === 'active' || r.state === 'verifying';
    const isCancelling = activeRun && r.mode === 'cancelling';
    const hasStoppingAttempt = isCancelling && (r.tasks ?? []).some((t) => t.state === 'running' || t.blocker === 'execution_stopping');
    const showPauseOrResume = r.mode === 'paused' || runHasActiveWork(r);
    const pendingPanel = buildPendingActionPanelMarkup(snapshot, r, { esc, btn, blockers });
    const hasProviderBlock = !pendingPanel.coversRunBlocked && r.verifications?.some((v) => v.reason === 'goal_provider_unavailable' && !(v.subject === 'task' && pendingPanel.coveredTaskIds.has(v.id)));
    const otherBlocked = [...new Set((r.verifications ?? []).filter((v) => {
      if (v.state !== 'blocked' || !v.reason || v.reason === 'goal_provider_unavailable') return false;
      if (v.subject === 'task' && pendingPanel.coveredTaskIds.has(v.id)) return false;
      if (v.subject === 'run' && pendingPanel.coversRunBlocked) return false;
      return true;
    }).map((v) => goalReasonText(v.reason)))];
    const hasBudgetBlock = r.tasks.some((t) => t.blocker === 'budget') || r.verifications?.some((v) => v.reason === 'goal_budget_exhausted');
    const showBudget = hasBudgetBlock ? btn('调整本次预算', 'budget-run', r.id, r.budget?.version ?? '') : '';

    return `<div class="task-detail-inner">
      <button type="button" class="btn btn-sm task-mobile-back" data-task-back>← 返回执行记录</button>
      <header class="task-detail-head">
        <div class="task-detail-kicker">
          <span class="task-kind-pill">执行记录</span>
          ${statusChip(runDs.code, runDs.label)}
          <span class="task-mini-pill" data-tone="${r.accepted ? 'ok' : 'muted'}">${r.accepted ? '业务目标已验收' : '业务目标未验收'}</span>
        </div>
        <h3>${esc(r.title)}</h3>
      </header>

      ${activeRun || (hasBudgetBlock && r.budget) ? `<div class="task-detail-actions">
        ${activeRun && !isCancelling && showPauseOrResume ? btn(r.mode === 'paused' ? '恢复执行' : '暂停执行', r.mode === 'paused' ? 'run-resume' : 'run-pause', r.id, r.revision) : ''}
        ${activeRun && !isCancelling ? btn('取消执行', 'run-cancel', r.id, r.revision) : ''}
        ${isCancelling ? (hasStoppingAttempt ? '<button type="button" class="btn btn-sm" disabled>正在安全停止…</button>' : btn('立即取消（保留待核实记录）', 'run-cancel', r.id, r.revision)) : ''}
        ${r.budget && hasBudgetBlock ? showBudget : ''}
      </div>` : ''}

      ${pendingPanel.html}
      <div class="task-run-summary-card">
        <div class="task-run-summary-head">
          <strong>步骤进度</strong>
          <span>${progress.accepted} / ${progress.total} 项已验收</span>
        </div>
        <div class="task-progress-bar lg" aria-hidden="true"><span style="width:${progress.pct}%"></span></div>
        ${r.budget ? `<p class="meta">模型步数 ${esc(r.budget.chargedSteps)}/${esc(r.budget.policy.maxModelSteps)} · 生成 Token ${esc(r.budget.chargedGeneratedTokens)}/${esc(r.budget.policy.maxGeneratedTokens)}</p>` : ''}
      </div>

      ${hasProviderBlock ? `<div class="task-callout" data-tone="warn">${ICONS.alert}<div><p>等待模型环境恢复后继续验收，不会重复执行外部操作。</p></div></div>` : ''}
      ${otherBlocked.length ? `<div class="task-callout" data-tone="warn">${ICONS.alert}<div>${otherBlocked.map((msg) => `<p>${esc(msg)}</p>`).join('')}</div></div>` : ''}

      <section class="task-detail-section">
        <h4>执行步骤时间线（${r.tasks.length}）</h4>
        <ol class="run-timeline">
          ${r.tasks.map((t, idx) => {
            const tv = (r.verifications ?? []).find((v) => v.subject === 'task' && v.id === t.id);
            const ds = deriveTaskDisplayStatus(t, r);
            const hasExplicitActions = Array.isArray(t.availableActions);
            const autoOpenObs = r.tasks.length <= 2;
            const taskIncidents = runFailureDetails(snapshot, r).filter((i) => i.taskId === t.id);
            const recoveryMarkup = buildTaskRecoveryMarkup(t, r, { esc, taskIndex: idx, taskTotal: r.tasks.length });
            return `<li id="step-${esc(t.id)}" class="run-step" data-state="${esc(t.state)}" data-display-status="${esc(ds.code)}">
              <span class="run-step-dot" aria-hidden="true"></span>
              <div class="run-step-body">
                <div class="run-step-head">
                  <strong>${esc(t.title)}</strong>
                  ${statusChip(ds.code, ds.label)}
                  ${t.blocker ? `<span class="task-mini-pill" data-tone="warn">${esc(blockers[t.blocker] ?? blockerText(t.blocker))}</span>` : ''}
                </div>
                ${recoveryMarkup}
                ${tv && tv.state === 'blocked' ? `<div class="task-callout compact" data-tone="warn"><div><p>验收阻塞：${esc(goalReasonText(tv.reason))}</p></div>${hasExplicitActions ? '' : btn('重新验收', 'retry-verification', JSON.stringify({ subject: tv.subject, id: tv.id }))}</div>` : ''}
                ${taskIncidents.length
                  ? taskIncidents.map((i) => `<p class="task-step-incident">失败原因：${esc(i.label)}${i.detail && i.detail !== i.code ? `（${esc(i.detail.slice(0, 220))}）` : ''}</p>`).join('')
                  : (t.incidents ?? []).length
                    ? (t.state === 'succeeded'
                        ? `<details class="task-step-incident-note"><summary>执行期间曾记录 ${esc(t.incidents.length)} 条异常（已恢复并通过验收）</summary>${t.incidents.map((i) => {
                            const label = goalReasonText(i.evidence?.code);
                            const detail = String(i.evidence?.detail ?? '').trim();
                            return `<p class="meta">${esc(incidentLayerText(i.suspectedLayer))} · ${esc(label)}${detail && detail !== i.evidence?.code ? `：${esc(detail.slice(0, 260))}` : ''}</p>`;
                          }).join('')}</details>`
                        : t.incidents.map((i) => {
                            const label = goalReasonText(i.evidence?.code);
                            const detail = String(i.evidence?.detail ?? '').trim();
                            return `<p class="task-step-incident">问题记录：${esc(label)}${detail && detail !== i.evidence?.code ? `（${esc(detail.slice(0, 220))}）` : ''}</p>`;
                          }).join(''))
                    : ''}
                ${(t.artifacts ?? []).map((a) => `<p class="meta"><a target="_blank" rel="noopener" href="/api/goal-runtime/browser-artifacts/${encodeURIComponent(a.id)}">查看本次截图</a> · ${esc(a.target)}</p>`).join('')}
                ${(t.attempts ?? []).map((a) => {
                  const obs = a.observation ? String(a.observation) : '';
                  const openObs = autoOpenObs && obs.length > 0 && obs.length <= 240;
                  const effLabel = a.effectResolution && Object.hasOwn(EFFECT_RESOLUTION_LABELS, a.effectResolution) ? EFFECT_RESOLUTION_LABELS[a.effectResolution] : null;
                  return `<div class="run-attempt">
                    <div class="run-attempt-meta">
                      <span class="task-meta-chip">${esc(workerName(snapshot, a.workerId))}</span>
                      <span>第 ${esc(a.number)} 次</span>
                      <span class="task-mini-pill" data-tone="${a.stopped ? 'ok' : 'warn'}">${a.stopped ? '执行已停止' : '停止未核实'}</span>
                      ${effLabel ? `<span class="task-mini-pill" data-tone="${a.effectResolution === 'confirmed' ? 'ok' : 'muted'}">${esc(effLabel)}</span>` : ''}
                      ${a.sandbox ? `<span class="task-mini-pill" data-tone="${a.sandbox.enforcementVerified ? 'ok' : 'muted'}">${esc(a.sandbox.ref.backendId)} · ${a.sandbox.enforcementVerified ? '隔离已核实' : '隔离待核实'}</span>` : ''}
                    </div>
                    ${obs ? `<details class="run-obs"${openObs ? ' open' : ''}><summary>执行回执预览</summary><pre>${esc(obs)}</pre></details>` : ''}
                  </div>`;
                }).join('')}
              </div>
            </li>`;
          }).join('')}
        </ol>
      </section>
    </div>`;
  }

  function visibleIds(tab) {
    const listEl = el('task-list');
    if (!listEl) return [];
    const attr = tab === 'runs' ? 'data-run-id' : 'data-goal-id';
    return Array.from(listEl.querySelectorAll(`.task-row[${attr}]`))
      .filter((row) => row instanceof HTMLElement && !row.hidden)
      .map((row) => row.getAttribute(attr))
      .filter(Boolean);
  }

  function renderDetail(snapshot, tab) {
    const detail = el('task-detail');
    const split = el('task-split');
    if (!detail || !split) return;
    const ids = visibleIds(tab);

    if (tab === 'runs') {
      if (!selectedRunId || !ids.includes(selectedRunId)) {
        selectedRunId = ids[0] ?? null;
      }
      const run = snapshot.runs.find((r) => r.id === selectedRunId);
      detail.innerHTML = run ? renderRunDetail(snapshot, run) : empty('history', '选择一条执行记录', '点击左侧任意执行记录，查看步骤时间线、工位回执与验收证据。');
    } else {
      if (!selectedGoalId || !ids.includes(selectedGoalId)) {
        selectedGoalId = ids[0] ?? null;
      }
      const goal = snapshot.goals.find((g) => g.id === selectedGoalId && g.kind === tab);
      detail.innerHTML = goal ? renderGoalDetail(snapshot, goal) : empty('tasks', '选择一个任务', '点击左侧任意任务，查看结构化目标、验收标准、计划与授权状态。');
    }

    const listEl = el('task-list');
    if (listEl) {
      const attr = tab === 'runs' ? 'data-run-id' : 'data-goal-id';
      const activeId = tab === 'runs' ? selectedRunId : selectedGoalId;
      listEl.querySelectorAll(`.task-row[${attr}]`).forEach((row) => {
        const hit = row.getAttribute(attr) === activeId;
        row.setAttribute('data-selected', String(hit));
        row.setAttribute('aria-pressed', String(hit));
      });
    }
    split.classList.toggle('mobile-detail-open', mobileDetailOpen && ids.length > 0);
  }

  function filterTasks() {
    const listEl = el('task-list');
    const filterInput = el('task-filter');
    const countEl = el('task-list-count');
    if (!listEl || !countEl) return;
    const q = filterInput instanceof HTMLInputElement ? filterInput.value.trim().toLocaleLowerCase() : '';
    const rows = Array.from(listEl.querySelectorAll('.task-row'));
    let visible = 0;
    for (const row of rows) {
      if (!(row instanceof HTMLElement)) continue;
      const match = !q || row.textContent.toLocaleLowerCase().includes(q);
      row.hidden = !match;
      if (match) visible++;
    }
    listEl.querySelectorAll('.task-group').forEach((group) => {
      if (!(group instanceof HTMLElement)) return;
      const anyVisible = Array.from(group.querySelectorAll('.task-row')).some((r) => r instanceof HTMLElement && !r.hidden);
      group.hidden = !anyVisible;
    });
    countEl.textContent = `共 ${rows.length} 项${q ? ` · 匹配 ${visible}` : ''}`;
    listEl.querySelector('[data-search-empty]')?.remove();
    if (q && rows.length && !visible) {
      listEl.insertAdjacentHTML('beforeend', `<div data-search-empty>${empty('search', '未找到匹配记录', '换一个关键词或切换状态筛选试试。')}</div>`);
    }
    if (lastSnapshot) renderDetail(lastSnapshot, currentTab);
  }

  function render(snapshot, tab) {
    lastSnapshot = snapshot;
    currentTab = tab;
    renderMetrics(snapshot, tab);
    renderStateFilters(snapshot, tab);

    const listEl = el('task-list');
    if (!listEl) return;
    if (tab === 'runs') {
      const runs = snapshot.runs.filter((r) => matchesStateFilter(r, tab, statusFilter));
      listEl.innerHTML = runs.length
        ? runs.map((r) => renderRunRow(r)).join('')
        : empty('history', statusFilter === 'all' ? '暂无执行记录' : '当前筛选下无执行记录', statusFilter === 'all' ? '当目标被触发后，每次执行与验收证据将在这里展示。' : '切换筛选条件或等待目标触发。');
    } else {
      const goals = snapshot.goals.filter((g) => g.kind === tab && matchesStateFilter(g, tab, statusFilter));
      const groups = [
        ['active', '跟进中', goals.filter((g) => goalStateGroup(g.state) === 'active')],
        ['paused', '暂停 / 待核实', goals.filter((g) => goalStateGroup(g.state) === 'paused')],
        ['completed', '已完成', goals.filter((g) => goalStateGroup(g.state) === 'completed')],
        ['archived', '已归档', goals.filter((g) => goalStateGroup(g.state) === 'archived')],
      ].filter(([, , items]) => items.length > 0);
      listEl.innerHTML = groups.length
        ? groups.map(([key, label, items]) => `<section class="task-group" data-group="${key}">
            <header class="task-group-head"><span class="task-dot" data-state="${key}" aria-hidden="true"></span><strong>${esc(label)}</strong><span>${items.length}</span></header>
            <div class="task-group-rows">${items.map((g) => renderGoalRow(snapshot, g)).join('')}</div>
          </section>`).join('')
        : empty(
            'tasks',
            statusFilter === 'all' ? (tab === 'once' ? '还没有临时任务' : '还没有长期任务') : '当前筛选下无任务',
            statusFilter === 'all'
              ? (tab === 'once' ? '把一次性委托交给 Kith，执行完后保留结果。' : '交给 Kith 一个持续关注的目标，按计划执行。')
              : '切换筛选条件或新建任务。',
            '<button type="button" class="btn btn-primary" data-new-goal>＋ 新建任务</button>'
          );
    }

    filterTasks();
  }

  function handleTabChanged(nextTab) {
    currentTab = nextTab;
    statusFilter = 'all';
    mobileDetailOpen = false;
  }

  function selectGoal(goalId, kind) {
    selectedGoalId = goalId;
    statusFilter = 'all';
    mobileDetailOpen = false;
    onSelectTab(kind === 'recurring' ? 'recurring' : 'once', true);
  }

  function selectRun(runId) {
    selectedRunId = runId;
    statusFilter = 'all';
    mobileDetailOpen = true;
    onSelectTab('runs', true);
  }

  function handleClick(target) {
    const kpi = target.closest('[data-kpi]');
    if (kpi instanceof HTMLElement) {
      const key = kpi.dataset.kpi;
      if (key === 'pending_action') {
        const approvalsEl = el('approvals');
        if (approvalsEl && !approvalsEl.hidden) approvalsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        const nextFilter = currentTab === 'runs' && statusFilter === key ? 'all' : key;
        statusFilter = nextFilter;
        mobileDetailOpen = false;
        onSelectTab('runs', true);
        return true;
      }
      if (key === 'running' || key === 'auto_recovering' || key === 'accepted') {
        const nextFilter = currentTab === 'runs' && statusFilter === key ? 'all' : key;
        statusFilter = nextFilter;
        mobileDetailOpen = false;
        onSelectTab('runs', true);
        return true;
      }
      const nextFilter = currentTab !== 'runs' && statusFilter === key ? 'all' : key;
      statusFilter = nextFilter;
      mobileDetailOpen = false;
      onSelectTab(currentTab === 'runs' ? 'recurring' : currentTab, true);
      return true;
    }

    const filterBtn = target.closest('[data-state-filter]');
    if (filterBtn instanceof HTMLElement) {
      statusFilter = filterBtn.dataset.stateFilter || 'all';
      mobileDetailOpen = false;
      if (lastSnapshot) render(lastSnapshot, currentTab);
      return true;
    }

    if (target.closest('[data-task-back]')) {
      mobileDetailOpen = false;
      el('task-split')?.classList.remove('mobile-detail-open');
      return true;
    }

    const toggleObj = target.closest('[data-toggle-objective]');
    if (toggleObj instanceof HTMLElement) {
      const id = toggleObj.dataset.toggleObjective;
      if (id) {
        if (expandedObjectives.has(id)) expandedObjectives.delete(id);
        else expandedObjectives.add(id);
        if (lastSnapshot) renderDetail(lastSnapshot, currentTab);
      }
      return true;
    }

    const scrollStep = target.closest('[data-scroll-step]');
    if (scrollStep instanceof HTMLElement) {
      const stepEl = document.getElementById(scrollStep.dataset.scrollStep || '');
      if (stepEl) stepEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return true;
    }

    if (target.closest('[data-scroll-approvals]')) {
      const approvalsEl = el('approvals');
      if (approvalsEl) approvalsEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return true;
    }

    if (target.closest('[data-action], [data-run-link], [data-authorize-goal], [data-new-goal], [data-adopt-legacy], [data-edit-goal], [data-scroll-step], [data-scroll-approvals], a, summary, select, input, textarea')) {
      return false;
    }

    const row = target.closest('.task-row');
    if (row instanceof HTMLElement && el('task-list')?.contains(row)) {
      const goalId = row.dataset.goalId;
      const runId = row.dataset.runId;
      if (goalId) selectedGoalId = goalId;
      if (runId) selectedRunId = runId;
      mobileDetailOpen = true;
      if (lastSnapshot) renderDetail(lastSnapshot, currentTab);
      return true;
    }
    return false;
  }

  function handleKeydown(e) {
    if (!(e.target instanceof HTMLElement)) return;
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.task-row')) {
      e.preventDefault();
      handleClick(e.target);
    }
  }

  return { render, filterTasks, handleTabChanged, selectGoal, selectRun, handleClick, handleKeydown };
}

import { ICONS } from './icons.js';
import { renderMarkdown } from './markdown.js';
import { goalReasonText, scheduleText } from './goal-user-panels.js';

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
  if (!run) return null;
  const paused = run.mode === 'paused';
  const blockedVerifications = (run.verifications ?? []).filter((v) => v.state === 'blocked');
  const blockedReasons = [...new Set(
    blockedVerifications
      .map((v) => (v.reason === 'goal_provider_unavailable' ? '等待模型环境恢复后继续验收' : goalReasonText(v.reason)))
      .filter(Boolean)
  )];
  const taskBlockers = [...new Set(
    (run.tasks ?? [])
      .filter((t) => t.blocker)
      .map((t) => blockerLabels[t.blocker] ?? t.blocker)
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
    if (filter === 'running') return ['active', 'verifying', 'ready', 'running'].includes(item.state);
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

  function metricMatches(key, tab, filter) {
    if (key === 'active' && tab !== 'runs' && filter === 'active') return true;
    if (key === 'running' && tab === 'runs' && filter === 'running') return true;
    if (key === 'paused' && tab !== 'runs' && filter === 'paused') return true;
    if (key === 'accepted' && tab === 'runs' && filter === 'accepted') return true;
    return false;
  }

  function renderMetrics(snapshot, tab) {
    const host = el('task-metrics');
    if (!host) return;
    const activeGoals = snapshot.goals.filter((g) => g.state === 'active').length;
    const activeRuns = snapshot.runs.filter((r) => ['active', 'verifying'].includes(r.state)).length;
    const pending = snapshot.approvals.length + (snapshot.scopeRequests ?? []).length;
    const pausedGoals = snapshot.goals.filter((g) => g.state === 'paused').length;
    const acceptedRuns = snapshot.runs.filter((r) => r.accepted).length;

    const items = [
      { key: 'active', label: '跟进中', count: activeGoals, tone: 'accent' },
      { key: 'running', label: '后台执行', count: activeRuns, tone: 'accent' },
      { key: 'pending', label: '待你决定', count: pending, tone: pending > 0 ? 'warn' : 'muted' },
      { key: 'paused', label: '暂停', count: pausedGoals, tone: pausedGoals > 0 ? 'warn' : 'muted' },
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
        ['running', '执行中', runs.filter((r) => ['active', 'verifying', 'ready', 'running'].includes(r.state)).length],
        ['accepted', '已验收', runs.filter((r) => r.accepted).length],
        ['failed', '未完成', runs.filter((r) => ['failed', 'cancelled'].includes(r.state)).length],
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
      pills.push({ text: liveStatus.label, cls: 'ok' });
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
    const selected = r.id === selectedRunId;
    const activeRun = r.state === 'active' || r.state === 'verifying';
    const quickBtns = activeRun
      ? [
          btn(r.mode === 'paused' ? '恢复' : '暂停', r.mode === 'paused' ? 'run-resume' : 'run-pause', r.id, r.revision),
          btn('取消', 'run-cancel', r.id, r.revision),
        ]
      : [];

    return `<article class="task-row" data-run-id="${esc(r.id)}" data-state="${esc(r.state)}" data-selected="${selected}" tabindex="0" role="button" aria-pressed="${selected}">
      <div class="task-row-head">
        <span class="task-dot" data-state="${esc(r.state)}" aria-hidden="true"></span>
        <strong class="task-row-title">${esc(r.title)}</strong>
        ${chip(r.state)}
      </div>
      <div class="task-run-progress">
        <div class="task-progress-bar" aria-hidden="true"><span style="width:${progress.pct}%"></span></div>
        <span class="task-meta-text">${r.accepted ? '业务目标已验收' : '业务目标未验收'} · ${progress.accepted}/${progress.total} 项已验收</span>
      </div>
      <div class="task-row-foot">
        <div class="task-row-meta">
          ${r.mode === 'paused' ? '<span class="task-mini-pill" data-tone="warn">已暂停</span>' : ''}
          ${r.verifications?.some((v) => v.state === 'blocked') ? '<span class="task-mini-pill" data-tone="warn">验收待处理</span>' : ''}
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
    const activeRun = r.state === 'active' || r.state === 'verifying';
    const hasProviderBlock = r.verifications?.some((v) => v.reason === 'goal_provider_unavailable');
    const otherBlocked = [...new Set((r.verifications ?? []).filter((v) => v.state === 'blocked' && v.reason && v.reason !== 'goal_provider_unavailable').map((v) => goalReasonText(v.reason)))];
    const hasBudgetBlock = r.tasks.some((t) => t.blocker === 'budget') || r.verifications?.some((v) => v.reason === 'goal_budget_exhausted');
    const showBudget = hasBudgetBlock ? btn('调整本次预算', 'budget-run', r.id, r.budget?.version ?? '') : '';

    return `<div class="task-detail-inner">
      <button type="button" class="btn btn-sm task-mobile-back" data-task-back>← 返回执行记录</button>
      <header class="task-detail-head">
        <div class="task-detail-kicker">
          <span class="task-kind-pill">执行记录</span>
          ${chip(r.state)}
          <span class="task-mini-pill" data-tone="${r.accepted ? 'ok' : 'muted'}">${r.accepted ? '业务目标已验收' : '业务目标未验收'}</span>
        </div>
        <h3>${esc(r.title)}</h3>
      </header>

      ${activeRun || (hasBudgetBlock && r.budget) ? `<div class="task-detail-actions">
        ${activeRun ? btn(r.mode === 'paused' ? '恢复执行' : '暂停执行', r.mode === 'paused' ? 'run-resume' : 'run-pause', r.id, r.revision) : ''}
        ${activeRun ? btn('取消执行', 'run-cancel', r.id, r.revision) : ''}
        ${r.budget && hasBudgetBlock ? showBudget : ''}
      </div>` : ''}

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
          ${r.tasks.map((t) => {
            const tv = (r.verifications ?? []).find((v) => v.subject === 'task' && v.id === t.id);
            const autoOpenObs = r.tasks.length <= 2;
            const taskIncidents = runFailureDetails(snapshot, r).filter((i) => i.taskId === t.id);
            return `<li class="run-step" data-state="${esc(t.state)}">
              <span class="run-step-dot" aria-hidden="true"></span>
              <div class="run-step-body">
                <div class="run-step-head">
                  <strong>${esc(t.title)}</strong>
                  ${chip(t.state)}
                  ${t.blocker ? `<span class="task-mini-pill" data-tone="warn">${esc(blockers[t.blocker] ?? t.blocker)}</span>` : ''}
                </div>
                ${tv && tv.state === 'blocked' ? `<div class="task-callout compact" data-tone="warn"><div><p>验收阻塞：${esc(goalReasonText(tv.reason))}</p></div>${btn('重新验收', 'retry-verification', JSON.stringify({ subject: tv.subject, id: tv.id }))}</div>` : ''}
                ${taskIncidents.length ? taskIncidents.map((i) => `<p class="task-step-incident">失败原因：${esc(i.label)}${i.detail && i.detail !== i.code ? `（${esc(i.detail.slice(0, 220))}）` : ''}</p>`).join('') : (t.incidents ?? []).map((i) => `<p class="task-step-incident">问题记录：${esc(i.suspectedLayer)} · ${esc(i.state)} · ${esc(goalReasonText(i.evidence.code))}</p>`).join('')}
                ${(t.artifacts ?? []).map((a) => `<p class="meta"><a target="_blank" rel="noopener" href="/api/goal-runtime/browser-artifacts/${encodeURIComponent(a.id)}">查看本次截图</a> · ${esc(a.target)}</p>`).join('')}
                ${(t.attempts ?? []).map((a) => {
                  const obs = a.observation ? String(a.observation) : '';
                  const openObs = autoOpenObs && obs.length > 0 && obs.length <= 240;
                  return `<div class="run-attempt">
                    <div class="run-attempt-meta">
                      <span class="task-meta-chip">${esc(workerName(snapshot, a.workerId))}</span>
                      <span>第 ${esc(a.number)} 次</span>
                      <span class="task-mini-pill" data-tone="${a.stopped ? 'ok' : 'warn'}">${a.stopped ? '执行已停止' : '停止未核实'}</span>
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
      if (key === 'pending') {
        el('approvals')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return true;
      }
      if (key === 'running' || key === 'accepted') {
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

    if (target.closest('[data-action], [data-run-link], [data-new-goal], [data-adopt-legacy], [data-edit-goal], a, summary, select, input, textarea')) {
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

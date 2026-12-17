/**
 * Pure, DOM-free view-model & canonical status dictionary for the Work/Office UI.
 * Single source of truth for mood palettes, platform badges, run statuses, and CTA guardrails.
 *
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamRecord} WorkstreamRecord
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamDetailRecord} WorkstreamDetailRecord
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamMood} WorkstreamMood
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamFixAction} WorkstreamFixAction
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamPlatformHealth} WorkstreamPlatformHealth
 * @typedef {import('../src/contracts/workstream-types.js').WorkstreamActivityItem} WorkstreamActivityItem
 */

/** @type {Record<WorkstreamMood, { label: string; shortLabel: string; cls: string; body: string; shade: string; glow: string; screen: string }>} */
export const MOOD_META = {
  working: {
    label: '干活中',
    shortLabel: '干活',
    cls: 'badge-mood-working',
    body: '#f97316',
    shade: '#c2410c',
    glow: 'rgba(249,115,22,0.22)',
    screen: '#1f1712',
  },
  attention: {
    label: '待确认',
    shortLabel: '待确认',
    cls: 'badge-mood-attention',
    body: '#eab308',
    shade: '#a16207',
    glow: 'rgba(234,179,8,0.22)',
    screen: '#26210f',
  },
  slacking: {
    label: '摸鱼中',
    shortLabel: '摸鱼',
    cls: 'badge-mood-slacking',
    body: '#22c55e',
    shade: '#15803d',
    glow: 'rgba(34,197,94,0.20)',
    screen: '#112218',
  },
  sick: {
    label: '生病',
    shortLabel: '生病',
    cls: 'badge-mood-sick',
    body: '#ef4444',
    shade: '#b91c1c',
    glow: 'rgba(239,68,68,0.22)',
    screen: '#2a1215',
  },
};

/** @type {Record<WorkstreamPlatformHealth['status'], { label: string }>} */
export const PLATFORM_STATUS_META = {
  ok: { label: '正常' },
  running: { label: '执行中' },
  warn: { label: '待核实' },
  error: { label: '异常' },
  idle: { label: '待命' },
};

/** @type {Record<string, string>} */
export const TRACE_PLATFORM_STATUS_LABELS = {
  done: '正常',
  running: '执行中',
  blocked: '受阻',
  failed: '失败',
  ok: '正常',
  warn: '待核实',
  error: '异常',
  idle: '待命',
};

/** @type {Record<string, string>} */
export const RUN_STATUS_LABELS = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '等待确认',
  needs_human_check: '需人工确认',
  done: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
  summarizing: '整理结果中',
};

export const ACTIVE_RUN_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'needs_human_check']);
export const RUNNING_CTA_GUARD_REASON = '当前任务执行中，完成后自动更新';
const MUTATING_DIAG_ACTIONS = new Set(['ask_fix', 'retry_now', 'clear_wait', 'set_wakeup']);

/** @param {unknown} raw @returns {string} */
export function cleanSummaryText(raw) {
  return String(raw || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** @param {Partial<WorkstreamRecord> | null | undefined} ws @returns {boolean} */
export function isWorkstreamRunning(ws) {
  if (!ws) return false;
  return ws.phase === 'running' || Boolean(ws.recentRuns?.some((r) => r.status === 'running'));
}

/**
 * Compute consistent desk subtitle and timestamp shared by full renders and live SSE events.
 * @param {Partial<WorkstreamRecord> | null | undefined} ws
 * @param {Partial<WorkstreamDetailRecord> | null | undefined} [detail]
 * @returns {{ text: string; at: string }}
 */
export function computeDeskSubText(ws, detail = null) {
  const running = isWorkstreamRunning(ws);
  const wsLive = ws?.latestActivity || null;
  const detLive = detail?.activity?.[0] || null;
  const live = wsLive && detLive
    ? ((detLive.at || '') > (wsLive.at || '') ? detLive : wsLive)
    : (wsLive || detLive);
  const liveSummary = cleanSummaryText(live?.summary);
  const diagTitle = cleanSummaryText(ws?.diagnosis?.title);
  const waitReason = cleanSummaryText(ws?.waitReason);
  if (running) {
    return { text: liveSummary || waitReason || '执行中', at: live?.at || ws?.updatedAt || '' };
  }
  return { text: diagTitle || liveSummary || waitReason || '空闲待命中', at: live?.at || ws?.updatedAt || '' };
}

/**
 * Derive a single consistent view-model for both desk card and inspector pane.
 * Enforces running-state invariants, CTA mutual-exclusion guardrails, and unified terminology.
 *
 * @param {Partial<WorkstreamRecord> | null | undefined} ws
 * @param {Partial<WorkstreamDetailRecord> | null | undefined} [detail]
 */
export function deriveWorkstreamViewModel(ws, detail = null) {
  const runs = ws?.recentRuns || [];
  const hasWaitingApproval = runs.some((r) => r.status === 'waiting_approval')
    || ws?.diagnosis?.code === 'approval_pending';
  const isRunning = isWorkstreamRunning(ws);
  const healthRaw = ws?.platformHealth || [];

  /** @type {WorkstreamMood} */
  let mood = 'slacking';
  if (hasWaitingApproval) {
    mood = 'attention';
  } else if (isRunning && ws?.status !== 'done' && ws?.status !== 'archived') {
    mood = 'working';
  } else if (ws?.mood && Object.hasOwn(MOOD_META, ws.mood)) {
    mood = ws.mood;
  } else if (
    ws?.diagnosis?.severity === 'error'
    || ws?.phase === 'circuit_open'
    || ws?.waitFor?.toLowerCase?.().startsWith('login:')
    || runs[0]?.status === 'failed'
    || healthRaw.some((p) => p.status === 'error')
    || ws?.businessHealth?.some((b) => b.status === 'error')
  ) {
    mood = 'sick';
  } else if (
    ws?.diagnosis?.severity === 'warn'
    || ws?.phase === 'waiting_user'
    || runs.some((r) => r.status === 'needs_human_check')
    || healthRaw.some((p) => p.status === 'warn')
  ) {
    mood = 'attention';
  }

  const moodMeta = MOOD_META[mood];
  const diag = ws?.diagnosis || null;
  const isApproval = diag?.code === 'approval_pending';

  let statusLabel;
  if (mood === 'working') {
    statusLabel = '干活中';
  } else if (mood === 'sick') {
    statusLabel = '生病';
  } else if (mood === 'slacking') {
    statusLabel = '摸鱼中';
  } else if (ws?.statusLabel) {
    statusLabel = ws.statusLabel;
  } else if (isApproval) {
    statusLabel = '待审批';
  } else if (diag?.code === 'uncertain_action' || healthRaw.some((p) => p.status === 'warn')) {
    statusLabel = '待核实';
  } else if (diag?.code === 'missing_timer') {
    statusLabel = '待排期';
  } else {
    statusLabel = '待确认';
  }

  const banner = diag
    ? (() => {
        /** @type {'error' | 'warn' | 'running_notice'} */
        const mode = isRunning && !isApproval ? 'running_notice' : diag.severity;
        const headingPrefix = mode === 'running_notice'
          ? 'ℹ 运行中参考'
          : mode === 'error' ? '🩺 故障诊断' : '⚠ 需要注意';
        const actions = (diag.actions || []).map((a) => {
          const guarded = mode === 'running_notice' && MUTATING_DIAG_ACTIONS.has(a.kind);
          return {
            ...a,
            primary: guarded ? false : Boolean(a.primary),
            disabled: guarded,
            disabledReason: guarded ? RUNNING_CTA_GUARD_REASON : '',
          };
        });
        return {
          mode,
          code: diag.code,
          headingPrefix,
          title: diag.title,
          cause: diag.cause,
          guide: diag.guide,
          platforms: diag.platforms || [],
          recoverySummary: diag.recoverySummary || '',
          actions,
          guardNotice: mode === 'running_notice' ? `${RUNNING_CTA_GUARD_REASON}；并发修改类操作已暂时锁定。` : '',
        };
      })()
    : ws?.waitReason
      ? { mode: /** @type {const} */ ('wait'), waitFor: ws.waitFor || ws.phase || '', waitReason: ws.waitReason }
      : null;

  const platforms = healthRaw.map((p) => {
    const status = p.status || 'idle';
    const label = PLATFORM_STATUS_META[status]?.label || status;
    const tip = `${p.platform} · ${label}${p.detail ? `：${p.detail}` : ''}`;
    const isLoginWait = (ws?.waitFor || '').toLowerCase() === `login:${p.platform.toLowerCase()}`;
    const bannerCoversUncertain = Boolean(
      p.uncertainActionId
      && diag?.code === 'uncertain_action'
      && (
        !diag.platforms?.length
        || diag.platforms.some((name) => name.toLowerCase() === p.platform.toLowerCase())
        || String(diag.cause || '').includes(p.uncertainActionId)
      )
    );
    const bannerCoversLogin = Boolean(
      isLoginWait
      && diag?.code === 'login_required'
      && diag.actions?.some((a) => a.kind === 'open_login')
    );

    /** @type {Array<{ kind: 'reconcile' | 'diagnose' | 'login' | 'jump_trace' | 'open_monitoring'; label: string; primary: boolean; disabled: boolean; disabledReason: string; platform?: string; actionId?: string; taskId?: string }>} */
    const actions = [];
    const hasNeedsCheck = String(p.detail || '').includes('待人工核实');
    if (hasNeedsCheck) {
      actions.push({
        kind: 'open_monitoring',
        label: '去核实事件',
        primary: !banner?.actions?.some((a) => a.kind === 'open_monitoring'),
        disabled: false,
        disabledReason: '',
        platform: p.platform,
      });
    }
    if (p.uncertainActionId) {
      if (!bannerCoversUncertain) {
        actions.push({
          kind: 'reconcile',
          label: '核验未决台账',
          primary: !isRunning,
          disabled: isRunning,
          disabledReason: isRunning ? RUNNING_CTA_GUARD_REASON : '',
          platform: p.platform,
          actionId: p.uncertainActionId,
        });
      }
      actions.push({ kind: 'login', label: '查看登录态', primary: false, disabled: false, disabledReason: '', platform: p.platform });
    } else if (isLoginWait) {
      actions.push({
        kind: 'login',
        label: `去登录 ${p.platform}`,
        primary: !bannerCoversLogin && !isRunning,
        disabled: false,
        disabledReason: '',
        platform: p.platform,
      });
      actions.push({
        kind: 'diagnose',
        label: `排查 ${p.platform}`,
        primary: false,
        disabled: isRunning,
        disabledReason: isRunning ? RUNNING_CTA_GUARD_REASON : '',
        platform: p.platform,
      });
    } else {
      actions.push({
        kind: 'diagnose',
        label: `排查 ${p.platform}`,
        primary: false,
        disabled: isRunning,
        disabledReason: isRunning ? RUNNING_CTA_GUARD_REASON : '',
        platform: p.platform,
      });
      actions.push({ kind: 'login', label: '查看登录态', primary: false, disabled: false, disabledReason: '', platform: p.platform });
    }
    if (p.taskId) {
      actions.push({ kind: 'jump_trace', label: '查看相关步骤', primary: false, disabled: false, disabledReason: '', taskId: p.taskId });
    }
    return { ...p, status, label, tip, actions };
  });

  const sub = computeDeskSubText(ws, detail);
  return {
    slug: ws?.slug || '',
    title: ws?.title || '',
    mood,
    moodMeta,
    statusLabel,
    isRunning,
    hasWaitingApproval,
    triggerCta: {
      disabled: isRunning,
      label: isRunning ? '赶工中...' : '立即跑一轮',
      title: isRunning ? RUNNING_CTA_GUARD_REASON : '',
    },
    banner,
    platforms,
    deskSubText: sub.text,
    deskSubTimeIso: sub.at,
  };
}

/**
 * Resolve normalized UI mood for a workstream record.
 * @param {Partial<WorkstreamRecord> | null | undefined} ws
 * @returns {WorkstreamMood}
 */
export function classifyWorkerMood(ws) {
  return deriveWorkstreamViewModel(ws).mood;
}

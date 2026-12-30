import { modelExecutionLabel } from './model-execution.js';
import { createWorkChat, renderWorkMessage, workChatText } from './work-chat.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { bindMonitoringPanel, renderMonitoringPanel } from './work-monitoring-panel.js';
import { createWorkStore } from './work-store.js';
import {
  RUN_STATUS_LABELS,
  TRACE_PLATFORM_STATUS_LABELS,
  cleanSummaryText,
  deriveWorkstreamViewModel,
} from './work-view-model.js';

function matchesPlatformActivity(a, platform) {
  const target = String(platform || '').trim().toLowerCase();
  if (!target) return false;
  if (a.platform && a.platform.toLowerCase() === target) return true;
  const sum = String(a.summary || '').toLowerCase();
  return sum.includes(`【${target}】`) || sum.includes(target);
}
const KIND_ICON = { monitor: '检', trigger: '触', tool: '执', task_status: '态', receipt: '回', chat: '谈', recovery: '复' };
const activitySummary=a=>a.detail==='thought'?'模型处理中；实际执行事实请查看任务轨迹。':cleanSummaryText(a.summary);

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(Date.parse(iso));
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export function formatTraceStep(ev) {
  const at = ev.at ? `<span class="field-hint">${escapeHtml(fmtTime(ev.at))}</span>` : '';
  const row = (tag, body, cls = '') =>
    `<div class="trace-step-row ${cls}"><span class="trace-step-tag">${tag}</span><div class="trace-step-body">${body}</div>${at}</div>`;

  if (ev.step === 'tool') return row('🔧 工具', `<strong>${escapeHtml(String(ev.title || 'tool'))}</strong> <span class="badge-pill">${escapeHtml(String(ev.status || ''))}</span>`);
  if (ev.step === 'thought') return '';
  if (ev.step === 'effort') return row('⚙ 档位', `${escapeHtml(String(ev.tier || ''))}${ev.model ? ` · ${escapeHtml(String(ev.model))}` : ''}${ev.reason ? ` (${escapeHtml(String(ev.reason))})` : ''}`);
  if (ev.step === 'model') return row('🧠 模型', `${escapeHtml(String(ev.engine || ''))}${ev.model ? ` · ${escapeHtml(String(ev.model))}` : ''}`);
  if (ev.step === 'platform') {
    const cls = ev.status === 'failed' || ev.status === 'blocked' ? 'trace-step-err' : '';
    const statusText = TRACE_PLATFORM_STATUS_LABELS[String(ev.status || '')] || String(ev.status || '');
    return row('🌐 平台', `<strong>${escapeHtml(String(ev.platform || ''))}</strong> <span class="badge-pill">${escapeHtml(statusText)}</span> ${escapeHtml(String(ev.detail || ''))}`, cls);
  }
  if (ev.step === 'shell_recovery') return row('🩹 自愈', '宿主机命令被拦截，已自动切换内置工具方案继续执行', 'trace-step-warn');
  if (ev.step === 'lessons') {
    const n = Array.isArray(ev.lessonIds) ? ev.lessonIds.length : 0;
    return row('📚 经验', ev.cleanBaseline ? '洁净基线对照轮（跳过既有套路）' : `已注入 ${n} 条历史经验规则`);
  }
  if (ev.step === 'budget_extended') return row('➕ 额度', `已追加工具步数额度（当前 ${Number(ev.limit || ev.extra || 0)}）`);
  if (ev.step === 'budget_paused') return row('⏸ 额度', '工具调用达到本轮上限，已停下等待处理', 'trace-step-warn');
  if (ev.step === 'acp_done' || ev.step === 'worker_done') return row('✅ 完成', `调用工具 ${Number(ev.toolCalls || 0)} 次 · ${escapeHtml(String(ev.stopReason || 'end_turn'))}`);
  if (ev.step === 'worker_failed') return row('❌ 中断', `执行失败 · 共调用工具 ${Number(ev.toolCalls || 0)} 次 · ${escapeHtml(String(ev.stopReason || ''))}`, 'trace-step-err');
  if (ev.step === 'error') return row('❌ 异常', escapeHtml(String(ev.error || '')), 'trace-step-err');
  if (ev.step === 'permission_auto_approved') return row('✓ 放行', `${escapeHtml(String(ev.toolName || 'tool'))}${ev.kind ? ` (${escapeHtml(String(ev.kind))})` : ''}`);
  if (ev.step === 'permission_auto_denied') return row(ev.decision === 'redirect' ? '🩹 改道' : '⛔ 拦截', `${escapeHtml(String(ev.toolName || 'tool'))}${ev.reason ? ` · ${escapeHtml(String(ev.reason))}` : ''}`, ev.decision === 'redirect' ? 'trace-step-warn' : 'trace-step-err');
  if (ev.step === 'approval_paused' || ev.step === 'approval_resolved') return row(ev.step === 'approval_paused' ? '⏸ 待审' : '✔ 审批', escapeHtml(String(ev.title || ev.toolName || ev.decision || '')));
  if (ev.step === 'start') return row('▶ 启动', escapeHtml(Array.isArray(ev.resourceKeys) && ev.resourceKeys.length ? ev.resourceKeys.join(', ') : '无锁冲突'));
  return row(`• ${escapeHtml(String(ev.step || 'step'))}`, escapeHtml(JSON.stringify(ev)));
}

export function initWorkInspectorPane({
  root, api, workStore = createWorkStore({ api }), showToast, openPreview, openWorkInChat, openTask,
  onTrigger, onEdit, onEditWake, onClearWait, onTogglePause, onToggleArchive,
  onOpenLogin, onOpenLiveBrowser, onOpenApprovals,
}) {
  let currentTab = 'activity';
  let activityFilter = 'all';
  /** @type {string | null} */
  let lastSlug = null;
  const panel = document.createElement('div');
  panel.className = 'inspector-content';
  root.replaceChildren(panel);

  const chat = createWorkChat({
    api,
    showToast,
    render: () => { if (currentTab === 'chat' && workStore.getDetail(workStore.getSelectedSlug())) render(); },
    refresh: (slug) => slug === workStore.getSelectedSlug() && workStore.loadDetail(slug, { force: true }),
  });

  const renderEmpty = () => {
    chat.syncForm(root, null);
    panel.innerHTML = '<div class="inspector-empty"><strong>请选择一个长期目标</strong><p class="muted small">查看目标的运行状态、平台诊断和执行记录。</p></div>';
  };

  /** @param {ReturnType<typeof deriveWorkstreamViewModel>} vm */
  const renderDiagnosis = (vm) => {
    const b = vm.banner;
    if (!b) return '';
    if (b.mode === 'wait') {
      return `<div class="work-wait-banner inspector-banner"><strong>当前状态 (${escapeHtml(b.waitFor)})：</strong><span>${escapeHtml(b.waitReason)}</span></div>`;
    }
    const plats = b.platforms.length
      ? `<div class="diag-plat-tags">${b.platforms.map((p) => `<span class="badge-pill badge-warn">${escapeHtml(p)}</span>`).join('')}</div>` : '';
    const rec = b.recoverySummary ? `<span class="diag-recovery-tag">${escapeHtml(b.recoverySummary)}</span>` : '';
    const btns = b.actions.map((a, idx) =>
      `<button type="button" class="btn btn-sm ${a.primary ? 'btn-primary' : ''}" data-diag-idx="${idx}" ${a.disabled ? 'disabled' : ''}${a.disabledReason ? ` title="${escapeHtml(a.disabledReason)}"` : ''}>${escapeHtml(a.label)}</button>`
    ).join('');
    return `
      <section class="work-diag-card diag-${escapeHtml(b.mode)}" aria-label="故障诊断与修复引导">
        <div class="diag-head">
          <div class="diag-title-group">
            <strong>${b.headingPrefix}：${escapeHtml(b.title)}</strong>
            ${rec}
          </div>
          ${plats}
        </div>
        <p class="diag-cause">${escapeHtml(b.cause)}</p>
        <p class="diag-guide">处理指引：${escapeHtml(b.guide)}</p>
        ${b.guardNotice ? `<p class="diag-guard-note">${escapeHtml(b.guardNotice)}</p>` : ''}
        ${btns ? `<div class="row-actions diag-actions">${btns}</div>` : ''}
      </section>`;
  };

  /** @param {ReturnType<typeof deriveWorkstreamViewModel>} vm @param {any[]} activityList */
  const renderPlatforms = (vm, activityList = []) => {
    if (!vm.platforms.length) return '';
    const selectedPlatform = workStore.getSelectedPlatform();
    const activeItem = vm.platforms.find((p) => p.platform === selectedPlatform) || null;
    const chips = vm.platforms.map((p) => `
      <button type="button" class="platform-chip plat-${escapeHtml(p.status)}" data-plat-select="${escapeHtml(p.platform)}" aria-pressed="${selectedPlatform === p.platform}" title="${escapeHtml(p.tip)}">
        <span class="plat-dot"></span>
        <span>${escapeHtml(p.platform)}</span>
        <span class="plat-state-text">${escapeHtml(p.label)}</span>
      </button>`).join('');
    const matched = activeItem
      ? activityList.filter((a) => matchesPlatformActivity(a, activeItem.platform)).slice(0, 3)
      : [];
    const recentHtml = activeItem
      ? matched.length
        ? `<div class="platform-detail-events">${matched.map((a) => `<div class="platform-detail-ev"><span>${escapeHtml(activitySummary(a))}</span><span class="field-hint">${escapeHtml(fmtTime(a.at))}</span></div>`).join('')}</div>`
        : '<div class="field-hint">暂无该平台近期步骤记录</div>'
      : '';
    const actionBtns = activeItem
      ? activeItem.actions.map((a, idx) =>
          `<button type="button" class="btn btn-sm ${a.primary ? 'btn-primary' : ''}" data-plat-act="${idx}" ${a.disabled ? 'disabled' : ''}${a.disabledReason ? ` title="${escapeHtml(a.disabledReason)}"` : ''}>${escapeHtml(a.label)}</button>`
        ).join('')
      : '';
    const detailHtml = activeItem ? `
      <div class="platform-detail-box">
        <div class="platform-detail-main">
          <strong>${escapeHtml(activeItem.platform)} · ${escapeHtml(activeItem.label)}</strong>
          <span>${escapeHtml(activeItem.detail || '暂无详细说明')}${activeItem.uncertainActionId ? ` · 未决台账 ${escapeHtml(activeItem.uncertainActionId)}` : ''}</span>
          ${activeItem.updatedAt ? `<span class="field-hint">${escapeHtml(fmtTime(activeItem.updatedAt))}</span>` : ''}
          ${recentHtml}
        </div>
        <div class="row-actions">${actionBtns}</div>
      </div>` : '';
    return `<div class="platform-health-wrap"><div class="platform-health-bar">${chips}</div>${detailHtml}</div>`;
  };

  const renderActivity = (detail) => {
    const selectedPlatform = workStore.getSelectedPlatform();
    const mon = detail.lastMonitor
      ? `<div class="work-kv"><strong>最近盯哨巡检：${escapeHtml(detail.lastMonitor.summary)}</strong><span class="field-hint">${escapeHtml(detail.lastMonitor.detail || '')} · ${escapeHtml(fmtTime(detail.lastMonitor.at))}</span></div>` : '';
    const all = detail.activity || [];
    const isRecovery = (a) => a.kind === 'recovery' || a.status === 'error' || a.status === 'warn';
    const isPlat = (a) => Boolean(a.platform) || /【[^】]+】/.test(a.summary || '');
    const recCount = all.filter(isRecovery).length;
    const platCount = all.filter(isPlat).length;
    const selList = selectedPlatform ? all.filter((a) => matchesPlatformActivity(a, selectedPlatform)) : [];
    const selPill = selectedPlatform
      ? `<button type="button" class="filter-pill ${activityFilter === 'selected_platform' ? 'active' : ''}" data-act-filter="selected_platform">仅看 ${escapeHtml(selectedPlatform)} (${selList.length})</button>`
      : '';
    const filterBar = `
      <div class="activity-filter-bar" role="group" aria-label="动态筛选">
        <button type="button" class="filter-pill ${activityFilter === 'all' ? 'active' : ''}" data-act-filter="all">全部 (${all.length})</button>
        <button type="button" class="filter-pill ${activityFilter === 'recovery' ? 'active' : ''}" data-act-filter="recovery">异常与自愈 (${recCount})</button>
        <button type="button" class="filter-pill ${activityFilter === 'platform' ? 'active' : ''}" data-act-filter="platform">平台进度 (${platCount})</button>
        ${selPill}
      </div>`;
    const list = activityFilter === 'selected_platform' && selectedPlatform ? selList
      : activityFilter === 'recovery' ? all.filter(isRecovery)
      : activityFilter === 'platform' ? all.filter(isPlat) : all;
    if (!list.length) {
      return `${mon}${filterBar}<p class="muted small">${all.length ? '当前筛选条件下暂无记录。' : '当前还没有记录到该工位的实时动态；触发跑一轮或发起对话后会立刻显示。'}</p>`;
    }
    const items = list.map((a) => `
      <div class="activity-item status-${escapeHtml(a.status || 'ok')} kind-${escapeHtml(a.kind || 'tool')}">
        <span class="activity-dot" aria-hidden="true">${KIND_ICON[a.kind] || '•'}</span>
        <div class="activity-content">
          <div class="activity-head">
            <span class="activity-summary">${a.platform ? `<span class="badge-pill">${escapeHtml(a.platform)}</span> ` : ''}${escapeHtml(activitySummary(a))}</span>
            <span class="field-hint">${escapeHtml(fmtTime(a.at))}</span>
          </div>
          ${a.detail ? `<div class="field-hint">${escapeHtml(a.detail)}</div>` : ''}
          ${a.taskId ? `<div class="row-actions"><button type="button" class="btn btn-sm" data-jump-trace="${escapeHtml(a.taskId)}">查看任务轨迹</button></div>` : ''}
        </div>
      </div>`).join('');
    return `${mon}${filterBar}<div class="activity-timeline">${items}</div>`;
  };

  const renderChat = (detail) => {
    const slug = workStore.getSelectedSlug();
    const msgs = detail.chatMessages || [];
    const summaryHtml = detail.scopeSummary
      ? `<details class="work-details"><summary>较早对话压缩摘要 (${escapeHtml(fmtTime(detail.scopeSummaryUpdatedAt))})</summary><div class="work-details-body"><pre class="trace-raw">${escapeHtml(detail.scopeSummary)}</pre></div></details>` : '';
    const pending = chat.pendingHtml(slug, msgs);
    if (!msgs.length && !pending) {
      return `${summaryHtml}<p class="muted small">这个打工人还没和你在工位单独聊过。直接在下方发一句消息，以后都会存在这里。</p>`;
    }
    return `${summaryHtml}<div class="drawer-chat-list">${msgs.map((m) => renderWorkMessage(m, fmtTime(m.createdAt))).join('')}${pending}</div>`;
  };

  const renderRuns = (detail) => {
    const runs = detail.workstream?.recentRuns || [];
    if (!runs.length) return '<p class="muted small">这个目标暂无已记录的后台任务。</p>';
    return `<div class="stack-list">${runs.map((r) => {
      const badgeCls = r.status === 'done' ? 'badge-ok' : (r.status === 'failed' || r.status === 'waiting_approval' || r.status === 'needs_human_check' ? 'badge-warn' : '');
      return `
        <div class="card work-run-detail-card">
          <div class="work-run-row">
            <div class="work-run-main">
              <div class="work-run-head"><strong>${escapeHtml(r.title)}</strong><span class="badge-pill ${badgeCls}">${escapeHtml(RUN_STATUS_LABELS[r.status] || r.status)}</span></div>
              ${modelExecutionLabel(r)}
              ${r.receipt ? '<div class="muted small">已有回执；具体可核对事实请查看轨迹。</div>' : ''}
              <span class="field-hint">${escapeHtml(r.id)} · ${escapeHtml(fmtTime(r.updatedAt))}</span>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-sm" data-expand-trace="${escapeHtml(r.id)}">查看任务轨迹</button>
              ${r.receipt?.artifactPath ? `<button type="button" class="btn btn-sm" data-insp-art="${escapeHtml(r.receipt.artifactPath)}">查看结果</button>` : ''}
            </div>
          </div>
        </div>`;
    }).join('')}</div>`;
  };

  const renderPlan = (detail) => {
    const ws = detail.workstream;
    const skills = ws.skills?.length ? `<div class="work-artifacts">${ws.skills.map((s) => `<button type="button" class="artifact-chip" data-insp-skill="${escapeHtml(s.id)}">SOP: ${escapeHtml(s.name)}</button>`).join('')}</div>` : '';
    const arts = ws.artifacts?.length ? `<div class="work-artifacts">${ws.artifacts.map((a) => `<button type="button" class="artifact-chip" data-insp-art="${escapeHtml(a.relPath)}" data-insp-kind="${escapeHtml(a.kind)}" data-insp-name="${escapeHtml(a.name)}">${a.kind === 'image' ? '🖼' : a.kind === 'video' ? '🎬' : '📄'} ${escapeHtml(a.name)}</button>`).join('')}</div>` : '';
    return `${skills}${arts}<div class="work-plan-md md-body">${renderMarkdown(ws.rawContent || '')}</div>`;
  };

  const runDiagnosisAction = async (ws, action, detail) => {
    if (!action || action.disabled) return;
    if (action.kind === 'set_wakeup') return onEditWake?.(ws);
    if (action.kind === 'clear_wait') return onClearWait?.(ws);
    if (action.kind === 'open_login') return onOpenLogin?.(ws, action.platform);
    if (action.kind === 'open_live_browser') return onOpenLiveBrowser?.(ws);
    if (action.kind === 'retry_now') return onTrigger?.(ws);
    if (action.kind === 'open_approvals') return onOpenApprovals?.();
    if (action.kind === 'open_monitoring') {
      currentTab = 'monitoring';
      render();
      const first = ws.diagnosis?.code === 'uncertain_action' ? '[data-unverified-actions]' : '[data-event-needs-check]';
      const fallback = first === '[data-unverified-actions]' ? '[data-event-needs-check]' : '[data-unverified-actions]';
      (panel.querySelector(first) || panel.querySelector(fallback))?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (action.kind === 'open_trace') {
      currentTab = 'runs';
      const id = action.taskId || ws.recentRuns?.[0]?.id;
      if (id) return openTask?.(id);
      return render();
    }
    if (action.kind === 'ask_fix') {
      currentTab = 'chat';
      render();
      if (action.prompt) return chat.sendQuick(ws.slug, action.prompt, detail?.chatMessages || []);
      return chat.focusInput(root);
    }
  };

  const runPlatformAction = async (ws, action, detail) => {
    if (!action || action.disabled) return;
    if (action.kind === 'login') return onOpenLogin?.(ws, action.platform);
    if (action.kind === 'open_monitoring') {
      currentTab = 'monitoring';
      render();
      const first = ws.diagnosis?.code === 'uncertain_action' ? '[data-unverified-actions]' : '[data-event-needs-check]';
      const fallback = first === '[data-unverified-actions]' ? '[data-event-needs-check]' : '[data-unverified-actions]';
      (panel.querySelector(first) || panel.querySelector(fallback))?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (action.kind === 'jump_trace' && action.taskId) {
      currentTab = 'runs';
      return openTask?.(action.taskId);
    }
    if (action.kind === 'reconcile') {
      currentTab = 'monitoring';
      render();
      const escId = action.actionId
        ? (typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(String(action.actionId))
          : String(action.actionId).replace(/["\\]/g, '\\$&'))
        : '';
      const target = escId ? panel.querySelector(`[data-unverified-action="${escId}"]`) : null;
      (target || panel.querySelector('[data-unverified-actions]'))?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (action.kind === 'diagnose') {
      currentTab = 'chat';
      render();
      return chat.sendQuick(ws.slug, `请只读排查平台「${action.platform}」的当前阻塞或失败原因，不要影响已完成的平台，检查后给出或执行修复方案。`, detail?.chatMessages || []);
    }
  };

  const render = () => {
    const slug = workStore.getSelectedSlug();
    const detail = workStore.getDetail(slug);
    if (!slug || !detail) return renderEmpty();
    const ws = detail.workstream;
    const vm = deriveWorkstreamViewModel(ws, detail);
    const tabHtml = currentTab === 'activity' ? renderActivity(detail)
      : currentTab === 'chat' ? renderChat(detail)
      : currentTab === 'monitoring' ? renderMonitoringPanel(detail)
      : currentTab === 'runs' ? renderRuns(detail) : renderPlan(detail);

    const prev = panel.querySelector('.inspector-body[data-chat]');
    const scrollTop = prev?.scrollTop ?? 0;
    const follow = !prev || prev.scrollHeight - prev.clientHeight - scrollTop < 32;
    panel.innerHTML = `
      <div class="inspector-head">
        <div class="inspector-title-wrap">
          <div class="work-title-row"><h3>${escapeHtml(ws.title)}</h3><span class="status-badge">${escapeHtml(vm.isRunning?'正在推进':vm.hasWaitingApproval?'待确认':({active:'跟进中',paused:'已暂停',done:'已结束',archived:'已归档'}[ws.status]||'状态待核实'))}</span></div>
          <div class="muted small">工位 ${escapeHtml(ws.slug)} · 聊天 ${(detail.chatMessages || []).length} 条 · 动态 ${(detail.activity || []).length} 条</div>
        </div>
        <div class="row-actions inspector-actions">
          <button type="button" class="btn btn-sm btn-primary" data-insp-trigger ${vm.triggerCta.disabled ? 'disabled' : ''}${vm.triggerCta.title ? ` title="${escapeHtml(vm.triggerCta.title)}"` : ''}>${escapeHtml(vm.triggerCta.label)}</button>
          <button type="button" class="btn btn-sm" data-insp-refresh>刷新</button>
          <details class="inspector-more-menu">
            <summary class="btn btn-sm">更多 ▾</summary>
            <div class="inspector-more-panel">
              <button type="button" class="menu-item-btn" data-insp-main-chat>去主对话查看</button>
              <button type="button" class="menu-item-btn" data-model-scope="${escapeHtml(ws.slug)}">分配模型</button>
              <button type="button" class="menu-item-btn" data-insp-edit>编辑工位/排期</button>
              <button type="button" class="menu-item-btn" data-insp-pause>${ws.status === 'paused' ? '恢复工位' : '暂停（摸鱼）'}</button>
              <button type="button" class="menu-item-btn" data-insp-archive>${ws.status === 'archived' ? '取消归档' : '归档隐藏'}</button>
            </div>
          </details>
        </div>
      </div>
      ${renderDiagnosis(vm)}
      ${ws.nextWakeup ? `<div class="work-wait-banner inspector-banner"><strong>下次唤醒</strong><time>${escapeHtml(new Date(ws.nextWakeup.wakeAtIso).toLocaleString())}</time></div>` : ''}
      ${renderPlatforms(vm, detail.activity || [])}
      <div class="work-tablist drawer-tablist" role="tablist" aria-label="选中打工人详情标签">
        <button type="button" role="tab" class="work-tab" data-insp-tab="activity" aria-selected="${currentTab === 'activity'}">实时动态</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="monitoring" aria-selected="${currentTab === 'monitoring'}">监控与事件 (${(detail.monitorPlans || []).length}${(detail.unverifiedActions || []).length ? ` · 待核验 ${(detail.unverifiedActions || []).length}` : ''})</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="chat" aria-selected="${currentTab === 'chat'}">作业聊天 (${(detail.chatMessages || []).length})</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="runs" aria-selected="${currentTab === 'runs'}">执行步骤 (${(ws.recentRuns || []).length})</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="plan" aria-selected="${currentTab === 'plan'}">档案与产出</button>
      </div>
      <div class="inspector-body" ${currentTab === 'chat' ? 'data-chat' : ''}>${tabHtml}</div>`;
    chat.syncForm(root, currentTab === 'chat' ? ws : null, detail.chatMessages || []);
    if (currentTab === 'monitoring') {
      bindMonitoringPanel(panel, { slug: ws.slug, api, showToast, onRefresh: () => workStore.loadDetail(ws.slug, { force: true }) });
    }
    const body = panel.querySelector('[data-chat]');
    if (body) body.scrollTop = follow ? body.scrollHeight : scrollTop;

    const closeMore = () => root.querySelector('.inspector-more-menu')?.removeAttribute('open');
    root.querySelectorAll('[data-insp-tab]').forEach((b) => b.addEventListener('click', () => { currentTab = b.dataset.inspTab; render(); }));
    root.querySelectorAll('[data-act-filter]').forEach((b) => b.addEventListener('click', () => { activityFilter = b.dataset.actFilter; render(); }));
    const bannerActions = vm.banner && vm.banner.mode !== 'wait' ? vm.banner.actions : [];
    root.querySelectorAll('[data-diag-idx]').forEach((b) => b.addEventListener('click', () => {
      void runDiagnosisAction(ws, bannerActions[Number(b.dataset.diagIdx)], detail);
    }));
    root.querySelectorAll('[data-plat-select]').forEach((b) => b.addEventListener('click', () => {
      workStore.setSelectedPlatform(b.dataset.platSelect || null);
    }));
    const activePlatItem = vm.platforms.find((p) => p.platform === workStore.getSelectedPlatform()) || null;
    root.querySelectorAll('[data-plat-act]').forEach((b) => b.addEventListener('click', () => {
      void runPlatformAction(ws, activePlatItem?.actions?.[Number(b.dataset.platAct)], detail);
    }));
    root.querySelector('[data-insp-refresh]')?.addEventListener('click', () => {
      if (slug) void workStore.loadDetail(slug, { force: true });
    });
    root.querySelector('[data-insp-trigger]')?.addEventListener('click', () => { if (!vm.isRunning) onTrigger?.(ws); });
    root.querySelector('[data-insp-main-chat]')?.addEventListener('click', () => { closeMore(); openWorkInChat?.(ws); });
    root.querySelector('[data-insp-edit]')?.addEventListener('click', () => { closeMore(); onEdit?.(ws); });
    root.querySelector('[data-insp-pause]')?.addEventListener('click', () => { closeMore(); onTogglePause?.(ws); });
    root.querySelector('[data-insp-archive]')?.addEventListener('click', () => { closeMore(); onToggleArchive?.(ws); });
    root.querySelector('[data-model-scope]')?.addEventListener('click', closeMore);
    root.querySelectorAll('[data-jump-trace]').forEach(b=>b.addEventListener('click',()=>openTask?.(b.dataset.jumpTrace,b)));
    root.querySelectorAll('[data-expand-trace]').forEach(b=>b.addEventListener('click',()=>openTask?.(b.dataset.expandTrace,b)));
    root.querySelectorAll('[data-insp-art]').forEach((b) => b.addEventListener('click', async () => {
      const rel = b.dataset.inspArt;
      const name = b.dataset.inspName || rel;
      if (b.dataset.inspKind === 'image') return openPreview(name, `/api/artifacts?path=${encodeURIComponent(rel)}&raw=1`, 'image');
      if (b.dataset.inspKind === 'video') return openPreview(name, `/api/artifacts?path=${encodeURIComponent(rel)}&raw=1`, 'video');
      const d = await api(`/api/artifacts?path=${encodeURIComponent(rel)}`);
      if (b.hasAttribute('data-insp-chat')) return openPreview('完整回复', workChatText(d.content), 'markdown');
      openPreview(name, d.content, rel.endsWith('.md') ? 'markdown' : 'text');
    }));
    root.querySelectorAll('[data-insp-skill]').forEach((b) => b.addEventListener('click', async () => {
      const { skill } = await api(`/api/skills?id=${encodeURIComponent(b.dataset.inspSkill)}`);
      openPreview(`SOP 技能：${skill.name}`, skill.content, 'markdown');
    }));
  };

  workStore.subscribe(({ reason, slug }) => {
    const selectedSlug = workStore.getSelectedSlug();
    const slugChanged = selectedSlug !== lastSlug;
    if (slugChanged) {
      lastSlug = selectedSlug;
      activityFilter = 'all';
      if (!selectedSlug) return renderEmpty();
      if (workStore.getDetail(selectedSlug)) return render();
      chat.syncForm(root, null);
      panel.innerHTML = '<div class="inspector-empty" role="status">正在加载目标…</div>';
      return;
    }
    if (!selectedSlug) return;
    if (reason === 'platform' || reason === 'selection') {
      if (!workStore.getSelectedPlatform() && activityFilter === 'selected_platform') activityFilter = 'all';
      if (workStore.getDetail(selectedSlug)) render();
      return;
    }
    if (reason === 'detail' && slug === selectedSlug) return render();
    if (reason === 'refresh' && workStore.getDetail(selectedSlug)) return render();
    if (reason === 'activity' && slug === selectedSlug && currentTab === 'activity' && workStore.getDetail(selectedSlug)) return render();
  });

  renderEmpty();

  return {
    setTab(tab) { if (tab) currentTab = tab; },
    getSelectedSlug: () => workStore.getSelectedSlug(),
    getSelectedPlatform: () => workStore.getSelectedPlatform(),
    async select(slug, tab = null, platform = null) {
      if (tab) currentTab = tab;
      else if (platform) currentTab = 'activity';
      await workStore.selectDesk(slug, { platform });
    },
    clear: () => workStore.clearSelection(),
    onActivityEvent: (ev) => workStore.applyLiveActivity(ev),
    refreshIfSelected: (slug) => workStore.refreshDetailIfSelected(slug),
  };
}

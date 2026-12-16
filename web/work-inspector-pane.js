import { modelExecutionLabel } from './model-execution.js';
import { createWorkChat, renderWorkMessage, workChatText } from './work-chat.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { classifyWorkerMood } from './office-desk-scene.js';
import { bindMonitoringPanel, renderMonitoringPanel } from './work-monitoring-panel.js';

const RUN_STATUS_LABELS = {
  queued: '排队中', running: '工位执行中', waiting_approval: '等待确认',
  needs_human_check: '需人工确认', done: '已完成', failed: '执行失败', cancelled: '已取消',
};
const MOOD_META = {
  working: { label: '干活中', cls: 'badge-mood-working' },
  attention: { label: '待确认', cls: 'badge-mood-attention' },
  slacking: { label: '摸鱼中', cls: 'badge-mood-slacking' },
  sick: { label: '生病了', cls: 'badge-mood-sick' },
};
const PLAT_STATUS_LABELS = { ok: '正常', running: '进行中', warn: '待核实', error: '异常', idle: '待命' };
const cleanText = (s) => String(s || '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim();
function matchesPlatformActivity(a, platform) {
  const target = String(platform || '').trim().toLowerCase();
  if (!target) return false;
  if (a.platform && a.platform.toLowerCase() === target) return true;
  const sum = String(a.summary || '').toLowerCase();
  return sum.includes(`【${target}】`) || sum.includes(target);
}
const KIND_ICON = { monitor: '👀', trigger: '⚡', tool: '🔧', task_status: '📌', receipt: '📬', chat: '💬', recovery: '🩹' };

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(Date.parse(iso));
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function formatTraceStep(ev) {
  const at = ev.at ? `<span class="field-hint">${escapeHtml(fmtTime(ev.at))}</span>` : '';
  const row = (tag, body, cls = '') =>
    `<div class="trace-step-row ${cls}"><span class="trace-step-tag">${tag}</span><div class="trace-step-body">${body}</div>${at}</div>`;

  if (ev.step === 'tool') return row('🔧 工具', `<strong>${escapeHtml(String(ev.title || 'tool'))}</strong> <span class="badge-pill">${escapeHtml(String(ev.status || ''))}</span>`);
  if (ev.step === 'thought') return row('💭 思考', escapeHtml(String(ev.detail || '')));
  if (ev.step === 'effort') return row('⚙ 档位', `${escapeHtml(String(ev.tier || ''))}${ev.model ? ` · ${escapeHtml(String(ev.model))}` : ''}${ev.reason ? ` (${escapeHtml(String(ev.reason))})` : ''}`);
  if (ev.step === 'model') return row('🧠 模型', `${escapeHtml(String(ev.engine || ''))}${ev.model ? ` · ${escapeHtml(String(ev.model))}` : ''}`);
  if (ev.step === 'platform') {
    const cls = ev.status === 'failed' || ev.status === 'blocked' ? 'trace-step-err' : '';
    return row('🌐 平台', `<strong>${escapeHtml(String(ev.platform || ''))}</strong> <span class="badge-pill">${escapeHtml(PLAT_STATUS_LABELS[ev.status] || String(ev.status || ''))}</span> ${escapeHtml(String(ev.detail || ''))}`, cls);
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
  root, api, showToast, openPreview, openWorkInChat,
  onTrigger, onEdit, onEditWake, onClearWait, onTogglePause, onToggleArchive,
  onOpenLogin, onOpenLiveBrowser, onOpenApprovals,
}) {
  let currentSlug = null;
  let currentTab = 'activity';
  let activityFilter = 'all';
  let selectedPlatform = null;
  let latestDetail = null;
  const traceCache = new Map();
  let loadVersion = 0;
  const panel = document.createElement('div');
  panel.className = 'inspector-content';
  root.replaceChildren(panel);
  const chat = createWorkChat({
    api, showToast, render: () => { if (currentTab === 'chat' && latestDetail) render(); },
    refresh: (slug) => slug === currentSlug && load(slug),
  });

  const renderEmpty = () => {
    chat.syncForm(root, null);
    panel.innerHTML = '<div class="inspector-empty"><strong>👈 选中左侧任意打工人</strong><p class="muted small">右侧会展示故障修复引导、多平台状态、异常自愈日志与专属聊天。</p></div>';
  };

  const renderDiagnosis = (ws) => {
    const d = ws.diagnosis;
    if (d) {
      const plats = d.platforms?.length
        ? `<div class="diag-plat-tags">${d.platforms.map((p) => `<span class="badge-pill badge-warn">${escapeHtml(p)}</span>`).join('')}</div>` : '';
      const rec = d.recoverySummary ? `<span class="diag-recovery-tag">${escapeHtml(d.recoverySummary)}</span>` : '';
      const btns = (d.actions || []).map((a, idx) =>
        `<button type="button" class="btn btn-sm ${a.primary ? 'btn-primary' : ''}" data-diag-idx="${idx}">${escapeHtml(a.label)}</button>`
      ).join('');
      return `
        <section class="work-diag-card diag-${escapeHtml(d.severity)}" aria-label="故障诊断与修复引导">
          <div class="diag-head">
            <div class="diag-title-group">
              <strong>${d.severity === 'error' ? '🩺 故障诊断' : '⚠ 需要注意'}：${escapeHtml(d.title)}</strong>
              ${rec}
            </div>
            ${plats}
          </div>
          <p class="diag-cause">${escapeHtml(d.cause)}</p>
          <p class="diag-guide">处理指引：${escapeHtml(d.guide)}</p>
          ${btns ? `<div class="row-actions diag-actions">${btns}</div>` : ''}
        </section>`;
    }
    return ws.waitReason
      ? `<div class="work-wait-banner inspector-banner"><strong>当前状态 (${escapeHtml(ws.waitFor || ws.phase)})：</strong><span>${escapeHtml(ws.waitReason)}</span></div>` : '';
  };

  const renderPlatforms = (ws, activityList = []) => {
    const health = ws.platformHealth || [];
    if (!health.length) return '';
    const activeItem = health.find((p) => p.platform === selectedPlatform) || null;
    const chips = health.map((p) => `
      <button type="button" class="platform-chip plat-${escapeHtml(p.status)}" data-plat-select="${escapeHtml(p.platform)}" aria-pressed="${selectedPlatform === p.platform}" title="${escapeHtml(p.detail || PLAT_STATUS_LABELS[p.status] || p.status)}">
        <span class="plat-dot"></span>
        <span>${escapeHtml(p.platform)}</span>
        <span class="plat-state-text">${escapeHtml(PLAT_STATUS_LABELS[p.status] || p.status)}</span>
      </button>`).join('');
    const matched = activeItem
      ? activityList.filter((a) => matchesPlatformActivity(a, activeItem.platform)).slice(0, 3)
      : [];
    const recentHtml = activeItem
      ? matched.length
        ? `<div class="platform-detail-events">${matched.map((a) => `<div class="platform-detail-ev"><span>${escapeHtml(cleanText(a.summary))}</span><span class="field-hint">${escapeHtml(fmtTime(a.at))}</span></div>`).join('')}</div>`
        : '<div class="field-hint">暂无该平台近期步骤记录</div>'
      : '';
    const isLoginWait = activeItem && (ws.waitFor || '').toLowerCase() === `login:${activeItem.platform.toLowerCase()}`;
    const actionBtns = activeItem ? (
      activeItem.uncertainActionId
        ? `<button type="button" class="btn btn-sm btn-primary" data-plat-reconcile="${escapeHtml(activeItem.platform)}" data-action-id="${escapeHtml(activeItem.uncertainActionId)}">核验未决台账</button>
           <button type="button" class="btn btn-sm" data-plat-login="${escapeHtml(activeItem.platform)}">查看登录态</button>`
        : isLoginWait
          ? `<button type="button" class="btn btn-sm btn-primary" data-plat-login="${escapeHtml(activeItem.platform)}">去登录 ${escapeHtml(activeItem.platform)}</button>
             <button type="button" class="btn btn-sm" data-plat-diagnose="${escapeHtml(activeItem.platform)}">排查 ${escapeHtml(activeItem.platform)}</button>`
          : `<button type="button" class="btn btn-sm" data-plat-diagnose="${escapeHtml(activeItem.platform)}">排查 ${escapeHtml(activeItem.platform)}</button>
             <button type="button" class="btn btn-sm" data-plat-login="${escapeHtml(activeItem.platform)}">查看登录态</button>`
    ) : '';
    const detailHtml = activeItem ? `
      <div class="platform-detail-box">
        <div class="platform-detail-main">
          <strong>${escapeHtml(activeItem.platform)} · ${escapeHtml(PLAT_STATUS_LABELS[activeItem.status] || activeItem.status)}</strong>
          <span>${escapeHtml(activeItem.detail || '暂无详细说明')}${activeItem.uncertainActionId ? ` · 未决台账 ${escapeHtml(activeItem.uncertainActionId)}` : ''}</span>
          ${activeItem.updatedAt ? `<span class="field-hint">${escapeHtml(fmtTime(activeItem.updatedAt))}</span>` : ''}
          ${recentHtml}
        </div>
        <div class="row-actions">
          ${actionBtns}
          ${activeItem.taskId ? `<button type="button" class="btn btn-sm" data-jump-trace="${escapeHtml(activeItem.taskId)}">查看相关步骤</button>` : ''}
        </div>
      </div>` : '';
    return `<div class="platform-health-wrap"><div class="platform-health-bar">${chips}</div>${detailHtml}</div>`;
  };

  const renderActivity = (detail) => {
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
            <span class="activity-summary">${a.platform ? `<span class="badge-pill">${escapeHtml(a.platform)}</span> ` : ''}${escapeHtml(cleanText(a.summary))}</span>
            <span class="field-hint">${escapeHtml(fmtTime(a.at))}</span>
          </div>
          ${a.detail ? `<div class="field-hint">${escapeHtml(a.detail)}</div>` : ''}
          ${a.taskId ? `<div class="row-actions"><button type="button" class="btn btn-sm" data-jump-trace="${escapeHtml(a.taskId)}">查看执行步骤</button></div>` : ''}
        </div>
      </div>`).join('');
    return `${mon}${filterBar}<div class="activity-timeline">${items}</div>`;
  };

  const renderChat = (detail) => {
    const msgs = detail.chatMessages || [];
    const summaryHtml = detail.scopeSummary
      ? `<details class="work-details"><summary>较早对话压缩摘要 (${escapeHtml(fmtTime(detail.scopeSummaryUpdatedAt))})</summary><div class="work-details-body"><pre class="trace-raw">${escapeHtml(detail.scopeSummary)}</pre></div></details>` : '';
    const pending = chat.pendingHtml(currentSlug, msgs);
    if (!msgs.length && !pending) {
      return `${summaryHtml}<p class="muted small">这个打工人还没和你在工位单独聊过。直接在下方发一句消息，以后都会存在这里。</p>`;
    }
    return `${summaryHtml}<div class="drawer-chat-list">${msgs.map((m) => renderWorkMessage(m, fmtTime(m.createdAt))).join('')}${pending}</div>`;
  };

  const renderRuns = (detail) => {
    const runs = detail.workstream?.recentRuns || [];
    if (!runs.length) return '<p class="muted small">该打工人暂未触发过后台任务。</p>';
    return `<div class="stack-list">${runs.map((r) => {
      const trace = traceCache.get(r.id);
      const badgeCls = r.status === 'done' ? 'badge-ok' : (r.status === 'failed' || r.status === 'waiting_approval' || r.status === 'needs_human_check' ? 'badge-warn' : '');
      const traceHtml = trace
        ? `<div class="trace-step-list">${trace.checkpoint ? `<div class="field-hint">当前检查点: ${escapeHtml(trace.checkpoint.detail || trace.checkpoint.stage || '')}</div>` : ''}${trace.traceEvents.length ? trace.traceEvents.map(formatTraceStep).join('') : '<p class="muted small">暂无更细工具步骤记录。</p>'}</div>` : '';
      return `
        <div class="card work-run-detail-card">
          <div class="work-run-row">
            <div class="work-run-main">
              <div class="work-run-head"><strong>${escapeHtml(r.title)}</strong><span class="badge-pill ${badgeCls}">${RUN_STATUS_LABELS[r.status] || r.status}</span></div>
              ${modelExecutionLabel(r)}
              ${r.receipt?.summary ? `<div class="muted small">${escapeHtml(r.receipt.summary)}</div>` : ''}
              <span class="field-hint">${escapeHtml(r.id)} · ${escapeHtml(fmtTime(r.updatedAt))}</span>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-sm" data-expand-trace="${escapeHtml(r.id)}">${trace ? '收起步骤' : '展开执行步骤'}</button>
              ${r.receipt?.artifactPath ? `<button type="button" class="btn btn-sm" data-insp-art="${escapeHtml(r.receipt.artifactPath)}">查看结果</button>` : ''}
            </div>
          </div>
          ${traceHtml}
        </div>`;
    }).join('')}</div>`;
  };

  const renderPlan = (detail) => {
    const ws = detail.workstream;
    const skills = ws.skills?.length ? `<div class="work-artifacts">${ws.skills.map((s) => `<button type="button" class="artifact-chip" data-insp-skill="${escapeHtml(s.id)}">SOP: ${escapeHtml(s.name)}</button>`).join('')}</div>` : '';
    const arts = ws.artifacts?.length ? `<div class="work-artifacts">${ws.artifacts.map((a) => `<button type="button" class="artifact-chip" data-insp-art="${escapeHtml(a.relPath)}" data-insp-kind="${escapeHtml(a.kind)}" data-insp-name="${escapeHtml(a.name)}">${a.kind === 'image' ? '🖼' : a.kind === 'video' ? '🎬' : '📄'} ${escapeHtml(a.name)}</button>`).join('')}</div>` : '';
    return `${skills}${arts}<div class="work-plan-md md-body">${renderMarkdown(ws.rawContent || '')}</div>`;
  };

  const runDiagnosisAction = async (ws, action) => {
    if (!action) return;
    if (action.kind === 'set_wakeup') return onEditWake?.(ws);
    if (action.kind === 'clear_wait') return onClearWait?.(ws);
    if (action.kind === 'open_login') return onOpenLogin?.(ws, action.platform);
    if (action.kind === 'open_live_browser') return onOpenLiveBrowser?.(ws);
    if (action.kind === 'retry_now') return onTrigger?.(ws);
    if (action.kind === 'open_approvals') return onOpenApprovals?.();
    if (action.kind === 'open_trace') {
      currentTab = 'runs';
      const id = action.taskId || ws.recentRuns?.[0]?.id;
      if (id) return toggleTrace(id, true);
      return render();
    }
    if (action.kind === 'ask_fix') {
      currentTab = 'chat';
      render();
      if (action.prompt) return chat.sendQuick(ws.slug, action.prompt, latestDetail?.chatMessages || []);
      return chat.focusInput(root);
    }
  };

  const render = () => {
    if (!latestDetail) return renderEmpty();
    const ws = latestDetail.workstream;
    const moodMeta = MOOD_META[classifyWorkerMood(ws)];
    const isRunning = ws.phase === 'running';
    const tabHtml = currentTab === 'activity' ? renderActivity(latestDetail)
      : currentTab === 'chat' ? renderChat(latestDetail)
      : currentTab === 'monitoring' ? renderMonitoringPanel(latestDetail)
      : currentTab === 'runs' ? renderRuns(latestDetail) : renderPlan(latestDetail);

    const prev = panel.querySelector('.inspector-body[data-chat]');
    const scrollTop = prev?.scrollTop ?? 0;
    const follow = !prev || prev.scrollHeight - prev.clientHeight - scrollTop < 32;
    panel.innerHTML = `
      <div class="inspector-head">
        <div class="inspector-title-wrap">
          <div class="work-title-row"><h3>${escapeHtml(ws.title)}</h3><span class="badge-pill ${moodMeta.cls}">${moodMeta.label}</span></div>
          <div class="muted small">工位 ${escapeHtml(ws.slug)} · 聊天 ${(latestDetail.chatMessages || []).length} 条 · 动态 ${(latestDetail.activity || []).length} 条</div>
        </div>
        <div class="row-actions inspector-actions">
          <button type="button" class="btn btn-sm btn-primary" data-insp-trigger ${isRunning ? 'disabled' : ''}>${isRunning ? '赶工中...' : '立即跑一轮'}</button>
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
      ${renderDiagnosis(ws)}
      ${ws.nextWakeup ? `<div class="work-wait-banner inspector-banner"><strong>下次唤醒</strong><time>${escapeHtml(new Date(ws.nextWakeup.wakeAtIso).toLocaleString())}</time></div>` : ''}
      ${renderPlatforms(ws, latestDetail.activity || [])}
      <div class="work-tablist drawer-tablist" role="tablist" aria-label="选中打工人详情标签">
        <button type="button" role="tab" class="work-tab" data-insp-tab="activity" aria-selected="${currentTab === 'activity'}">实时动态</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="monitoring" aria-selected="${currentTab === 'monitoring'}">监控与事件 (${(latestDetail.monitorPlans || []).length})</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="chat" aria-selected="${currentTab === 'chat'}">作业聊天 (${(latestDetail.chatMessages || []).length})</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="runs" aria-selected="${currentTab === 'runs'}">执行步骤 (${(ws.recentRuns || []).length})</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="plan" aria-selected="${currentTab === 'plan'}">计划与产出</button>
      </div>
      <div class="inspector-body" ${currentTab === 'chat' ? 'data-chat' : ''}>${tabHtml}</div>`;
    chat.syncForm(root, currentTab === 'chat' ? ws : null, latestDetail.chatMessages || []);
    if (currentTab === 'monitoring') {
      bindMonitoringPanel(panel, { slug: ws.slug, api, showToast, onRefresh: () => load(ws.slug, false) });
    }
    const body = panel.querySelector('[data-chat]');
    if (body) body.scrollTop = follow ? body.scrollHeight : scrollTop;

    const closeMore = () => root.querySelector('.inspector-more-menu')?.removeAttribute('open');
    root.querySelectorAll('[data-insp-tab]').forEach((b) => b.addEventListener('click', () => { currentTab = b.dataset.inspTab; render(); }));
    root.querySelectorAll('[data-act-filter]').forEach((b) => b.addEventListener('click', () => { activityFilter = b.dataset.actFilter; render(); }));
    root.querySelectorAll('[data-diag-idx]').forEach((b) => b.addEventListener('click', () => {
      void runDiagnosisAction(ws, ws.diagnosis?.actions?.[Number(b.dataset.diagIdx)]);
    }));
    root.querySelectorAll('[data-plat-select]').forEach((b) => b.addEventListener('click', () => {
      const p = b.dataset.platSelect;
      selectedPlatform = selectedPlatform === p ? null : p;
      if (!selectedPlatform && activityFilter === 'selected_platform') activityFilter = 'all';
      render();
    }));
    root.querySelector('[data-plat-reconcile]')?.addEventListener('click', (e) => {
      const p = e.currentTarget.dataset.platReconcile;
      const aid = e.currentTarget.dataset.actionId;
      currentTab = 'chat';
      render();
      void chat.sendQuick(ws.slug, `请只读检查未决外发记录（${p}:${aid}）对应的平台线上页面，核实后调用 kith_action_reconcile 完成收口。`, latestDetail?.chatMessages || []);
    });
    root.querySelector('[data-plat-diagnose]')?.addEventListener('click', (e) => {
      const p = e.currentTarget.dataset.platDiagnose;
      currentTab = 'chat';
      render();
      void chat.sendQuick(ws.slug, `请只读排查平台「${p}」的当前阻塞或失败原因，不要影响已完成的平台，检查后给出或执行修复方案。`, latestDetail?.chatMessages || []);
    });
    root.querySelector('[data-plat-login]')?.addEventListener('click', (e) => onOpenLogin?.(ws, e.currentTarget.dataset.platLogin));
    root.querySelector('[data-insp-refresh]')?.addEventListener('click', () => { if (currentSlug) void load(currentSlug); });
    root.querySelector('[data-insp-trigger]')?.addEventListener('click', () => onTrigger?.(ws));
    root.querySelector('[data-insp-main-chat]')?.addEventListener('click', () => { closeMore(); openWorkInChat?.(ws); });
    root.querySelector('[data-insp-edit]')?.addEventListener('click', () => { closeMore(); onEdit?.(ws); });
    root.querySelector('[data-insp-pause]')?.addEventListener('click', () => { closeMore(); onTogglePause?.(ws); });
    root.querySelector('[data-insp-archive]')?.addEventListener('click', () => { closeMore(); onToggleArchive?.(ws); });
    root.querySelector('[data-model-scope]')?.addEventListener('click', closeMore);
    root.querySelectorAll('[data-jump-trace]').forEach((b) => b.addEventListener('click', async () => { currentTab = 'runs'; await toggleTrace(b.dataset.jumpTrace, true); }));
    root.querySelectorAll('[data-expand-trace]').forEach((b) => b.addEventListener('click', () => toggleTrace(b.dataset.expandTrace)));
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

  async function toggleTrace(taskId, forceOpen = false) {
    if (traceCache.has(taskId) && !forceOpen) { traceCache.delete(taskId); return render(); }
    const { trace } = await api(`/api/tasks/${encodeURIComponent(taskId)}/trace`);
    traceCache.set(taskId, trace);
    render();
  }

  async function load(slug, isSlugSwitch = false, forcedPlatform = null) {
    const version = ++loadVersion;
    const { detail } = await api(`/api/workstreams/${encodeURIComponent(slug)}/detail`);
    if (currentSlug !== slug || loadVersion !== version) return;
    latestDetail = detail;
    if (forcedPlatform) {
      selectedPlatform = forcedPlatform;
    } else if (isSlugSwitch || !selectedPlatform) {
      const bad = (detail.workstream?.platformHealth || []).find((p) => p.status === 'error' || p.status === 'warn');
      selectedPlatform = bad ? bad.platform : null;
    }
    render();
  }

  renderEmpty();

  return {
    getSelectedSlug: () => currentSlug,
    getSelectedPlatform: () => selectedPlatform,
    async select(slug, tab = null, platform = null) {
      const changed = currentSlug !== slug;
      currentSlug = slug;
      if (tab) currentTab = tab;
      if (platform) {
        selectedPlatform = platform;
        if (!tab) currentTab = 'activity';
      }
      if (!changed && latestDetail) {
        render();
        if (!slug) return;
        return load(slug, false, platform);
      }
      if (changed) {
        traceCache.clear();
        selectedPlatform = platform || null;
        activityFilter = 'all';
        latestDetail = null;
        chat.syncForm(root, null);
        panel.innerHTML = '<div class="inspector-empty" role="status">正在加载工位…</div>';
      }
      if (!slug) { latestDetail = null; return renderEmpty(); }
      await load(slug, changed, platform);
    },
    clear() { currentSlug = null; selectedPlatform = null; latestDetail = null; renderEmpty(); },
    onActivityEvent(ev) {
      if (!latestDetail || ev.slug !== currentSlug) return;
      latestDetail.activity = [ev.item, ...(latestDetail.activity || [])].slice(0, 60);
      if (ev.item.kind === 'monitor') latestDetail.lastMonitor = ev.item;
      if (currentTab === 'activity') render();
    },
    refreshIfSelected(slug) { if (currentSlug && (!slug || slug === currentSlug)) void load(currentSlug, false); },
  };
}

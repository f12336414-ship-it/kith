import { ICONS } from './icons.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { renderEmptyDeskSvg, renderHumanDeskScene } from './office-desk-scene.js';

const WORK_STATUS_LABELS = { active: '在办', paused: '已暂停', done: '已完成', archived: '已归档' };
const WORK_STATUS_CLS = { active: 'badge-ok', paused: 'badge-warn', done: 'badge-ok', archived: '' };
const AUTONOMY_LABELS = { full: '全自主', draft: '仅存草稿', manual: '手动' };
const PHASE_LABELS = { ready: '工位待命中', running: '工位赶工中', waiting_event: '工位盯哨中', waiting_user: '举手等你拍板', circuit_open: '连干多轮歇口气', done: '已交差' };
const PHASE_CLS = { running: 'badge-ok work-phase-running', waiting_event: '', waiting_user: 'badge-warn', circuit_open: 'badge-warn', ready: '', done: '' };
const RUN_STATUS_LABELS = { queued: '排队中', running: '执行中', waiting_approval: '等待确认', needs_human_check: '需人工确认', done: '已完成', failed: '执行失败', cancelled: '已取消' };
const ACTIVE_RUN_SET = new Set(['queued', 'running', 'waiting_approval', 'needs_human_check']);
const KIND_ICON = { monitor: '👀', trigger: '⚡', tool: '🔧', task_status: '📌', receipt: '📬', chat: '💬' };

const $ = (id) => document.getElementById(id);

function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffMin = Math.round((Date.now() - ts) / 60000);
  if (Math.abs(diffMin) < 1) return '刚刚';
  if (diffMin > 0 && diffMin < 60) return `${diffMin} 分钟前`;
  if (diffMin >= 60 && diffMin < 1440) return `${Math.floor(diffMin / 60)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderWorkerDeskSvg(mood) {
  const visorColor = mood === 'running' ? '#22c55e' : mood === 'waiting_user' ? '#f59e0b' : '#6366f1';
  const mouthPath = mood === 'running' ? 'M19 23h10' : mood === 'waiting_user' ? 'M21 24q3-3 6 0' : 'M20 23q4 3 8 0';
  const prop = mood === 'running'
    ? '<rect x="11" y="29" width="26" height="9" rx="2" fill="var(--bg-surface)" stroke="var(--accent)" stroke-width="1.5"/><circle cx="24" cy="33.5" r="1.5" fill="var(--accent)"/>'
    : mood === 'waiting_user'
      ? '<circle cx="38" cy="11" r="4" fill="#f59e0b"/><path d="M38 15v8" stroke="#f59e0b" stroke-width="2" stroke-linecap="round"/>'
      : '<rect x="12" y="30" width="24" height="7" rx="2" fill="var(--bg-surface)" stroke="var(--border)" stroke-width="1.5"/><circle cx="39" cy="33" r="3" fill="none" stroke="var(--text-muted)" stroke-width="1.4"/>';
  return `<svg viewBox="0 0 48 48" width="38" height="38" aria-hidden="true"><rect x="13" y="10" width="22" height="17" rx="6" fill="var(--bg-surface)" stroke="${visorColor}" stroke-width="1.8"/><circle cx="20" cy="18" r="1.8" fill="${visorColor}"/><circle cx="28" cy="18" r="1.8" fill="${visorColor}"/><path d="${mouthPath}" fill="none" stroke="var(--text-main)" stroke-width="1.7" stroke-linecap="round"/>${prop}</svg>`;
}

export function initWorkView({ api, showToast, openPreview, openWorkInChat, openPlanPromptInChat, onAfterMemoryChange, detailDrawer }) {
  let latestWorkstreams = [];
  let latestTasks = [];
  let activeTab = 'streams';
  let layoutMode = 'office';
  let showArchived = false;
  let runFilter = 'all';
  let showSandbox = false;
  let editingSlug = null;

  const tabs = [$('work-tab-streams'), $('work-tab-runs')];
  const panels = { streams: $('work-panel-streams'), runs: $('work-panel-runs') };

  const selectTab = (name, focusTab = false) => {
    activeTab = name === 'runs' ? 'runs' : 'streams';
    for (const [key, panel] of Object.entries(panels)) {
      const tab = tabs[key === 'streams' ? 0 : 1];
      const selected = key === activeTab;
      tab.ariaSelected = String(selected);
      tab.toggleAttribute('focusgroupstart', selected);
      if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) tab.tabIndex = selected ? 0 : -1;
      if (selected) {
        panel.hidden = false;
        panel.tabIndex = 0;
        tab.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
        if (focusTab) tab.focus();
      } else {
        panel.hidden = 'until-found';
        panel.removeAttribute('tabindex');
      }
    }
  };

  for (const [idx, tab] of tabs.entries()) {
    const key = idx === 0 ? 'streams' : 'runs';
    tab.addEventListener('click', () => selectTab(key));
    tab.addEventListener('focus', () => selectTab(key));
  }
  for (const [key, panel] of Object.entries(panels)) {
    panel.addEventListener('beforematch', () => selectTab(key));
  }
  if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
    tabs.forEach((tab, idx) => {
      tab.tabIndex = idx === 0 ? 0 : -1;
      tab.addEventListener('keydown', (e) => {
        const nextIdx = e.key === 'ArrowRight' ? (idx + 1) % 2 : e.key === 'ArrowLeft' ? (idx + 1) % 2 : e.key === 'Home' ? 0 : e.key === 'End' ? 1 : -1;
        if (nextIdx >= 0) { e.preventDefault(); selectTab(nextIdx === 0 ? 'streams' : 'runs', true); }
      });
    });
  }

  const openWorkDialog = (ws = null) => {
    editingSlug = ws ? ws.slug : null;
    $('work-dialog-title').textContent = ws ? `编辑工作：${ws.title}` : '新建长期工作';
    $('wf-title').value = ws ? ws.title : '';
    $('wf-platforms').value = ws ? (ws.platforms || []).join(', ') : '';
    $('wf-cadence').value = ws ? (ws.cadence || '') : '';
    $('wf-autonomy').value = ws ? (ws.autonomy || 'full') : 'full';
    $('wf-monitor').value = ws ? (ws.monitor || '') : '';
    $('wf-artifact-dir').value = ws ? (ws.artifactDir || '') : '';
    $('wf-status').value = ws ? ws.status : 'active';
    $('wf-status-wrap').classList.toggle('hidden', !ws);
    $('wf-goal-wrap').classList.toggle('hidden', Boolean(ws));
    $('wf-next-wrap').classList.toggle('hidden', Boolean(ws));
    $('wf-content-wrap').classList.toggle('hidden', !ws);
    if (ws) $('wf-content').value = ws.rawContent || '';
    else { $('wf-goal').value = ''; $('wf-next').value = ''; }
    $('work-dialog').showModal();
  };

  const renderArtifactChips = (artifacts) => {
    if (!artifacts.length) return '';
    return `<div class="work-artifacts">${artifacts.slice(0, 6).map((a) =>
      `<button type="button" class="artifact-chip" data-ws-art="${escapeHtml(a.relPath)}" data-ws-art-kind="${escapeHtml(a.kind)}" data-ws-art-name="${escapeHtml(a.name)}">${a.kind === 'image' ? '🖼' : '📄'} ${escapeHtml(a.name)}</button>`
    ).join('')}${artifacts.length > 6 ? `<span class="field-hint">+${artifacts.length - 6} 个产出</span>` : ''}</div>`;
  };

  const renderRunRow = (r) => {
    const canCancel = ACTIVE_RUN_SET.has(r.status);
    const badgeCls = r.status === 'done' ? 'badge-ok' : (r.status === 'waiting_approval' || r.status === 'needs_human_check' || r.status === 'failed' ? 'badge-warn' : '');
    const summaryText = r.receipt?.summary ? `<div class="muted small">${escapeHtml(r.receipt.summary)}</div>` : '';
    return `
      <div class="work-run-row">
        <div class="work-run-main">
          <div class="work-run-head">
            <strong>${escapeHtml(r.title)}</strong>
            <span class="badge-pill ${badgeCls}">${RUN_STATUS_LABELS[r.status] || r.status}</span>
          </div>
          ${summaryText}
          <span class="field-hint">${escapeHtml(r.id)} · ${escapeHtml(r.kind)} · ${escapeHtml(formatRelativeTime(r.updatedAt))}</span>
        </div>
        <div class="row-actions">
          <button type="button" class="btn btn-sm" data-trace="${escapeHtml(r.id)}">执行步骤</button>
          ${r.receipt?.artifactPath ? `<button type="button" class="btn btn-sm" data-art="${escapeHtml(r.receipt.artifactPath)}">查看结果</button>` : ''}
          ${canCancel ? `<button type="button" class="btn btn-sm btn-danger" data-cancel="${escapeHtml(r.id)}">取消</button>` : ''}
        </div>
      </div>`;
  };

  const renderDeskBanner = () => {
    const el = $('work-desk-banner');
    if (!el) return;
    const activeStreams = latestWorkstreams.filter((w) => w.status === 'active');
    const running = activeStreams.filter((w) => w.phase === 'running');
    const waitingUser = activeStreams.filter((w) => w.phase === 'waiting_user');
    const watching = activeStreams.filter((w) => w.phase === 'waiting_event');
    const mood = running.length ? 'running' : waitingUser.length ? 'waiting_user' : 'idle';
    const headline = running.length
      ? `工位赶工中：正在推进「${running[0].title}」`
      : waitingUser.length
        ? `举手等你拍板：「${waitingUser[0].title}」等你确认`
        : watching.length
          ? `盯哨值班中：${watching.length} 个工位正在 0-Token 监听新动态`
          : activeStreams.length
            ? `工位在线待命：已接管 ${activeStreams.length} 项长期作业`
            : '打工人刚到工位，等你分配第一份长期作业';
    const latestOne = activeStreams.map((w) => w.latestActivity).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at))[0];
    const sub = latestOne ? `最近动作 (${formatRelativeTime(latestOne.at)})：${latestOne.summary}` : '随时点下方「查看工位详情」看每份作业的聊天记录、巡检心跳和工具步骤。';
    el.innerHTML = `
      <div class="work-desk-who">
        <div class="worker-avatar">${renderWorkerDeskSvg(mood)}</div>
        <div class="work-desk-copy">
          <strong>${escapeHtml(headline)}</strong>
          <span class="muted small">${escapeHtml(sub)}</span>
        </div>
      </div>
      <div class="work-desk-stats">
        <span class="desk-stat-chip">在办<strong>${activeStreams.length}</strong></span>
        <span class="desk-stat-chip">赶工<strong>${running.length}</strong></span>
        <span class="desk-stat-chip">盯哨<strong>${watching.length}</strong></span>
        <span class="desk-stat-chip">待拍板<strong>${waitingUser.length}</strong></span>
      </div>`;
  };

  const renderOfficeDeskCard = (ws, idx) => {
    const phase = ws.status === 'paused' ? 'paused' : (ws.phase || 'ready');
    const phaseLabel = ws.status === 'paused' ? '暂离暂停' : (PHASE_LABELS[ws.phase] || ws.phase || '工位待命中');
    const phaseCls = PHASE_CLS[ws.phase] || '';
    const live = ws.latestActivity;
    const bubbleText = live
      ? `${KIND_ICON[live.kind] || '•'} ${live.summary}`
      : ws.waitReason
        ? `⏳ ${ws.waitReason}`
        : '☕ 工位待命中，随时等待分配任务';
    const bubbleTime = live ? formatRelativeTime(live.at) : formatRelativeTime(ws.updatedAt);
    const platformsHtml = (ws.platforms || []).map((p) => `<span class="badge-pill">${escapeHtml(p)}</span>`).join('');
    const briefLine = ws.nextStep || ws.focus || '点击工位查看完整计划与进展';
    const isRunning = ws.phase === 'running';
    const chatCount = ws.chatMessageCount ?? 0;

    return `
      <article class="office-desk" data-work-slug="${escapeHtml(ws.slug)}">
        <div class="desk-stage">
          <div class="desk-speech-bubble phase-${escapeHtml(phase)}">
            <span class="desk-speech-text">${escapeHtml(bubbleText)}</span>
            <span class="desk-speech-time">${escapeHtml(bubbleTime)}</span>
          </div>
          ${renderHumanDeskScene(ws, idx + 1)}
        </div>
        <header class="desk-header">
          <div class="desk-title-bar">
            <button type="button" class="desk-primary-btn" data-ws-detail="${escapeHtml(ws.slug)}" data-ws-detail-tab="activity">
              <h3>${escapeHtml(ws.title)}</h3>
            </button>
            <span class="badge-pill ${phaseCls}">${escapeHtml(phaseLabel)}</span>
          </div>
          <div class="desk-badges">
            <span class="badge-pill">${escapeHtml(AUTONOMY_LABELS[ws.autonomy] || '全自主')}</span>
            ${platformsHtml}
            ${ws.cadence ? `<span class="field-hint">${escapeHtml(ws.cadence)}</span>` : ''}
          </div>
        </header>
        <div class="desk-brief">
          <p class="desk-next-line">${escapeHtml(briefLine)}</p>
          <div class="desk-quick-stats">
            <button type="button" class="artifact-chip" data-ws-detail="${escapeHtml(ws.slug)}" data-ws-detail-tab="chat">💬 聊过 ${chatCount} 条</button>
            <button type="button" class="artifact-chip" data-ws-detail="${escapeHtml(ws.slug)}" data-ws-detail-tab="plan">📄 产出 ${ws.artifacts.length}</button>
            <button type="button" class="artifact-chip" data-ws-detail="${escapeHtml(ws.slug)}" data-ws-detail-tab="runs">⚡ 执行 ${ws.totalRunCount}</button>
          </div>
        </div>
        <footer class="desk-footer">
          <button type="button" class="btn btn-sm btn-primary" data-ws-trigger="${escapeHtml(ws.slug)}" ${isRunning ? 'disabled' : ''}>${isRunning ? '赶工中...' : '立即跑一轮'}</button>
          <button type="button" class="btn btn-sm" data-ws-detail="${escapeHtml(ws.slug)}" data-ws-detail-tab="chat">💬 聊一聊</button>
          <button type="button" class="btn btn-sm" data-ws-continue="${escapeHtml(ws.slug)}">去主对话</button>
          <button type="button" class="btn btn-sm" data-ws-edit="${escapeHtml(ws.slug)}">编辑</button>
          <button type="button" class="btn btn-sm" data-ws-toggle-pause="${escapeHtml(ws.slug)}">${ws.status === 'paused' ? '恢复' : '暂停'}</button>
        </footer>
      </article>`;
  };

  const renderWorkstreams = () => {
    renderDeskBanner();
    const activeStreams = latestWorkstreams.filter((w) => w.status === 'active');
    const archivedCount = latestWorkstreams.filter((w) => w.status === 'done' || w.status === 'archived').length;
    $('badge-work').textContent = String(activeStreams.length);
    $('badge-work').classList.toggle('hidden', activeStreams.length === 0);
    $('count-work-streams').textContent = String(latestWorkstreams.filter((w) => w.status !== 'archived').length);

    $('work-streams-toolbar').classList.toggle('hidden', latestWorkstreams.length === 0 && archivedCount === 0);
    $('work-streams-summary').textContent = `在岗 ${activeStreams.length} 个工位 · 共 ${latestWorkstreams.length} 项作业`;
    $('chk-show-archived').closest('label').classList.toggle('hidden', archivedCount === 0);

    const visible = showArchived ? latestWorkstreams : latestWorkstreams.filter((w) => w.status === 'active' || w.status === 'paused');
    const box = $('workstreams-list');
    if (visible.length === 0) {
      box.innerHTML = `
        <div class="card work-empty">
          <h3>还没有开设任何打工人专属工位</h3>
          <p class="muted">把需要长期持续推进的事项（如双邮箱值守、CSDN & X 运营、专项跟踪）建成独立工位，每个伙伴都会带着真人感形象坐镇自己的工位汇报进展。</p>
          <div class="row-actions">
            <button type="button" class="btn btn-primary" id="btn-empty-new-work">+ 开设第一个工位</button>
            <button type="button" class="btn" id="btn-empty-plan-chat">让 Kith 帮我规划</button>
          </div>
        </div>`;
      $('btn-empty-new-work')?.addEventListener('click', () => openWorkDialog());
      $('btn-empty-plan-chat')?.addEventListener('click', () => openPlanPromptInChat());
      return;
    }

    if (layoutMode === 'office') {
      box.innerHTML = `<div class="office-floor">${visible.map(renderOfficeDeskCard).join('')}<button type="button" class="office-desk office-desk-empty" id="btn-office-new-desk">${renderEmptyDeskSvg()}<strong>+ 开设新工位</strong><span class="muted small">新增一项独立长期作业，给它配专属打工人与对话上下文</span></button></div>`;
      $('btn-office-new-desk')?.addEventListener('click', () => openWorkDialog());
      bindWorkstreamActions(box);
      return;
    }

    box.innerHTML = visible.map((ws) => {
      const badgeCls = WORK_STATUS_CLS[ws.status] || '';
      const autonomyLabel = AUTONOMY_LABELS[ws.autonomy] || '全自主';
      const phaseLabel = PHASE_LABELS[ws.phase] || ws.phase || '就绪';
      const phaseCls = PHASE_CLS[ws.phase] || '';
      const platformsHtml = (ws.platforms || []).map((p) => `<span class="badge-pill">${escapeHtml(p)}</span>`).join('');
      const monitorName = ws.monitor ? ws.monitor.split(/[\\/]/).pop() : '';
      const waitBannerHtml = ws.waitReason
        ? `<div class="work-wait-banner"><strong>${escapeHtml(phaseLabel)}${ws.waitFor ? ` (${escapeHtml(ws.waitFor)})` : ''}：</strong><span>${escapeHtml(ws.waitReason)}</span></div>`
        : '';
      const wakeupHtml = ws.nextWakeup ? `<span>下次跟进: ${escapeHtml(formatRelativeTime(ws.nextWakeup.wakeAtIso))} (${escapeHtml(ws.nextWakeup.note.slice(0, 32))})</span>` : '';
      const skillsHtml = ws.skills.length
        ? `<div class="work-artifacts">${ws.skills.map((s) => `<button type="button" class="artifact-chip" data-ws-skill="${escapeHtml(s.id)}">SOP: ${escapeHtml(s.name)}</button>`).join('')}</div>`
        : '';
      const runsHtml = ws.recentRuns.length
        ? `<div class="stack-list">${ws.recentRuns.map(renderRunRow).join('')}</div>`
        : '<p class="muted small">暂无关联的后台执行记录。</p>';
      const isRunning = ws.phase === 'running';
      const live = ws.latestActivity;
      const liveText = live ? `${KIND_ICON[live.kind] || '•'} 刚干了啥 (${formatRelativeTime(live.at)})：${live.summary}` : '工位暂未产生最近动作（点右侧可查历史记录）';
      const chatCount = ws.chatMessageCount ?? 0;
      return `
        <article class="card work-card" data-work-slug="${escapeHtml(ws.slug)}">
          <div class="work-card-head">
            <div class="work-title-row">
              <h3>${escapeHtml(ws.title)}</h3>
              <span class="badge-pill ${badgeCls}">${WORK_STATUS_LABELS[ws.status] || ws.status}</span>
              <span class="badge-pill">${escapeHtml(autonomyLabel)}</span>
              ${ws.status === 'active' ? `<span class="badge-pill ${phaseCls}">${escapeHtml(phaseLabel)}</span>` : ''}
              ${platformsHtml}
              ${ws.cadence ? `<span class="field-hint">${escapeHtml(ws.cadence)}</span>` : ''}
            </div>
            <span class="field-hint">更新于 ${escapeHtml(formatRelativeTime(ws.updatedAt))}</span>
          </div>

          ${waitBannerHtml}

          <div class="work-live-strip" data-live-slug="${escapeHtml(ws.slug)}">
            <div class="work-live-text"><span>${escapeHtml(liveText)}</span></div>
            <div class="row-actions">
              <button type="button" class="artifact-chip" data-ws-detail="${escapeHtml(ws.slug)}" data-ws-detail-tab="chat">💬 聊过 ${chatCount} 条</button>
              <button type="button" class="artifact-chip" data-ws-detail="${escapeHtml(ws.slug)}" data-ws-detail-tab="activity">📋 工位动态</button>
            </div>
          </div>

          <div class="work-grid-2">
            <div class="work-kv">
              <span class="work-kv-label">当前重点</span>
              <p>${escapeHtml(ws.focus || '（点击下方编辑完善长期目标）')}</p>
            </div>
            <div class="work-kv">
              <span class="work-kv-label">下一步</span>
              <p>${escapeHtml(ws.nextStep || '（暂无待办，可在对话中推进）')}</p>
            </div>
          </div>

          <div class="work-meta-bar">
            <span>产出物 ${ws.artifacts.length}</span>
            <span>SOP 技能 ${ws.skills.length}</span>
            <span>关联执行 ${ws.totalRunCount}</span>
            ${monitorName ? `<span>Monitor: ${escapeHtml(monitorName)}</span>` : ''}
            ${wakeupHtml}
          </div>

          ${renderArtifactChips(ws.artifacts)}

          <details class="work-details">
            <summary>方案全文、SOP 与关联执行记录 (${ws.totalRunCount})</summary>
            <div class="work-details-body">
              ${skillsHtml}
              <div class="work-plan-md md-body">${renderMarkdown(ws.rawContent)}</div>
              <div class="work-runs-subhead">关联执行记录</div>
              ${runsHtml}
            </div>
          </details>

          <div class="work-card-foot">
            <button type="button" class="btn btn-sm btn-primary" data-ws-trigger="${escapeHtml(ws.slug)}" ${isRunning ? 'disabled' : ''}>${isRunning ? '工位赶工中...' : '立即跑一轮'}</button>
            <button type="button" class="btn btn-sm" data-ws-detail="${escapeHtml(ws.slug)}" data-ws-detail-tab="activity">查看工位详情</button>
            <button type="button" class="btn btn-sm" data-ws-continue="${escapeHtml(ws.slug)}">去对话介入</button>
            <button type="button" class="btn btn-sm" data-ws-edit="${escapeHtml(ws.slug)}">编辑计划</button>
            <button type="button" class="btn btn-sm" data-ws-toggle-pause="${escapeHtml(ws.slug)}">${ws.status === 'paused' ? '恢复进行' : '暂停'}</button>
            <button type="button" class="btn btn-sm" data-ws-toggle-archive="${escapeHtml(ws.slug)}">${ws.status === 'archived' ? '恢复显示' : '归档'}</button>
          </div>
        </article>`;
    }).join('');
    bindWorkstreamActions(box);
  };

  const renderRunsTab = () => {
    const nonSandboxCount = latestTasks.filter((t) => t.kind !== 'sandbox').length;
    $('count-work-runs').textContent = String(showSandbox ? latestTasks.length : nonSandboxCount);
    const filtered = latestTasks.filter((t) => {
      if (!showSandbox && t.kind === 'sandbox') return false;
      if (runFilter === 'active') return ACTIVE_RUN_SET.has(t.status);
      if (runFilter === 'issues') return t.status === 'failed' || t.status === 'waiting_approval' || t.status === 'needs_human_check';
      return true;
    });
    const list = $('tasks-list');
    list.innerHTML = filtered.length
      ? filtered.map((t) => `<div class="card">${renderRunRow(t)}</div>`).join('')
      : '<div class="card"><p class="muted">当前筛选下没有执行记录。（沙箱试跑已默认折叠，需要时可勾选「显示沙箱试跑」查看。）</p></div>';
    bindRunRowActions(list);
  };

  const bindRunRowActions = (root) => {
    root.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/tasks/${encodeURIComponent(b.dataset.cancel)}/cancel`, { method: 'POST' });
      showToast('已取消该执行任务');
      await refresh();
    }));
    root.querySelectorAll('[data-art]').forEach((b) => b.addEventListener('click', async () => {
      const d = await api(`/api/artifacts?path=${encodeURIComponent(b.dataset.art)}`);
      openPreview(d.path, d.content, d.path.endsWith('.md') ? 'markdown' : 'text');
    }));
    root.querySelectorAll('[data-trace]').forEach((b) => b.addEventListener('click', async () => {
      const { trace } = await api(`/api/tasks/${encodeURIComponent(b.dataset.trace)}/trace`);
      const lines = [];
      if (trace.checkpoint) lines.push(`最新检查点: [${trace.checkpoint.stage || ''}] ${trace.checkpoint.detail || ''}`);
      for (const ev of trace.traceEvents || []) {
        lines.push(`${ev.at || ''} [${ev.step || 'step'}] ${ev.title || ev.detail || ev.error || JSON.stringify(ev)}`);
      }
      openPreview(`执行步骤 (${b.dataset.trace})`, lines.join('\n') || '暂无步骤记录。', 'text');
    }));
  };

  const bindWorkstreamActions = (root) => {
    bindRunRowActions(root);
    root.querySelectorAll('[data-ws-detail]').forEach((b) => b.addEventListener('click', () => {
      detailDrawer?.open(b.dataset.wsDetail, b.dataset.wsDetailTab || 'activity');
    }));
    root.querySelectorAll('[data-ws-trigger]').forEach((b) => b.addEventListener('click', async () => {
      const slug = b.dataset.wsTrigger;
      const r = await api(`/api/workstreams/${encodeURIComponent(slug)}/trigger`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      showToast(r.accepted ? '已启动后台自主推进' : `未启动：${r.reason || '当前不可触发'}`);
      await refresh();
    }));
    root.querySelectorAll('[data-ws-continue]').forEach((b) => b.addEventListener('click', () => {
      const ws = latestWorkstreams.find((w) => w.slug === b.dataset.wsContinue);
      if (ws) openWorkInChat(ws);
    }));
    root.querySelectorAll('[data-ws-edit]').forEach((b) => b.addEventListener('click', () => {
      const ws = latestWorkstreams.find((w) => w.slug === b.dataset.wsEdit);
      if (ws) openWorkDialog(ws);
    }));
    root.querySelectorAll('[data-ws-toggle-pause]').forEach((b) => b.addEventListener('click', async () => {
      const ws = latestWorkstreams.find((w) => w.slug === b.dataset.wsTogglePause);
      if (!ws) return;
      const nextStatus = ws.status === 'paused' ? 'active' : 'paused';
      await api(`/api/workstreams/${encodeURIComponent(ws.slug)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: nextStatus }),
      });
      showToast(nextStatus === 'paused' ? '工作已暂停' : '工作已恢复进行');
      await refresh();
      await onAfterMemoryChange?.();
    }));
    root.querySelectorAll('[data-ws-toggle-archive]').forEach((b) => b.addEventListener('click', async () => {
      const ws = latestWorkstreams.find((w) => w.slug === b.dataset.wsToggleArchive);
      if (!ws) return;
      const nextStatus = ws.status === 'archived' ? 'active' : 'archived';
      await api(`/api/workstreams/${encodeURIComponent(ws.slug)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: nextStatus }),
      });
      showToast(nextStatus === 'archived' ? '已归档隐藏' : '已恢复显示');
      await refresh();
      await onAfterMemoryChange?.();
    }));
    root.querySelectorAll('[data-ws-art]').forEach((b) => b.addEventListener('click', async () => {
      const relPath = b.dataset.wsArt;
      const kind = b.dataset.wsArtKind;
      const name = b.dataset.wsArtName || relPath;
      if (kind === 'image') {
        openPreview(name, `/api/artifacts?path=${encodeURIComponent(relPath)}&raw=1`, 'image');
        return;
      }
      const d = await api(`/api/artifacts?path=${encodeURIComponent(relPath)}`);
      openPreview(name, d.content, relPath.endsWith('.md') ? 'markdown' : 'text');
    }));
    root.querySelectorAll('[data-ws-skill]').forEach((b) => b.addEventListener('click', async () => {
      const { skill } = await api(`/api/skills?id=${encodeURIComponent(b.dataset.wsSkill)}`);
      openPreview(`SOP 技能：${skill.name}`, skill.content, 'markdown');
    }));
  };

  async function refresh() {
    const [wsRes, taskRes] = await Promise.all([api('/api/workstreams'), api('/api/tasks')]);
    latestWorkstreams = wsRes.workstreams || [];
    latestTasks = taskRes.tasks || [];
    renderWorkstreams();
    renderRunsTab();
  }

  $('btn-close-work-dialog').innerHTML = ICONS.close;
  $('btn-close-work-dialog').addEventListener('click', () => $('work-dialog').close());
  $('btn-cancel-work-dialog').addEventListener('click', () => $('work-dialog').close());
  $('btn-refresh-work').addEventListener('click', refresh);
  $('btn-new-work').addEventListener('click', () => openWorkDialog());
  $('chk-show-archived').addEventListener('change', (e) => { showArchived = e.target.checked; renderWorkstreams(); });
  document.querySelectorAll('[data-work-layout]').forEach((btn) => btn.addEventListener('click', () => {
    layoutMode = btn.dataset.workLayout === 'list' ? 'list' : 'office';
    document.querySelectorAll('[data-work-layout]').forEach((b) => b.classList.toggle('active', b === btn));
    renderWorkstreams();
  }));
  $('chk-show-sandbox').addEventListener('change', (e) => { showSandbox = e.target.checked; renderRunsTab(); });
  document.querySelectorAll('[data-run-filter]').forEach((btn) => btn.addEventListener('click', () => {
    runFilter = btn.dataset.runFilter;
    document.querySelectorAll('[data-run-filter]').forEach((b) => b.classList.toggle('active', b === btn));
    renderRunsTab();
  }));
  $('work-dialog-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const platforms = $('wf-platforms').value.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean);
    const cadence = $('wf-cadence').value.trim();
    const autonomy = $('wf-autonomy').value;
    const monitor = $('wf-monitor').value.trim();
    const artifactDir = $('wf-artifact-dir').value.trim();
    if (!editingSlug) {
      await api('/api/workstreams', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: $('wf-title').value.trim(), platforms, cadence, autonomy, monitor, artifactDir, goal: $('wf-goal').value.trim(), nextStep: $('wf-next').value.trim() }),
      });
      showToast('已创建长期工作');
    } else {
      await api(`/api/workstreams/${encodeURIComponent(editingSlug)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: $('wf-content').value }),
      });
      await api(`/api/workstreams/${encodeURIComponent(editingSlug)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: $('wf-title').value.trim(), status: $('wf-status').value, platforms, cadence, autonomy, monitor, artifactDir }),
      });
      showToast('工作计划已保存');
    }
    $('work-dialog').close();
    await refresh();
    await onAfterMemoryChange?.();
  });
  $('sandbox-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cmd = $('sbx-cmd').value.trim();
    if (!cmd) return;
    $('sbx-cmd').value = '';
    await api('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'sandbox', title: `沙箱执行: ${cmd.slice(0, 40)}`, queueProfile: 'workspace', payload: { sandboxCommand: cmd }, forceRerun: true }) });
    showToast('已派发到 WSL2 Docker 隔离沙箱');
    showSandbox = true;
    $('chk-show-sandbox').checked = true;
    await refresh();
  });

  function handleLiveActivity(ev) {
    if (!ev?.slug || !ev.item) return;
    const ws = latestWorkstreams.find((w) => w.slug === ev.slug);
    if (ws) {
      ws.latestActivity = ev.item;
      if (ev.item.kind === 'chat') ws.chatMessageCount = (ws.chatMessageCount || 0) + 1;
      const strip = document.querySelector(`.work-live-strip[data-live-slug="${CSS.escape(ev.slug)}"] .work-live-text span`);
      if (strip) strip.textContent = `${KIND_ICON[ev.item.kind] || '•'} 刚干了啥 (${formatRelativeTime(ev.item.at)})：${ev.item.summary}`;
      const desk = document.querySelector(`.office-desk[data-work-slug="${CSS.escape(ev.slug)}"]`);
      if (desk) {
        const bText = desk.querySelector('.desk-speech-text');
        const bTime = desk.querySelector('.desk-speech-time');
        const bubble = desk.querySelector('.desk-speech-bubble');
        if (bText) bText.textContent = `${KIND_ICON[ev.item.kind] || '•'} ${ev.item.summary}`;
        if (bTime) bTime.textContent = formatRelativeTime(ev.item.at);
        if (bubble) { bubble.classList.remove('bubble-pop'); void bubble.offsetWidth; bubble.classList.add('bubble-pop'); }
      }
      renderDeskBanner();
    }
    detailDrawer?.onActivityEvent(ev);
  }

  return { refresh, selectTab, handleLiveActivity };
}

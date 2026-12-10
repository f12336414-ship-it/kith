import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';
import { classifyWorkerMood, renderEmptyDeskSvg, renderHumanDeskScene } from './office-desk-scene.js';

const AUTONOMY_LABELS = { full: '全自主', draft: '仅存草稿', manual: '手动' };
const MOOD_ZONES = [
  { id: 'sick', title: '🤒 生病了（异常 / 等你处理）', emptyNote: '🎉 全员健康，暂无生病工位' },
  { id: 'working', title: '💼 工作中（赶工 / 盯哨值班）', emptyNote: '💤 暂无正在赶工或盯哨的工位' },
  { id: 'slacking', title: '🐟 摸鱼中（空闲待命 / 已暂停）', emptyNote: '🔥 无人摸鱼，全员满负荷工作中' },
];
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

export function initWorkView({ api, showToast, openPreview, onAfterMemoryChange, inspectorPane }) {
  let latestWorkstreams = [];
  let latestTasks = [];
  let activeTab = 'streams';
  let moodFilter = 'all';
  let showArchived = false;
  let runFilter = 'all';
  let showSandbox = false;
  let selectedSlug = null;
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
  for (const [key, panel] of Object.entries(panels)) panel.addEventListener('beforematch', () => selectTab(key));
  if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
    tabs.forEach((tab, idx) => {
      tab.tabIndex = idx === 0 ? 0 : -1;
      tab.addEventListener('keydown', (e) => {
        const nextIdx = (e.key === 'ArrowRight' || e.key === 'ArrowLeft') ? (idx + 1) % 2 : e.key === 'Home' ? 0 : e.key === 'End' ? 1 : -1;
        if (nextIdx >= 0) { e.preventDefault(); selectTab(nextIdx === 0 ? 'streams' : 'runs', true); }
      });
    });
  }

  const openWorkDialog = (ws = null) => {
    editingSlug = ws ? ws.slug : null;
    $('work-dialog-title').textContent = ws ? `编辑工位：${ws.title}` : '开设新工位';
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

  async function selectDesk(slug, tab = null) {
    selectedSlug = slug;
    document.querySelectorAll('.office-desk[data-work-slug]').forEach((el) => {
      el.setAttribute('data-selected', String(el.dataset.workSlug === slug));
    });
    await inspectorPane?.select(slug, tab);
  }

  async function runAction(action, ws) {
    if (!ws) return;
    if (action === 'trigger') {
      const r = await api(`/api/workstreams/${encodeURIComponent(ws.slug)}/trigger`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      showToast(r.accepted ? '已让打工人开始跑一轮' : `未启动：${r.reason || '当前不可触发'}`);
      await refresh();
    } else if (action === 'edit') {
      openWorkDialog(ws);
    } else if (action === 'pause') {
      const nextStatus = ws.status === 'paused' ? 'active' : 'paused';
      await api(`/api/workstreams/${encodeURIComponent(ws.slug)}`, { method: 'PATCH', body: JSON.stringify({ status: nextStatus }) });
      showToast(nextStatus === 'paused' ? '工位已切到摸鱼暂停' : '打工人已返岗恢复');
      await refresh();
      await onAfterMemoryChange?.();
    } else if (action === 'archive') {
      const nextStatus = ws.status === 'archived' ? 'active' : 'archived';
      await api(`/api/workstreams/${encodeURIComponent(ws.slug)}`, { method: 'PATCH', body: JSON.stringify({ status: nextStatus }) });
      showToast(nextStatus === 'archived' ? '已归档隐藏' : '已恢复工位');
      await refresh();
      await onAfterMemoryChange?.();
    }
  }

  const renderOfficeDeskCard = (ws, seatIndex) => {
    const mood = classifyWorkerMood(ws);
    const live = ws.latestActivity;
    const bubbleText = live ? `${KIND_ICON[live.kind] || '•'} ${live.summary}` : (ws.waitReason || '工位待命，点击查看详情');
    const bubbleTime = live ? formatRelativeTime(live.at) : formatRelativeTime(ws.updatedAt);
    const platformsHtml = (ws.platforms || []).map((p) => `<span class="badge-pill">${escapeHtml(p)}</span>`).join('');
    const chatCount = ws.chatMessageCount ?? 0;

    return `
      <article class="office-desk" data-work-slug="${escapeHtml(ws.slug)}" data-selected="${selectedSlug === ws.slug}">
        <div class="desk-stage">
          <div class="desk-speech-bubble mood-${mood}">
            <span class="desk-speech-text">${escapeHtml(bubbleText)}</span>
            <span class="desk-speech-time">${escapeHtml(bubbleTime)}</span>
          </div>
          ${renderHumanDeskScene(ws, seatIndex)}
        </div>
        <header class="desk-header">
          <div class="desk-title-bar">
            <button type="button" class="desk-primary-btn" data-desk-select="${escapeHtml(ws.slug)}">
              <h3>${escapeHtml(ws.title)}</h3>
            </button>
          </div>
          <div class="desk-badges">
            <span class="badge-pill">${escapeHtml(AUTONOMY_LABELS[ws.autonomy] || '全自主')}</span>
            ${platformsHtml}
          </div>
        </header>
        <div class="desk-quick-stats">
          <button type="button" class="artifact-chip" data-desk-select="${escapeHtml(ws.slug)}" data-desk-tab="chat">💬 ${chatCount}</button>
          <button type="button" class="artifact-chip" data-desk-select="${escapeHtml(ws.slug)}" data-desk-tab="runs">⚡ ${ws.totalRunCount}</button>
          <button type="button" class="artifact-chip" data-desk-select="${escapeHtml(ws.slug)}" data-desk-tab="plan">📄 ${ws.artifacts.length}</button>
        </div>
      </article>`;
  };

  const renderWorkstreams = () => {
    const visible = showArchived ? latestWorkstreams : latestWorkstreams.filter((w) => w.status !== 'done' && w.status !== 'archived');
    const activeCount = latestWorkstreams.filter((w) => w.status === 'active').length;
    $('badge-work').textContent = String(activeCount);
    $('badge-work').classList.toggle('hidden', activeCount === 0);
    $('count-work-streams').textContent = String(visible.length);

    const grouped = { sick: [], working: [], slacking: [] };
    visible.forEach((ws, idx) => grouped[classifyWorkerMood(ws)].push({ ws, seatIndex: idx + 1 }));

    $('mood-cnt-all').textContent = String(visible.length);
    $('mood-cnt-working').textContent = String(grouped.working.length);
    $('mood-cnt-slacking').textContent = String(grouped.slacking.length);
    $('mood-cnt-sick').textContent = String(grouped.sick.length);

    const ordered = [...grouped.sick, ...grouped.working, ...grouped.slacking];
    if (ordered.length === 0) {
      selectedSlug = null;
      inspectorPane?.clear();
      $('workstreams-list').innerHTML = `<button type="button" class="office-desk office-desk-empty" id="btn-office-new-desk">${renderEmptyDeskSvg()}<strong>+ 开设第一个打工人专属工位</strong><span class="muted small">新增长期作业，左侧按工作/摸鱼/生病分区展示</span></button>`;
      $('btn-office-new-desk')?.addEventListener('click', () => openWorkDialog());
      return;
    }

    if (!selectedSlug || !visible.some((w) => w.slug === selectedSlug)) {
      selectedSlug = ordered[0].ws.slug;
    }

    const zonesToShow = moodFilter === 'all' ? MOOD_ZONES : MOOD_ZONES.filter((z) => z.id === moodFilter);
    const zonesHtml = zonesToShow.map((zone) => {
      const entries = grouped[zone.id];
      const gridHtml = entries.length
        ? `<div class="office-zone-grid">${entries.map((e) => renderOfficeDeskCard(e.ws, e.seatIndex)).join('')}</div>`
        : `<p class="office-zone-empty">${zone.emptyNote}</p>`;
      return `
        <section class="office-zone zone-${zone.id}">
          <div class="office-zone-head"><span>${zone.title}</span><span class="badge-pill">${entries.length}</span></div>
          ${gridHtml}
        </section>`;
    }).join('');

    const box = $('workstreams-list');
    box.innerHTML = `${zonesHtml}<button type="button" class="office-desk office-desk-empty" id="btn-office-new-desk">${renderEmptyDeskSvg()}<strong>+ 开设新工位</strong></button>`;
    $('btn-office-new-desk')?.addEventListener('click', () => openWorkDialog());
    box.querySelectorAll('[data-desk-select]').forEach((b) => b.addEventListener('click', () => {
      void selectDesk(b.dataset.deskSelect, b.dataset.deskTab || null);
    }));
  };

  const renderRunRow = (r) => {
    const canCancel = ACTIVE_RUN_SET.has(r.status);
    const badgeCls = r.status === 'done' ? 'badge-ok' : (r.status === 'waiting_approval' || r.status === 'needs_human_check' || r.status === 'failed' ? 'badge-warn' : '');
    const summaryText = r.receipt?.summary ? `<div class="muted small">${escapeHtml(r.receipt.summary)}</div>` : '';
    return `
      <div class="work-run-row">
        <div class="work-run-main">
          <div class="work-run-head"><strong>${escapeHtml(r.title)}</strong><span class="badge-pill ${badgeCls}">${RUN_STATUS_LABELS[r.status] || r.status}</span></div>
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
    list.innerHTML = filtered.length ? filtered.map((t) => `<div class="card">${renderRunRow(t)}</div>`).join('') : '<div class="card"><p class="muted">当前筛选下没有执行记录。</p></div>';
    list.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/tasks/${encodeURIComponent(b.dataset.cancel)}/cancel`, { method: 'POST' });
      showToast('已取消该执行任务');
      await refresh();
    }));
    list.querySelectorAll('[data-art]').forEach((b) => b.addEventListener('click', async () => {
      const d = await api(`/api/artifacts?path=${encodeURIComponent(b.dataset.art)}`);
      openPreview(d.path, d.content, d.path.endsWith('.md') ? 'markdown' : 'text');
    }));
    list.querySelectorAll('[data-trace]').forEach((b) => b.addEventListener('click', async () => {
      const { trace } = await api(`/api/tasks/${encodeURIComponent(b.dataset.trace)}/trace`);
      const lines = (trace.traceEvents || []).map((ev) => `${ev.at || ''} [${ev.step || 'step'}] ${ev.title || ev.detail || ev.error || JSON.stringify(ev)}`);
      openPreview(`执行步骤 (${b.dataset.trace})`, lines.join('\n') || '暂无步骤记录。', 'text');
    }));
  };

  async function refresh() {
    const [wsRes, taskRes] = await Promise.all([api('/api/workstreams'), api('/api/tasks')]);
    latestWorkstreams = wsRes.workstreams || [];
    latestTasks = taskRes.tasks || [];
    renderWorkstreams();
    renderRunsTab();
    if (selectedSlug) void inspectorPane?.select(selectedSlug);
  }

  $('btn-close-work-dialog').innerHTML = ICONS.close;
  $('btn-close-work-dialog').addEventListener('click', () => $('work-dialog').close());
  $('btn-cancel-work-dialog').addEventListener('click', () => $('work-dialog').close());
  $('btn-refresh-work').addEventListener('click', refresh);
  $('btn-new-work').addEventListener('click', () => openWorkDialog());
  $('chk-show-archived').addEventListener('change', (e) => { showArchived = e.target.checked; renderWorkstreams(); });
  document.querySelectorAll('[data-mood-filter]').forEach((btn) => btn.addEventListener('click', () => {
    moodFilter = btn.dataset.moodFilter || 'all';
    document.querySelectorAll('[data-mood-filter]').forEach((b) => b.classList.toggle('active', b === btn));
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
      const created = await api('/api/workstreams', {
        method: 'POST',
        body: JSON.stringify({ title: $('wf-title').value.trim(), platforms, cadence, autonomy, monitor, artifactDir, goal: $('wf-goal').value.trim(), nextStep: $('wf-next').value.trim() }),
      });
      if (created.workstream?.slug) selectedSlug = created.workstream.slug;
      showToast('已开设新工位');
    } else {
      await api(`/api/workstreams/${encodeURIComponent(editingSlug)}`, { method: 'PATCH', body: JSON.stringify({ content: $('wf-content').value }) });
      await api(`/api/workstreams/${encodeURIComponent(editingSlug)}`, { method: 'PATCH', body: JSON.stringify({ title: $('wf-title').value.trim(), status: $('wf-status').value, platforms, cadence, autonomy, monitor, artifactDir }) });
      showToast('工位计划已保存');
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
    await api('/api/tasks', { method: 'POST', body: JSON.stringify({ kind: 'sandbox', title: `沙箱执行: ${cmd.slice(0, 40)}`, queueProfile: 'workspace', payload: { sandboxCommand: cmd }, forceRerun: true }) });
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
      const desk = document.querySelector(`.office-desk[data-work-slug="${CSS.escape(ev.slug)}"]`);
      if (desk) {
        const bText = desk.querySelector('.desk-speech-text');
        const bTime = desk.querySelector('.desk-speech-time');
        const bubble = desk.querySelector('.desk-speech-bubble');
        if (bText) bText.textContent = `${KIND_ICON[ev.item.kind] || '•'} ${ev.item.summary}`;
        if (bTime) bTime.textContent = formatRelativeTime(ev.item.at);
        if (bubble) { bubble.classList.remove('bubble-pop'); void bubble.offsetWidth; bubble.classList.add('bubble-pop'); }
      }
    }
    inspectorPane?.onActivityEvent(ev);
  }

  return { refresh, selectTab, runAction, handleLiveActivity };
}

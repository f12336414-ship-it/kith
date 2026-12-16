import { localWakeValue, wakeChange } from './work-time.js';
import { modelExecutionLabel } from './model-execution.js';
import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';
import { initMissionsUi } from './missions-ui.js';
import { renderEmptyDeskSvg, renderHumanDeskScene } from './office-desk-scene.js';
import {
  ACTIVE_RUN_STATUSES,
  RUN_STATUS_LABELS,
  deriveWorkstreamViewModel,
} from './work-view-model.js';

/** @type {(id: string) => any} */
const $ = (id) => document.getElementById(id);
/** @param {ParentNode} root @param {string} sel @returns {HTMLElement[]} */
const qAll = (root, sel) => Array.from(root.querySelectorAll(sel));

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

export function workBody(ws) {
  return (ws.rawContent || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, '');
}

export function initWorkView({ api, workStore, showToast, openPreview, onAfterMemoryChange, inspectorPane }) {
  let activeTab = 'streams';
  let runFilter = 'all';
  let showSandbox = false;
  let editingSlug = null;
  let editingRevision;
  let originalWake = '';

  const tabs = [$('work-tab-streams'), $('work-tab-missions'), $('work-tab-runs')];
  const tabKeys = ['streams', 'missions', 'runs'];
  const panels = { streams: $('work-panel-streams'), missions: $('work-panel-missions'), runs: $('work-panel-runs') };

  const selectTab = (name, focusTab = false) => {
    activeTab = tabKeys.includes(name) ? name : 'streams';
    for (const [key, panel] of Object.entries(panels)) {
      const tab = tabs[tabKeys.indexOf(key)];
      const selected = key === activeTab;
      tab.ariaSelected = String(selected);
      tab.toggleAttribute('focusgroupstart', selected);
      if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) tab.tabIndex = selected ? 0 : -1;
      if (selected) {
        panel.hidden = false;
        panel.tabIndex = 0;
        if (focusTab) tab.focus();
      } else {
        /** @type {any} */ (panel).hidden = 'until-found';
        panel.removeAttribute('tabindex');
      }
    }
  };

  for (const [idx, tab] of tabs.entries()) {
    const key = tabKeys[idx];
    tab.addEventListener('click', () => selectTab(key));
    tab.addEventListener('focus', () => selectTab(key));
  }
  for (const [key, panel] of Object.entries(panels)) panel.addEventListener('beforematch', () => selectTab(key));
  if (!Object.hasOwn(HTMLElement.prototype, 'focusGroup')) {
    tabs.forEach((tab, idx) => {
      tab.tabIndex = idx === 0 ? 0 : -1;
      tab.addEventListener('keydown', (e) => {
        const nextIdx = e.key === 'ArrowRight' ? (idx + 1) % tabs.length : e.key === 'ArrowLeft' ? (idx + tabs.length - 1) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
        if (nextIdx >= 0) { e.preventDefault(); selectTab(tabKeys[nextIdx], true); }
      });
    });
  }

  const openWorkDialog = (ws = null, opts = {}) => {
    editingSlug = ws ? ws.slug : null;
    editingRevision = ws?.revision;
    $('wf-wake').value = localWakeValue(ws?.nextWakeup?.wakeAtIso);
    originalWake = $('wf-wake').value;
    $('work-dialog-title').textContent = ws ? `编辑工位：${ws.title}` : '开设新工位';
    $('wf-title').value = ws ? ws.title : '';
    $('wf-browser').value = ws?.browserProfile || '';
    $('wf-platforms').value = ws ? (ws.platforms || []).join(', ') : '';
    $('wf-cadence').value = ws ? (ws.cadence || '') : '';
    $('wf-autonomy').value = ws ? (ws.autonomy || 'full') : 'full';
    $('wf-artifact-dir').value = ws ? (ws.artifactDir || '') : '';
    $('wf-status').value = ws ? ws.status : 'active';
    $('wf-status-wrap').classList.toggle('hidden', !ws);
    $('wf-goal-wrap').classList.toggle('hidden', Boolean(ws));
    $('wf-next-wrap').classList.toggle('hidden', Boolean(ws));
    $('wf-content-wrap').classList.toggle('hidden', !ws);
    if (ws) $('wf-content').value = workBody(ws);
    else { $('wf-goal').value = ''; $('wf-next').value = ''; }
    const wakeField = $('wf-wake');
    wakeField.classList.toggle('wake-focus-highlight', Boolean(opts.focusWake));
    $('work-dialog').showModal();
    if (opts.focusWake) {
      wakeField.focus();
      wakeField.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  function syncDeskSelectionAttributes() {
    const selectedSlug = workStore.getSelectedSlug();
    const selectedPlatform = workStore.getSelectedPlatform();
    qAll(document, '.office-desk[data-work-slug]').forEach((el) => {
      const isDesk = el.dataset.workSlug === selectedSlug;
      el.setAttribute('data-selected', String(isDesk));
      qAll(el, '.desk-plat-item[data-desk-platform]').forEach((btn) => {
        btn.setAttribute('data-plat-active', String(isDesk && Boolean(selectedPlatform) && btn.dataset.deskPlatform === selectedPlatform));
      });
    });
  }

  async function selectDesk(slug, tab = null, platform = null) {
    if (tab) inspectorPane?.setTab?.(tab);
    else if (platform) inspectorPane?.setTab?.('activity');
    await workStore.selectDesk(slug, { platform });
  }

  async function runAction(action, ws) {
    if (!ws) return;
    if (action === 'trigger') {
      const r = await api(`/api/workstreams/${encodeURIComponent(ws.slug)}/trigger`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      showToast(r.accepted ? '已让打工人开始跑一轮' : `未启动：${r.reason || '当前不可触发'}`);
      await workStore.refreshAll();
    } else if (action === 'edit') {
      openWorkDialog(ws);
    } else if (action === 'edit-wake') {
      openWorkDialog(ws, { focusWake: true });
    } else if (action === 'clear-wait') {
      await api(`/api/workstreams/${encodeURIComponent(ws.slug)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          revision: ws.revision,
          waitFor: ws.nextWakeup ? 'time' : '',
          waitReason: ws.nextWakeup ? (ws.nextWakeup.note || '') : '',
        }),
      });
      showToast('已确认并解除等待状态');
      await workStore.refreshAll();
      await onAfterMemoryChange?.();
    } else if (action === 'pause') {
      const nextStatus = ws.status === 'paused' ? 'active' : 'paused';
      await api(`/api/workstreams/${encodeURIComponent(ws.slug)}`, { method: 'PATCH', body: JSON.stringify({ status: nextStatus, revision: ws.revision }) });
      showToast(nextStatus === 'paused' ? '工位已切到摸鱼暂停' : '打工人已返岗恢复');
      await workStore.refreshAll();
      await onAfterMemoryChange?.();
    } else if (action === 'archive') {
      const nextStatus = ws.status === 'archived' ? 'active' : 'archived';
      await api(`/api/workstreams/${encodeURIComponent(ws.slug)}`, { method: 'PATCH', body: JSON.stringify({ status: nextStatus, revision: ws.revision }) });
      showToast(nextStatus === 'archived' ? '已归档隐藏' : '已恢复工位');
      await workStore.refreshAll();
      await onAfterMemoryChange?.();
    }
  }

  /** @param {import('../src/contracts/workstream-types.js').WorkstreamRecord} ws */
  const renderOfficeDeskCard = (ws) => {
    const vm = deriveWorkstreamViewModel(ws, workStore.getDetail(ws.slug));
    const subTime = formatRelativeTime(vm.deskSubTimeIso);
    const hasPlatforms = vm.platforms.length > 0;
    const selectedSlug = workStore.getSelectedSlug();
    const activePlat = selectedSlug === ws.slug ? workStore.getSelectedPlatform() : null;
    const platStack = hasPlatforms
      ? `<div class="desk-platform-stack" role="group" aria-label="平台运行状态">${vm.platforms.map((p) =>
          `<button type="button" class="desk-plat-item plat-${escapeHtml(p.status)}" data-desk-select="${escapeHtml(ws.slug)}" data-desk-platform="${escapeHtml(p.platform)}" data-plat-active="${activePlat === p.platform}" title="${escapeHtml(p.tip)}"><span class="plat-dot"></span><span class="desk-plat-name">${escapeHtml(p.platform)}</span><span class="desk-plat-state">${escapeHtml(p.label)}</span></button>`
        ).join('')}</div>`
      : '';

    return `
      <article class="office-desk" data-work-slug="${escapeHtml(ws.slug)}" data-mood="${vm.mood}" data-selected="${selectedSlug === ws.slug}">
        <div class="desk-stage">${renderHumanDeskScene(vm, { hideMonitor: hasPlatforms })}${platStack}</div>
        <div class="desk-footer">
          <div class="desk-title-row">
            <button type="button" class="desk-primary-btn" data-desk-select="${escapeHtml(ws.slug)}">
              <h3>${escapeHtml(ws.title)}</h3>
            </button>
            <span class="desk-mood-tag"><span class="mood-dot dot-${vm.mood}"></span>${escapeHtml(vm.statusLabel)}</span>
          </div>
          <div class="desk-meta-row">
            <span class="desk-sub-text">${escapeHtml(vm.deskSubText)}</span>
            <span class="desk-sub-time">${escapeHtml(subTime)}</span>
          </div>
        </div>
      </article>`;
  };

  const renderWorkstreams = () => {
    const allWorkstreams = workStore.getWorkstreams();
    const visible = workStore.getVisibleWorkstreams();
    const activeCount = allWorkstreams.filter((w) => w.status === 'active').length;
    $('badge-work').textContent = String(activeCount);
    $('badge-work').classList.toggle('hidden', activeCount === 0);
    $('count-work-streams').textContent = String(visible.length);

    /** @type {Record<string, import('../src/contracts/workstream-types.js').WorkstreamRecord[]>} */
    const grouped = { sick: [], attention: [], working: [], slacking: [] };
    visible.forEach((ws) => {
      const mood = deriveWorkstreamViewModel(ws, workStore.getDetail(ws.slug)).mood;
      (grouped[mood] || grouped.slacking).push(ws);
    });

    $('mood-cnt-all').textContent = String(visible.length);
    $('mood-cnt-working').textContent = String(grouped.working.length);
    $('mood-cnt-attention').textContent = String(grouped.attention.length);
    $('mood-cnt-slacking').textContent = String(grouped.slacking.length);
    $('mood-cnt-sick').textContent = String(grouped.sick.length);

    const ordered = [...grouped.sick, ...grouped.attention, ...grouped.working, ...grouped.slacking];
    if (ordered.length === 0) {
      $('workstreams-list').innerHTML = `<button type="button" class="office-desk office-desk-empty" id="btn-office-new-desk">${renderEmptyDeskSvg()}<strong>+ 开设第一个工位</strong><span class="muted small">点击创建长期自动运行的工位</span></button>`;
      $('btn-office-new-desk')?.addEventListener('click', () => openWorkDialog());
      return;
    }

    const moodFilter = workStore.getMoodFilter();
    const filtered = moodFilter === 'all'
      ? ordered
      : ordered.filter((ws) => deriveWorkstreamViewModel(ws, workStore.getDetail(ws.slug)).mood === moodFilter);
    const box = $('workstreams-list');
    box.innerHTML = filtered.length
      ? `<div class="office-desk-grid">${filtered.map(renderOfficeDeskCard).join('')}</div>`
      : '<p class="office-zone-empty">当前筛选状态下暂无工位。</p>';
    qAll(box, '[data-desk-select]').forEach((b) => b.addEventListener('click', (e) => {
      if (b.classList.contains('desk-plat-item')) e.stopPropagation();
      void selectDesk(b.dataset.deskSelect, b.dataset.deskTab || null, b.dataset.deskPlatform || null);
    }));
  };

  const renderRunRow = (r) => {
    const canCancel = ACTIVE_RUN_STATUSES.has(r.status);
    const badgeCls = r.status === 'done' ? 'badge-ok' : (r.status === 'waiting_approval' || r.status === 'needs_human_check' || r.status === 'failed' ? 'badge-warn' : '');
    const summaryText = r.receipt?.summary ? `<div class="muted small">${escapeHtml(r.receipt.summary)}</div>` : '';
    return `
      <div class="work-run-row">
        <div class="work-run-main">
          <div class="work-run-head"><strong>${escapeHtml(r.title)}</strong><span class="badge-pill ${badgeCls}">${escapeHtml(RUN_STATUS_LABELS[r.status] || r.status)}</span></div>
          ${modelExecutionLabel(r)}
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
    const latestTasks = workStore.getTasks();
    const nonSandboxCount = latestTasks.filter((t) => t.kind !== 'sandbox').length;
    $('count-work-runs').textContent = String(showSandbox ? latestTasks.length : nonSandboxCount);
    const filtered = latestTasks.filter((t) => {
      if (!showSandbox && t.kind === 'sandbox') return false;
      if (runFilter === 'active') return ACTIVE_RUN_STATUSES.has(t.status);
      if (runFilter === 'issues') return t.status === 'failed' || t.status === 'waiting_approval' || t.status === 'needs_human_check';
      return true;
    });
    const list = $('tasks-list');
    list.innerHTML = filtered.length ? filtered.map((t) => `<div class="card">${renderRunRow(t)}</div>`).join('') : '<div class="card"><p class="muted">当前筛选下没有执行记录。</p></div>';
    qAll(list, '[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/tasks/${encodeURIComponent(b.dataset.cancel)}/cancel`, { method: 'POST' });
      showToast('已取消该执行任务');
      await workStore.refreshAll();
    }));
    qAll(list, '[data-art]').forEach((b) => b.addEventListener('click', async () => {
      const d = await api(`/api/artifacts?path=${encodeURIComponent(b.dataset.art)}`);
      openPreview(d.path, d.content, d.path.endsWith('.md') ? 'markdown' : 'text');
    }));
    qAll(list, '[data-trace]').forEach((b) => b.addEventListener('click', async () => {
      const { trace } = await api(`/api/tasks/${encodeURIComponent(b.dataset.trace)}/trace`);
      const lines = (trace.traceEvents || []).map((ev) => `${ev.at || ''} [${ev.step || 'step'}] ${ev.title || ev.detail || ev.error || JSON.stringify(ev)}`);
      openPreview(`执行步骤 (${b.dataset.trace})`, lines.join('\n') || '暂无步骤记录。', 'text');
    }));
  };

  const missionsUi = initMissionsUi({ api, showToast, openPreview, onPromoted: async () => { await workStore.refreshAll(); await onAfterMemoryChange?.(); } });
  workStore.setRefreshHook(() => missionsUi.refresh());

  workStore.subscribe(({ reason, slug }) => {
    if (reason === 'activity' && slug) {
      const ws = workStore.getWorkstream(slug);
      const desk = document.querySelector(`.office-desk[data-work-slug="${CSS.escape(slug)}"]`);
      if (ws && desk) {
        const vm = deriveWorkstreamViewModel(ws, workStore.getDetail(slug));
        const sText = desk.querySelector('.desk-sub-text');
        const sTime = desk.querySelector('.desk-sub-time');
        if (sText) sText.textContent = vm.deskSubText;
        if (sTime) sTime.textContent = formatRelativeTime(vm.deskSubTimeIso);
      }
      return;
    }
    if (reason === 'selection' || reason === 'platform') {
      syncDeskSelectionAttributes();
      return;
    }
    renderWorkstreams();
    if (reason === 'refresh') renderRunsTab();
  });

  $('btn-close-work-dialog').innerHTML = ICONS.close;
  $('btn-close-work-dialog').addEventListener('click', () => $('work-dialog').close());
  $('btn-cancel-work-dialog').addEventListener('click', () => $('work-dialog').close());
  $('btn-refresh-work').addEventListener('click', () => workStore.refreshAll());
  $('btn-new-work').addEventListener('click', () => openWorkDialog());
  $('chk-show-archived').addEventListener('change', (e) => {
    workStore.setShowArchived(/** @type {HTMLInputElement} */ (e.target).checked);
  });
  qAll(document, '[data-mood-filter]').forEach((btn) => btn.addEventListener('click', () => {
    workStore.setMoodFilter(btn.dataset.moodFilter || 'all');
    document.querySelectorAll('[data-mood-filter]').forEach((b) => b.classList.toggle('active', b === btn));
  }));
  $('chk-show-sandbox').addEventListener('change', (e) => { showSandbox = /** @type {HTMLInputElement} */ (e.target).checked; renderRunsTab(); });
  qAll(document, '[data-run-filter]').forEach((btn) => btn.addEventListener('click', () => {
    runFilter = btn.dataset.runFilter;
    document.querySelectorAll('[data-run-filter]').forEach((b) => b.classList.toggle('active', b === btn));
    renderRunsTab();
  }));
  $('work-dialog-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    let wakeAt;
    try { wakeAt = wakeChange(originalWake, $('wf-wake').value); }
    catch (error) { showToast(error.message); return; }
    const browserProfile = $('wf-browser').value.trim();
    const platforms = ($('wf-platforms').value.match(/[^,，、()（）]+(?:\([^)]*\)|（[^）]*）)?/g) || []).map((s) => s.trim()).filter(Boolean);
    const cadence = $('wf-cadence').value.trim();
    const autonomy = $('wf-autonomy').value;
    const artifactDir = $('wf-artifact-dir').value.trim();
    try {
      if (!editingSlug) {
        const created = await api('/api/workstreams', {
          method: 'POST',
          body: JSON.stringify({ title: $('wf-title').value.trim(), platforms, browserProfile, wakeAt, cadence, autonomy, artifactDir, goal: $('wf-goal').value.trim(), nextStep: $('wf-next').value.trim() }),
        });
        if (created.workstream?.slug) workStore.setSelectedSlug(created.workstream.slug);
        showToast('已开设新工位');
      } else {
        await api(`/api/workstreams/${encodeURIComponent(editingSlug)}`, { method: 'PATCH', body: JSON.stringify({
          revision: editingRevision, content: $('wf-content').value, title: $('wf-title').value.trim(), status: $('wf-status').value, platforms, browserProfile, wakeAt, cadence, autonomy, artifactDir }) });
        showToast('工位计划已保存');
      }
      $('work-dialog').close();
      await workStore.refreshAll();
      await onAfterMemoryChange?.();
    } catch (error) { showToast(error.message || '保存工位失败'); }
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
    await workStore.refreshAll();
  });

  return {
    refresh: () => workStore.refreshAll(),
    scheduleRefresh: (delayMs) => workStore.scheduleRefresh(delayMs),
    scheduleMissionsRefresh: () => missionsUi.scheduleRefresh(),
    selectTab,
    selectDesk,
    runAction,
    handleLiveActivity: (ev) => workStore.applyLiveActivity(ev),
    selectedSlug: () => workStore.getSelectedSlug(),
  };
}

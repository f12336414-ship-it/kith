import { localWakeValue, wakeChange } from './work-time.js';
import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';
import {renderGoalOverview} from './goal-overview.js';

/** @type {(id: string) => any} */
const $ = (id) => document.getElementById(id);
export function workBody(ws) {
  return (ws.rawContent || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, '');
}

export function initGoalsView({ api, workStore, showToast, openPreview, onAfterMemoryChange, inspectorPane,openDecisions,openDiscussion,openWorker,openTask }) {
  let activeTab = 'streams';
  let editingSlug = null;
  let editingRevision;
  let originalWake = '';

  const tabs = [$('work-tab-streams'), $('work-tab-runs')];
  const tabKeys = ['streams', 'runs'];
  const panels = { streams: $('work-panel-streams'), runs: $('work-panel-runs') };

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

  const openWorkDialog = (ws, opts = {}) => {
    if (!ws) return;
    editingSlug = ws.slug;
    editingRevision = ws?.revision;
    $('wf-wake').value = localWakeValue(ws?.nextWakeup?.wakeAtIso);
    originalWake = $('wf-wake').value;
    $('work-dialog-title').textContent = `目标运行设置：${ws.title}`;
    $('wf-title').value = ws ? ws.title : '';
    $('wf-browser').value = ws?.browserProfile || '';
    $('wf-platforms').value = ws ? (ws.platforms || []).join(', ') : '';
    $('wf-cadence').value = ws ? (ws.cadence || '') : '';
    $('wf-autonomy').value = ws ? (ws.autonomy || 'full') : 'full';
    $('wf-artifact-dir').value = ws ? (ws.artifactDir || '') : '';
    $('wf-status').value = ws ? ws.status : 'active';
    const wakeField = $('wf-wake');
    wakeField.classList.toggle('wake-focus-highlight', Boolean(opts.focusWake));
    $('work-dialog').showModal();
    if (opts.focusWake) {
      wakeField.focus();
      wakeField.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  function syncDeskSelectionAttributes() {
    $('diagnostic-workstream').value=workStore.getSelectedSlug()||'';
  }

  async function selectDesk(slug, tab = null, platform = null) {
    const details=$('work-execution-details');
    details.open=true;
    selectTab('streams');
    if (tab) inspectorPane?.setTab?.(tab);
    else if (platform) inspectorPane?.setTab?.('activity');
    await workStore.selectDesk(slug, { platform });
    details.scrollIntoView({block:'start',behavior:'smooth'});
  }

  async function runAction(action, ws) {
    if (!ws) return;
    if (action === 'trigger') {
      const r = await api(`/api/workstreams/${encodeURIComponent(ws.slug)}/trigger`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      showToast(r.accepted ? '已请求推进目标' : `未启动：${r.reason || '当前不可触发'}`);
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
      showToast(nextStatus === 'paused' ? '目标已暂停' : '目标已恢复');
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

  const renderWorkstreams = () => {
    const visible=workStore.getVisibleWorkstreams();
    $('count-work-streams').textContent=String(visible.length);
    const picker=$('diagnostic-workstream');
    picker.innerHTML='<option value="">请选择</option>'+visible.map(w=>`<option value="${escapeHtml(w.slug)}">${escapeHtml(w.title)}</option>`).join('');
    picker.disabled=visible.length===0;
    syncDeskSelectionAttributes();
  };

  const goalOverview=renderGoalOverview($('goal-overview'),{api,showToast,openPreview,openDecisions,
    openDiagnostics:slug=>void selectDesk(slug),openDiscussion,openWorker,openTask,getRuns:()=>workStore.getTasks(),getRunsWarning:()=>workStore.getTaskReadWarning(),onRunsChanged:()=>workStore.refreshAll(),onModeChanged:mode=>{
      $('btn-discuss-new-goal').textContent=mode==='recurring'?'＋ 新建长期任务':mode==='temporary'?'＋ 新建临时任务':'＋ 新建任务';
    },onCount:n=>{
      $('badge-goals').textContent=n==null?'':String(n);$('badge-goals').classList.toggle('hidden',!n);
    }});
  workStore.setRefreshHook(() => goalOverview.refresh());

  workStore.subscribe(({ reason, slug }) => {
    if (reason === 'activity' && slug) {
      goalOverview.scheduleRefresh();
      return;
    }
    if (reason === 'selection' || reason === 'platform') {
      syncDeskSelectionAttributes();
      return;
    }
    renderWorkstreams();
    if (reason === 'refresh') goalOverview.runsChanged();
  });

  $('btn-close-work-dialog').innerHTML = ICONS.close;
  $('btn-close-work-dialog').addEventListener('click', () => $('work-dialog').close());
  $('btn-cancel-work-dialog').addEventListener('click', () => $('work-dialog').close());
  $('btn-refresh-work').addEventListener('click', () => workStore.refreshAll());
  $('btn-new-work').addEventListener('click', () => {const ws=workStore.getWorkstream(workStore.getSelectedSlug());if(ws)openWorkDialog(ws);else showToast('请先在对话中交代目标，由 Kith 管理工位。');});
  $('diagnostic-workstream').addEventListener('change',()=>{if($('diagnostic-workstream').value)void selectDesk($('diagnostic-workstream').value);});
  $('chk-show-archived').addEventListener('change', (e) => {
    workStore.setShowArchived(/** @type {HTMLInputElement} */ (e.target).checked);
  });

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
      if (!editingSlug) throw new Error('请先选择现有目标。');
      await api(`/api/workstreams/${encodeURIComponent(editingSlug)}`, { method: 'PATCH', body: JSON.stringify({
        revision: editingRevision, title: $('wf-title').value.trim(), status: $('wf-status').value, platforms, browserProfile, wakeAt, cadence, autonomy, artifactDir }) });
      showToast('目标运行设置已保存');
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
    await workStore.refreshAll();
    goalOverview.showSandboxRuns();
    $('work-execution-details').open = false;
    $('goal-overview').scrollIntoView({block:'start'});
  });

  return {
    refresh: () => workStore.refreshAll(),
    scheduleRefresh: (delayMs) => workStore.scheduleRefresh(delayMs),
    scheduleMissionsRefresh: () => goalOverview.scheduleRefresh(),
    scheduleGoalRefresh: () => goalOverview.scheduleRefresh(),
    selectTab,
    selectDesk,
    focusGoal: id => goalOverview.focusGoal(id),
    taskMode: () => goalOverview.getMode(),
    runAction,
    handleLiveActivity: (ev) => workStore.applyLiveActivity(ev),
    selectedSlug: () => workStore.getSelectedSlug(),
  };
}

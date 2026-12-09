import { ICONS } from './icons.js';
import { escapeHtml, renderMarkdown } from './markdown.js';

const WORK_STATUS_LABELS = { active: '进行中', paused: '已暂停', done: '已完成', archived: '已归档' };
const WORK_STATUS_CLS = { active: 'badge-ok', paused: 'badge-warn', done: 'badge-ok', archived: '' };
const AUTONOMY_LABELS = { full: '全自主', draft: '仅存草稿', manual: '手动' };
const PHASE_LABELS = { ready: '就绪', running: '自主执行中', waiting_event: '监听待命中', waiting_user: '待你拍板', circuit_open: '已熔断暂停', done: '已结束' };
const PHASE_CLS = { running: 'badge-ok work-phase-running', waiting_event: '', waiting_user: 'badge-warn', circuit_open: 'badge-warn', ready: '', done: '' };
const RUN_STATUS_LABELS = { queued: '排队中', running: '执行中', waiting_approval: '等待确认', needs_human_check: '需人工确认', done: '已完成', failed: '执行失败', cancelled: '已取消' };
const ACTIVE_RUN_SET = new Set(['queued', 'running', 'waiting_approval', 'needs_human_check']);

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

export function initWorkView({ api, showToast, openPreview, openWorkInChat, openPlanPromptInChat, onAfterMemoryChange }) {
  let latestWorkstreams = [];
  let latestTasks = [];
  let activeTab = 'streams';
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
          ${r.receipt?.artifactPath ? `<button type="button" class="btn btn-sm" data-art="${escapeHtml(r.receipt.artifactPath)}">查看结果</button>` : ''}
          ${canCancel ? `<button type="button" class="btn btn-sm btn-danger" data-cancel="${escapeHtml(r.id)}">取消</button>` : ''}
        </div>
      </div>`;
  };

  const renderWorkstreams = () => {
    const activeStreams = latestWorkstreams.filter((w) => w.status === 'active');
    const archivedCount = latestWorkstreams.filter((w) => w.status === 'done' || w.status === 'archived').length;
    $('badge-work').textContent = String(activeStreams.length);
    $('badge-work').classList.toggle('hidden', activeStreams.length === 0);
    $('count-work-streams').textContent = String(latestWorkstreams.filter((w) => w.status !== 'archived').length);

    $('work-streams-toolbar').classList.toggle('hidden', latestWorkstreams.length === 0 && archivedCount === 0);
    $('work-streams-summary').textContent = `进行中 ${activeStreams.length} 项 · 共 ${latestWorkstreams.length} 项工作档案`;
    $('chk-show-archived').closest('label').classList.toggle('hidden', archivedCount === 0);

    const visible = showArchived ? latestWorkstreams : latestWorkstreams.filter((w) => w.status === 'active' || w.status === 'paused');
    const box = $('workstreams-list');
    if (visible.length === 0) {
      box.innerHTML = `
        <div class="card work-empty">
          <h3>还没有激活中的长期工作</h3>
          <p class="muted">把需要跨天持续推进的事（如 CSDN 专栏运营、开源项目维护、专题研究）建成长期工作档案，Kith 会把计划、产出物和巡检节奏稳定沉淀在这里。</p>
          <div class="row-actions">
            <button type="button" class="btn btn-primary" id="btn-empty-new-work">+ 新建第一项长期工作</button>
            <button type="button" class="btn" id="btn-empty-plan-chat">让 Kith 帮我规划</button>
          </div>
        </div>`;
      $('btn-empty-new-work')?.addEventListener('click', () => openWorkDialog());
      $('btn-empty-plan-chat')?.addEventListener('click', () => openPlanPromptInChat());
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
            <button type="button" class="btn btn-sm btn-primary" data-ws-trigger="${escapeHtml(ws.slug)}" ${isRunning ? 'disabled' : ''}>${isRunning ? '自主执行中...' : '立即跑一轮'}</button>
            <button type="button" class="btn btn-sm" data-ws-continue="${escapeHtml(ws.slug)}">在对话中介入</button>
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
  };

  const bindWorkstreamActions = (root) => {
    bindRunRowActions(root);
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

  return { refresh, selectTab };
}

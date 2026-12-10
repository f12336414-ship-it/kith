import { escapeHtml, renderMarkdown } from './markdown.js';

const RUN_STATUS_LABELS = {
  queued: '排队中', running: '工位执行中', waiting_approval: '等待确认',
  needs_human_check: '需人工确认', done: '已完成', failed: '执行失败', cancelled: '已取消',
};
const KIND_ICON = { monitor: '👀', trigger: '⚡', tool: '🔧', task_status: '📌', receipt: '📬', chat: '💬' };

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(Date.parse(iso));
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function formatTraceStep(ev) {
  const at = ev.at ? `<span class="field-hint">${escapeHtml(fmtTime(ev.at))}</span>` : '';
  if (ev.step === 'tool') {
    return `<div class="trace-step-row"><span class="trace-step-tag">🔧 工具</span><div class="trace-step-body"><strong>${escapeHtml(String(ev.title || 'tool'))}</strong> <span class="badge-pill">${escapeHtml(String(ev.status || ''))}</span></div>${at}</div>`;
  }
  if (ev.step === 'thought') {
    return `<div class="trace-step-row"><span class="trace-step-tag">💭 思考</span><div class="trace-step-body">${escapeHtml(String(ev.detail || ''))}</div>${at}</div>`;
  }
  if (ev.step === 'effort') {
    return `<div class="trace-step-row"><span class="trace-step-tag">⚙ 档位</span><div class="trace-step-body">${escapeHtml(String(ev.tier || ''))}${ev.model ? ` · ${escapeHtml(String(ev.model))}` : ''}${ev.reason ? ` (${escapeHtml(String(ev.reason))})` : ''}</div>${at}</div>`;
  }
  if (ev.step === 'acp_done') {
    return `<div class="trace-step-row"><span class="trace-step-tag">✅ 完成</span><div class="trace-step-body">调用工具 ${Number(ev.toolCalls || 0)} 次 · ${escapeHtml(String(ev.stopReason || 'end_turn'))}</div>${at}</div>`;
  }
  if (ev.step === 'error') {
    return `<div class="trace-step-row trace-step-err"><span class="trace-step-tag">❌ 异常</span><div class="trace-step-body">${escapeHtml(String(ev.error || ''))}</div>${at}</div>`;
  }
  if (ev.step === 'permission_auto_approved') {
    return `<div class="trace-step-row"><span class="trace-step-tag">✓ 放行</span><div class="trace-step-body">${escapeHtml(String(ev.toolName || 'tool'))}${ev.kind ? ` (${escapeHtml(String(ev.kind))})` : ''}</div>${at}</div>`;
  }
  if (ev.step === 'permission_auto_denied') {
    return `<div class="trace-step-row"><span class="trace-step-tag">⛔ 拦截</span><div class="trace-step-body">${escapeHtml(String(ev.toolName || 'tool'))}${ev.reason ? ` · ${escapeHtml(String(ev.reason))}` : ''}</div>${at}</div>`;
  }
  if (ev.step === 'approval_paused' || ev.step === 'approval_resolved') {
    const label = ev.step === 'approval_paused' ? '⏸ 待审' : '✔ 审批';
    const text = ev.title || ev.toolName || ev.decision || '';
    return `<div class="trace-step-row"><span class="trace-step-tag">${label}</span><div class="trace-step-body">${escapeHtml(String(text))}</div>${at}</div>`;
  }
  if (ev.step === 'start') {
    const keys = Array.isArray(ev.resourceKeys) && ev.resourceKeys.length ? ev.resourceKeys.join(', ') : '无锁冲突';
    return `<div class="trace-step-row"><span class="trace-step-tag">▶ 启动</span><div class="trace-step-body">${escapeHtml(keys)}</div>${at}</div>`;
  }
  return `<div class="trace-step-row"><span class="trace-step-tag">• ${escapeHtml(String(ev.step || 'step'))}</span><div class="trace-step-body">${escapeHtml(JSON.stringify(ev))}</div>${at}</div>`;
}

export function initWorkDetailDrawer({ dialog, api, showToast, openPreview, openWorkInChat, wireLightDismissFallback }) {
  let currentSlug = null;
  let currentTab = 'activity';
  let latestDetail = null;
  const traceCache = new Map();

  wireLightDismissFallback?.(dialog);
  dialog.addEventListener('close', () => { dialog.returnValue = ''; });

  const bodyEl = () => document.getElementById('work-detail-body');
  const titleEl = () => document.getElementById('work-detail-title');
  const subEl = () => document.getElementById('work-detail-sub');
  const chatForm = () => document.getElementById('work-detail-chat-form');

  const syncTabsUi = () => {
    dialog.querySelectorAll('[data-drawer-tab]').forEach((btn) => {
      const active = btn.dataset.drawerTab === currentTab;
      btn.setAttribute('aria-selected', String(active));
    });
    const form = chatForm();
    if (form) form.classList.toggle('hidden', currentTab !== 'chat');
  };

  const renderActivity = (detail) => {
    const mon = detail.lastMonitor
      ? `<div class="work-kv"><strong>最近一次盯哨巡检：${escapeHtml(detail.lastMonitor.summary)}</strong><span class="field-hint">${escapeHtml(detail.lastMonitor.detail || '')} · ${escapeHtml(fmtTime(detail.lastMonitor.at))}</span></div>`
      : '';
    if (!detail.activity?.length) {
      return `${mon}<p class="muted small">当前还没有记录到该工位的实时动态；触发跑一轮、巡检或发起作业聊天后会立即显示在这里。</p>`;
    }
    const items = detail.activity.map((a) => `
      <div class="activity-item status-${escapeHtml(a.status || 'ok')}">
        <span class="activity-dot" aria-hidden="true">${KIND_ICON[a.kind] || '•'}</span>
        <div class="activity-content">
          <div class="activity-head">
            <span class="activity-summary">${escapeHtml(a.summary)}</span>
            <span class="field-hint">${escapeHtml(fmtTime(a.at))}</span>
          </div>
          ${a.detail ? `<div class="field-hint">${escapeHtml(a.detail)}</div>` : ''}
          ${a.taskId ? `<div class="row-actions"><button type="button" class="btn btn-sm" data-jump-trace="${escapeHtml(a.taskId)}">查看执行步骤</button></div>` : ''}
        </div>
      </div>`).join('');
    return `${mon}<div class="activity-timeline">${items}</div>`;
  };

  const renderChat = (detail) => {
    const msgs = detail.chatMessages || [];
    const summaryHtml = detail.scopeSummary
      ? `<details class="work-details"><summary>较早对话压缩摘要 (${escapeHtml(fmtTime(detail.scopeSummaryUpdatedAt))})</summary><div class="work-details-body"><pre class="trace-raw">${escapeHtml(detail.scopeSummary)}</pre></div></details>`
      : '';
    if (!msgs.length) {
      return `${summaryHtml}<p class="muted small">该作业下还没有专属聊天记录。你可以直接在下方输入框提问或下达指令，全部记录会归档在此工位下。</p>`;
    }
    const listHtml = msgs.map((m) => {
      const roleLabel = m.role === 'user' ? '老板' : m.role === 'assistant' ? '打工人回复' : '工位回执';
      const body = m.role === 'assistant' ? `<div class="md-body">${renderMarkdown(m.content)}</div>` : `<div>${escapeHtml(m.content)}</div>`;
      const artBtn = m.artifactPath ? `<button type="button" class="btn btn-sm" data-drawer-art="${escapeHtml(m.artifactPath)}">查看完整附件</button>` : '';
      return `
        <div class="drawer-chat-msg role-${escapeHtml(m.role)}">
          <div class="drawer-chat-meta"><strong>${roleLabel}</strong><span>${escapeHtml(fmtTime(m.createdAt))}</span></div>
          ${body}
          ${artBtn ? `<div class="row-actions">${artBtn}</div>` : ''}
        </div>`;
    }).join('');
    return `${summaryHtml}<div class="drawer-chat-list">${listHtml}</div>`;
  };

  const renderRuns = (detail) => {
    const runs = detail.workstream?.recentRuns || [];
    if (!runs.length) return '<p class="muted small">该作业暂未触发过后台执行记录。</p>';
    return `<div class="stack-list">${runs.map((r) => {
      const trace = traceCache.get(r.id);
      const badgeCls = r.status === 'done' ? 'badge-ok' : (r.status === 'failed' || r.status === 'waiting_approval' || r.status === 'needs_human_check' ? 'badge-warn' : '');
      const traceHtml = trace
        ? `<div class="trace-step-list">${trace.checkpoint ? `<div class="field-hint">当前检查点: ${escapeHtml(trace.checkpoint.detail || trace.checkpoint.stage || '')}</div>` : ''}${trace.traceEvents.length ? trace.traceEvents.map(formatTraceStep).join('') : '<p class="muted small">暂无更细工具步骤记录。</p>'}</div>`
        : '';
      return `
        <div class="card work-run-detail-card">
          <div class="work-run-row">
            <div class="work-run-main">
              <div class="work-run-head">
                <strong>${escapeHtml(r.title)}</strong>
                <span class="badge-pill ${badgeCls}">${RUN_STATUS_LABELS[r.status] || r.status}</span>
              </div>
              ${r.receipt?.summary ? `<div class="muted small">${escapeHtml(r.receipt.summary)}</div>` : ''}
              <span class="field-hint">${escapeHtml(r.id)} · ${escapeHtml(fmtTime(r.updatedAt))}</span>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-sm" data-expand-trace="${escapeHtml(r.id)}">${trace ? '收起步骤' : '展开执行步骤'}</button>
              ${r.receipt?.artifactPath ? `<button type="button" class="btn btn-sm" data-drawer-art="${escapeHtml(r.receipt.artifactPath)}">查看结果</button>` : ''}
            </div>
          </div>
          ${traceHtml}
        </div>`;
    }).join('')}</div>`;
  };

  const renderPlan = (detail) => {
    const ws = detail.workstream;
    const skills = ws.skills?.length ? `<div class="work-artifacts">${ws.skills.map((s) => `<button type="button" class="artifact-chip" data-drawer-skill="${escapeHtml(s.id)}">SOP: ${escapeHtml(s.name)}</button>`).join('')}</div>` : '';
    const arts = ws.artifacts?.length ? `<div class="work-artifacts">${ws.artifacts.map((a) => `<button type="button" class="artifact-chip" data-drawer-art="${escapeHtml(a.relPath)}" data-drawer-kind="${escapeHtml(a.kind)}" data-drawer-name="${escapeHtml(a.name)}">${a.kind === 'image' ? '🖼' : '📄'} ${escapeHtml(a.name)}</button>`).join('')}</div>` : '';
    return `${skills}${arts}<div class="work-plan-md md-body">${renderMarkdown(ws.rawContent || '')}</div>`;
  };

  const renderBody = () => {
    if (!latestDetail) return;
    syncTabsUi();
    const ws = latestDetail.workstream;
    titleEl().textContent = ws.title;
    subEl().textContent = `工位 ${ws.slug} · 聊天 ${(latestDetail.chatMessages || []).length} 条 · 动态 ${(latestDetail.activity || []).length} 条`;
    const body = bodyEl();
    if (currentTab === 'activity') body.innerHTML = renderActivity(latestDetail);
    else if (currentTab === 'chat') body.innerHTML = renderChat(latestDetail);
    else if (currentTab === 'runs') body.innerHTML = renderRuns(latestDetail);
    else body.innerHTML = renderPlan(latestDetail);

    body.querySelectorAll('[data-jump-trace]').forEach((b) => b.addEventListener('click', async () => {
      currentTab = 'runs';
      await toggleTrace(b.dataset.jumpTrace, true);
    }));
    body.querySelectorAll('[data-expand-trace]').forEach((b) => b.addEventListener('click', () => toggleTrace(b.dataset.expandTrace)));
    body.querySelectorAll('[data-drawer-art]').forEach((b) => b.addEventListener('click', async () => {
      const rel = b.dataset.drawerArt;
      const name = b.dataset.drawerName || rel;
      if (b.dataset.drawerKind === 'image') return openPreview(name, `/api/artifacts?path=${encodeURIComponent(rel)}&raw=1`, 'image');
      const d = await api(`/api/artifacts?path=${encodeURIComponent(rel)}`);
      openPreview(name, d.content, rel.endsWith('.md') ? 'markdown' : 'text');
    }));
    body.querySelectorAll('[data-drawer-skill]').forEach((b) => b.addEventListener('click', async () => {
      const { skill } = await api(`/api/skills?id=${encodeURIComponent(b.dataset.drawerSkill)}`);
      openPreview(`SOP 技能：${skill.name}`, skill.content, 'markdown');
    }));
  };

  async function toggleTrace(taskId, forceOpen = false) {
    if (traceCache.has(taskId) && !forceOpen) {
      traceCache.delete(taskId);
      renderBody();
      return;
    }
    const { trace } = await api(`/api/tasks/${encodeURIComponent(taskId)}/trace`);
    traceCache.set(taskId, trace);
    renderBody();
  }

  async function load(slug) {
    const { detail } = await api(`/api/workstreams/${encodeURIComponent(slug)}/detail`);
    latestDetail = detail;
    renderBody();
  }

  dialog.querySelectorAll('[data-drawer-tab]').forEach((btn) => btn.addEventListener('click', () => {
    currentTab = btn.dataset.drawerTab;
    renderBody();
  }));
  document.getElementById('btn-close-work-detail')?.addEventListener('click', () => dialog.close());
  document.getElementById('btn-work-detail-refresh')?.addEventListener('click', () => { if (currentSlug) void load(currentSlug); });
  document.getElementById('btn-work-detail-chat')?.addEventListener('click', () => {
    if (latestDetail?.workstream) {
      dialog.close();
      openWorkInChat?.(latestDetail.workstream);
    }
  });
  chatForm()?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!currentSlug) return;
    const inp = document.getElementById('work-detail-chat-input');
    const text = inp.value.trim();
    if (!text) return;
    inp.value = '';
    await api('/api/chat/send', { method: 'POST', body: JSON.stringify({ text, scopeId: `ws:${currentSlug}` }) });
    showToast('已发送到该作业工位对话，回复后自动刷新');
    setTimeout(() => { if (dialog.open && currentSlug) void load(currentSlug); }, 800);
  });

  return {
    async open(slug, tab = 'activity') {
      currentSlug = slug;
      currentTab = tab;
      traceCache.clear();
      if (!dialog.open) dialog.showModal();
      await load(slug);
    },
    isOpenFor: (slug) => dialog.open && currentSlug === slug,
    onActivityEvent(ev) {
      if (!dialog.open || !latestDetail || ev.slug !== currentSlug) return;
      latestDetail.activity = [ev.item, ...(latestDetail.activity || [])].slice(0, 50);
      if (ev.item.kind === 'monitor') latestDetail.lastMonitor = ev.item;
      if (currentTab === 'activity') renderBody();
    },
    refreshIfOpen(slug) {
      if (dialog.open && currentSlug && (!slug || slug === currentSlug)) void load(currentSlug);
    },
  };
}

import { modelExecutionLabel } from './model-execution.js';
import { createWorkChat, renderWorkMessage, workChatText } from './work-chat.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { classifyWorkerMood } from './office-desk-scene.js';

const RUN_STATUS_LABELS = {
  queued: '排队中', running: '工位执行中', waiting_approval: '等待确认',
  needs_human_check: '需人工确认', done: '已完成', failed: '执行失败', cancelled: '已取消',
};
const MOOD_META = {
  working: { label: '干活中', cls: 'badge-mood-working' },
  slacking: { label: '摸鱼中', cls: 'badge-mood-slacking' },
  sick: { label: '生病了', cls: 'badge-mood-sick' },
};
const cleanText = (s) => String(s || '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim();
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
    const label = ev.decision === 'redirect' ? '换方案' : '拦截';
    return `<div class="trace-step-row"><span class="trace-step-tag">${label}</span><div class="trace-step-body">${escapeHtml(String(ev.toolName || 'tool'))}${ev.reason ? ` · ${escapeHtml(String(ev.reason))}` : ''}</div>${at}</div>`;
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

export function initWorkInspectorPane({ root, api, showToast, openPreview, openWorkInChat, onTrigger, onEdit, onTogglePause, onToggleArchive }) {
  let currentSlug = null;
  let currentTab = 'activity';
  let latestDetail = null;
  const traceCache = new Map();
  let loadVersion = 0;
  const panel = document.createElement('div');
  panel.className = 'inspector-content';
  root.replaceChildren(panel);
  const chat = createWorkChat({
    api, showToast, render: () => { if (currentTab === 'chat' && latestDetail) render(); },
    refresh: slug => slug === currentSlug && load(slug),
  });

  const renderEmpty = () => {
    chat.syncForm(root, null);
    panel.innerHTML = '<div class="inspector-empty"><strong>👈 选中左侧任意打工人</strong><p class="muted small">右侧会常驻展示 TA 的实时动态、专属聊天记录、执行步骤与产出物。</p></div>';
  };

  const renderActivity = (detail) => {
    const mon = detail.lastMonitor
      ? `<div class="work-kv"><strong>最近盯哨巡检：${escapeHtml(detail.lastMonitor.summary)}</strong><span class="field-hint">${escapeHtml(detail.lastMonitor.detail || '')} · ${escapeHtml(fmtTime(detail.lastMonitor.at))}</span></div>`
      : '';
    if (!detail.activity?.length) {
      return `${mon}<p class="muted small">当前还没有记录到该工位的实时动态；触发跑一轮、巡检或发起对话后会立刻显示。</p>`;
    }
    const items = detail.activity.map((a) => `
      <div class="activity-item status-${escapeHtml(a.status || 'ok')}">
        <span class="activity-dot" aria-hidden="true">${KIND_ICON[a.kind] || '•'}</span>
        <div class="activity-content">
          <div class="activity-head">
            <span class="activity-summary">${escapeHtml(cleanText(a.summary))}</span>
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
    const pending = chat.pendingHtml(currentSlug, msgs);
    if (!msgs.length && !pending) {
      return `${summaryHtml}<p class="muted small">这个打工人还没和你在工位单独聊过。直接在下方发一句消息，以后都会存在这里。</p>`;
    }
    const listHtml = msgs.map(m => renderWorkMessage(m, fmtTime(m.createdAt))).join('');
    return `${summaryHtml}<div class="drawer-chat-list">${listHtml}${pending}</div>`;
  };

  const renderRuns = (detail) => {
    const runs = detail.workstream?.recentRuns || [];
    if (!runs.length) return '<p class="muted small">该打工人暂未触发过后台任务。</p>';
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
    const arts = ws.artifacts?.length ? `<div class="work-artifacts">${ws.artifacts.map((a) => `<button type="button" class="artifact-chip" data-insp-art="${escapeHtml(a.relPath)}" data-insp-kind="${escapeHtml(a.kind)}" data-insp-name="${escapeHtml(a.name)}">${a.kind === 'image' ? '🖼' : '📄'} ${escapeHtml(a.name)}</button>`).join('')}</div>` : '';
    return `${skills}${arts}<div class="work-plan-md md-body">${renderMarkdown(ws.rawContent || '')}</div>`;
  };

  const render = () => {
    if (!latestDetail) return renderEmpty();
    const ws = latestDetail.workstream;
    const mood = classifyWorkerMood(ws);
    const moodMeta = MOOD_META[mood];
    const isRunning = ws.phase === 'running';
    const tabHtml = currentTab === 'activity'
      ? renderActivity(latestDetail)
      : currentTab === 'chat'
        ? renderChat(latestDetail)
        : currentTab === 'runs'
          ? renderRuns(latestDetail)
          : renderPlan(latestDetail);

    const prev = panel.querySelector('.inspector-body[data-chat]');
    const scrollTop = prev?.scrollTop ?? 0;
    const follow = !prev || prev.scrollHeight - prev.clientHeight - scrollTop < 32;
    panel.innerHTML = `
      <div class="inspector-head">
        <div class="inspector-title-wrap">
          <div class="work-title-row">
            <h3>${escapeHtml(ws.title)}</h3>
            <span class="badge-pill ${moodMeta.cls}">${moodMeta.label}</span>
          </div>
          <div class="muted small">工位 ${escapeHtml(ws.slug)} · 聊天 ${(latestDetail.chatMessages || []).length} 条 · 动态 ${(latestDetail.activity || []).length} 条</div>
        </div>
        <div class="row-actions inspector-actions">
          <button type="button" class="btn btn-sm btn-primary" data-insp-trigger ${isRunning ? 'disabled' : ''}>${isRunning ? '赶工中...' : '立即跑一轮'}</button>
          <button type="button" class="btn btn-sm" data-insp-main-chat>去主对话</button>
          <button type="button" class="btn btn-sm" data-model-scope="${escapeHtml(ws.slug)}">分配模型</button>
          <button type="button" class="btn btn-sm" data-insp-edit>编辑</button>
          <button type="button" class="btn btn-sm" data-insp-pause>${ws.status === 'paused' ? '恢复' : '暂停'}</button>
          <button type="button" class="btn btn-sm" data-insp-archive>${ws.status === 'archived' ? '取消归档' : '归档'}</button>
          <button type="button" class="btn btn-sm" data-insp-refresh>刷新</button>
        </div>
      </div>
      ${ws.nextWakeup ? `<div class="work-wait-banner inspector-banner"><strong>下次唤醒</strong><time>${escapeHtml(new Date(ws.nextWakeup.wakeAtIso).toLocaleString())}</time></div>` : ''}
      ${ws.waitReason ? `<div class="work-wait-banner inspector-banner"><strong>当前状态 (${escapeHtml(ws.waitFor || ws.phase)})：</strong><span>${escapeHtml(ws.waitReason)}</span></div>` : ''}
      <div class="work-tablist drawer-tablist" role="tablist" aria-label="选中打工人详情标签">
        <button type="button" role="tab" class="work-tab" data-insp-tab="activity" aria-selected="${currentTab === 'activity'}">实时动态</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="chat" aria-selected="${currentTab === 'chat'}">作业聊天 (${(latestDetail.chatMessages || []).length})</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="runs" aria-selected="${currentTab === 'runs'}">执行步骤 (${(ws.recentRuns || []).length})</button>
        <button type="button" role="tab" class="work-tab" data-insp-tab="plan" aria-selected="${currentTab === 'plan'}">计划与产出</button>
      </div>
      <div class="inspector-body" ${currentTab === 'chat' ? 'data-chat' : ''}>${tabHtml}</div>`;
    chat.syncForm(root, currentTab === 'chat' ? ws : null, latestDetail.chatMessages || []);
    const body = panel.querySelector('[data-chat]');
    if (body) body.scrollTop = follow ? body.scrollHeight : scrollTop;

    root.querySelectorAll('[data-insp-tab]').forEach((b) => b.addEventListener('click', () => {
      currentTab = b.dataset.inspTab;
      render();
    }));
    root.querySelector('[data-insp-refresh]')?.addEventListener('click', () => { if (currentSlug) void load(currentSlug); });
    root.querySelector('[data-insp-main-chat]')?.addEventListener('click', () => openWorkInChat?.(ws));
    root.querySelector('[data-insp-trigger]')?.addEventListener('click', () => onTrigger?.(ws));
    root.querySelector('[data-insp-edit]')?.addEventListener('click', () => onEdit?.(ws));
    root.querySelector('[data-insp-pause]')?.addEventListener('click', () => onTogglePause?.(ws));
    root.querySelector('[data-insp-archive]')?.addEventListener('click', () => onToggleArchive?.(ws));

    root.querySelectorAll('[data-jump-trace]').forEach((b) => b.addEventListener('click', async () => {
      currentTab = 'runs';
      await toggleTrace(b.dataset.jumpTrace, true);
    }));
    root.querySelectorAll('[data-expand-trace]').forEach((b) => b.addEventListener('click', () => toggleTrace(b.dataset.expandTrace)));
    root.querySelectorAll('[data-insp-art]').forEach((b) => b.addEventListener('click', async () => {
      const rel = b.dataset.inspArt;
      const name = b.dataset.inspName || rel;
      if (b.dataset.inspKind === 'image') return openPreview(name, `/api/artifacts?path=${encodeURIComponent(rel)}&raw=1`, 'image');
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
    if (traceCache.has(taskId) && !forceOpen) {
      traceCache.delete(taskId);
      return render();
    }
    const { trace } = await api(`/api/tasks/${encodeURIComponent(taskId)}/trace`);
    traceCache.set(taskId, trace);
    render();
  }

  async function load(slug) {
    const version = ++loadVersion;
    const { detail } = await api(`/api/workstreams/${encodeURIComponent(slug)}/detail`);
    if (currentSlug !== slug || loadVersion !== version) return;
    latestDetail = detail;
    render();
  }

  renderEmpty();

  return {
    getSelectedSlug: () => currentSlug,
    async select(slug, tab = null) {
      const changed = currentSlug !== slug;
      currentSlug = slug;
      if (tab) currentTab = tab;
      if (changed) {
        traceCache.clear();
        latestDetail = null;
        chat.syncForm(root, null);
        panel.innerHTML = '<div class="inspector-empty" role="status">正在加载工位…</div>';
      }
      if (!slug) { latestDetail = null; return renderEmpty(); }
      await load(slug);
    },
    clear() {
      currentSlug = null;
      latestDetail = null;
      renderEmpty();
    },
    onActivityEvent(ev) {
      if (!latestDetail || ev.slug !== currentSlug) return;
      latestDetail.activity = [ev.item, ...(latestDetail.activity || [])].slice(0, 50);
      if (ev.item.kind === 'monitor') latestDetail.lastMonitor = ev.item;
      if (currentTab === 'activity') render();
    },
    refreshIfSelected(slug) {
      if (currentSlug && (!slug || slug === currentSlug)) void load(currentSlug);
    },
  };
}

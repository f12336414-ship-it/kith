import { ICONS } from './icons.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { initSettingsModal } from './settings-ui.js';

const STATUS_LABELS = { queued: '排队中', running: '执行中', waiting_approval: '等待确认', needs_human_check: '需人工确认', done: '已完成', failed: '执行失败', cancelled: '已取消' };
const ENGINE_LABELS = { 'acp:agy': 'Antigravity CLI', 'acp:gemini': 'Gemini CLI', 'acp:codex': 'Codex CLI', 'acp:claude': 'Claude CLI' };

const $ = (id) => document.getElementById(id);
const activeBubbles = new Map();
let memSnapshot = { core: '', inbox: '', projects: [] };
let activeMemDoc = 'core';

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toast-region').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function wireLightDismissFallback(dialog) {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside = rect.top <= event.clientY && event.clientY <= rect.top + rect.height && rect.left <= event.clientX && event.clientX <= rect.left + rect.width;
    if (!inside) dialog.close();
  });
}

async function api(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function hydrateIcons() {
  $('brand-logo').innerHTML = ICONS.logo;
  $('welcome-logo').innerHTML = ICONS.logo;
  $('btn-send').innerHTML = ICONS.send;
  $('btn-open-drawer').innerHTML = ICONS.menu;
  $('btn-close-drawer').innerHTML = ICONS.close;
  $('btn-close-settings').innerHTML = ICONS.close;
  $('btn-close-preview').innerHTML = ICONS.close;
  document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = ICONS[el.dataset.icon] || ''; });
}

function switchView(name) {
  document.querySelectorAll('.nav-item, .view').forEach((el) => el.classList.remove('active'));
  document.querySelector(`.nav-item[data-view="${name}"]`)?.classList.add('active');
  $(`view-${name}`)?.classList.add('active');
  $('sidebar').classList.remove('open');
  $('drawer-backdrop').classList.remove('open');
}

function openPreview(title, text) {
  $('preview-title').textContent = title;
  $('preview-body').textContent = text;
  $('preview-dialog').showModal();
}

function updateWelcomeVisibility() {
  $('chat-welcome').classList.toggle('hidden', $('chat-log').children.length > 0);
}

function appendBubble(role, text, id) {
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  if (role === 'assistant') {
    el.innerHTML = `<details class="trace-details hidden"><summary class="trace-summary"><span>思考链路与执行路线</span><span class="trace-meta"></span></summary><div class="route-steps"></div><div class="trace-log"></div><div class="trace-foot hidden"></div></details><div class="md-body">${renderMarkdown(text)}</div>`;
  } else {
    el.textContent = text;
  }
  $('chat-log').appendChild(el);
  updateWelcomeVisibility();
  $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
  const entry = { el, raw: text, routes: new Map() };
  if (id) activeBubbles.set(id, entry);
  return el;
}

function ensureAssistantBubble(messageId) {
  if (messageId && activeBubbles.has(messageId)) return activeBubbles.get(messageId);
  if (messageId) {
    appendBubble('assistant', '', messageId);
    return activeBubbles.get(messageId);
  }
  return [...activeBubbles.values()].pop();
}

function renderRouteSteps(entry) {
  const box = entry?.el.querySelector('.route-steps');
  if (!box) return;
  box.innerHTML = [...entry.routes.values()].map((r) => {
    const dur = r.durationMs !== undefined ? ` ${r.durationMs}ms` : '';
    const tip = r.detail ? ` · ${escapeHtml(r.detail)}` : '';
    const cls = r.status === 'running' ? 'running' : r.status === 'error' ? 'err' : 'done';
    return `<span class="route-chip ${cls}" title="${escapeHtml(r.detail || r.label)}"><strong>${escapeHtml(r.label)}</strong>${dur}${tip}</span>`;
  }).join('');
}

async function refreshStatus() {
  const [{ status, usage }, settingsRes] = await Promise.all([api('/api/usage'), api('/api/settings')]);
  const label = ENGINE_LABELS[status.engine] || status.engine;
  const authStatus = settingsRes.authStatus;
  const authBadge = authStatus ? (authStatus.authorized ? ' · 已授权' : ' · 待授权') : '';
  $('engine-label').textContent = `${label}${authBadge}`;
  $('btn-composer-engine').textContent = `引擎: ${label}`;
  $('status-dot').classList.toggle('busy', Boolean(status.busy));
  $('status-text').textContent = status.busy ? '思考中...' : '已就绪';
  $('btn-stop').classList.toggle('hidden', !status.busy);

  const authBanner = $('auth-banner');
  if (authBanner && authStatus) {
    if (authStatus.authorized) {
      authBanner.classList.add('hidden');
      authBanner.innerHTML = '';
    } else {
      authBanner.classList.remove('hidden');
      authBanner.innerHTML = `
        <div class="auth-banner-text">
          <strong>${ICONS.alert} 尚未完成模型授权</strong>
          <span>${escapeHtml(authStatus.actionHint || authStatus.summary)}</span>
        </div>
        <button type="button" class="btn btn-sm btn-primary" id="btn-banner-auth">立即授权</button>
      `;
      $('btn-banner-auth')?.addEventListener('click', openSettings);
    }
  }

  const durSec = ((usage.totalDurationMs || 0) / 1000).toFixed(1);
  $('usage-cards').innerHTML = [
    { label: '累计对话与任务', val: usage.totalCalls || 0 },
    { label: '工具调用次数', val: usage.totalToolCalls || 0 },
    { label: 'Token 消耗 (API)', val: (usage.totalInputTokens || 0) + (usage.totalOutputTokens || 0) },
    { label: '累计运行耗时', val: `${durSec}s` },
  ].map((c) => `<div class="stat-card"><span>${c.label}</span><strong>${c.val}</strong></div>`).join('');
}

async function refreshApprovals() {
  const { approvals } = await api('/api/approvals');
  const bar = $('approvals-bar');
  bar.classList.toggle('hidden', approvals.length === 0);
  bar.innerHTML = approvals.map((a) => `
    <div class="approval-item">
      <span><strong>需要你的确认：</strong>任务 ${escapeHtml(a.taskId)} 申请执行「${escapeHtml(a.title)}」</span>
      <div class="row-actions">
        <button type="button" class="btn btn-sm btn-primary" data-ok="${escapeHtml(a.id)}">同意执行</button>
        <button type="button" class="btn btn-sm btn-danger" data-no="${escapeHtml(a.id)}">拒绝</button>
      </div>
    </div>
  `).join('');
  bar.querySelectorAll('[data-ok],[data-no]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/approvals/${encodeURIComponent(b.dataset.ok || b.dataset.no)}/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: b.dataset.ok ? 'approved' : 'denied' }),
    });
    showToast(b.dataset.ok ? '已批准继续执行' : '已拒绝该操作');
    await Promise.all([refreshApprovals(), refreshTasks(), refreshStatus()]);
  }));
}

async function refreshHistory() {
  const { messages } = await api('/api/chat/history?limit=40');
  $('chat-log').innerHTML = '';
  for (const m of messages) appendBubble(m.role, m.content, m.id);
  updateWelcomeVisibility();
}

async function refreshTasks() {
  const { tasks } = await api('/api/tasks');
  const activeCount = tasks.filter((t) => ['queued', 'running', 'waiting_approval', 'needs_human_check'].includes(t.status)).length;
  $('badge-tasks').textContent = String(activeCount);
  $('badge-tasks').classList.toggle('hidden', activeCount === 0);

  const list = $('tasks-list');
  list.innerHTML = tasks.length ? '' : '<div class="card"><p class="muted">暂无后台任务。把耗时操作交给我时，它们会出现在这里并行推进。</p></div>';
  for (const t of tasks) {
    const canCancel = ['queued', 'running', 'waiting_approval', 'needs_human_check'].includes(t.status);
    const badgeCls = t.status === 'done' ? 'badge-ok' : (t.status === 'waiting_approval' || t.status === 'failed' ? 'badge-warn' : '');
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="card-head">
        <div><strong>${escapeHtml(t.title)}</strong> <span class="field-hint">(${escapeHtml(t.queueProfile)})</span></div>
        <span class="badge-pill ${badgeCls}">${STATUS_LABELS[t.status] || t.status}</span>
      </div>
      ${t.receipt ? `<div class="muted">${escapeHtml(t.receipt.summary)}</div>` : ''}
      <div class="card-head">
        <span class="field-hint">${escapeHtml(t.id)} · ${escapeHtml(t.kind)}</span>
        <div class="row-actions">
          ${t.receipt?.artifactPath ? `<button type="button" class="btn btn-sm" data-art="${escapeHtml(t.receipt.artifactPath)}">查看完整结果</button>` : ''}
          ${canCancel ? `<button type="button" class="btn btn-sm btn-danger" data-cancel="${escapeHtml(t.id)}">取消任务</button>` : ''}
        </div>
      </div>
    `;
    list.appendChild(card);
  }
  list.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/tasks/${encodeURIComponent(b.dataset.cancel)}/cancel`, { method: 'POST' });
    showToast('任务已取消');
    await refreshTasks();
  }));
  list.querySelectorAll('[data-art]').forEach((b) => b.addEventListener('click', async () => {
    const d = await api(`/api/artifacts?path=${encodeURIComponent(b.dataset.art)}`);
    openPreview(d.path, d.content);
  }));
}

async function refreshMemory() {
  const data = await api('/api/memory');
  memSnapshot = data;
  const docs = [
    { id: 'core', label: '核心共识 (core.md)' },
    { id: 'inbox', label: '灵感草稿箱 (inbox.md)' },
    ...(data.projects || []).map((p) => ({ id: `proj:${p}`, label: `项目: ${p}` })),
  ];
  $('mem-doc-list').innerHTML = docs.map((d) =>
    `<button type="button" class="doc-btn ${activeMemDoc === d.id ? 'active' : ''}" data-doc="${escapeHtml(d.id)}">${escapeHtml(d.label)}</button>`
  ).join('');
  $('mem-doc-list').querySelectorAll('.doc-btn').forEach((b) => b.addEventListener('click', () => {
    activeMemDoc = b.dataset.doc;
    void refreshMemory();
  }));
  await loadSelectedMemoryDoc();

  const lessonsEl = $('lessons-list');
  lessonsEl.innerHTML = data.lessons.length ? '' : '<p class="muted small">暂无沉淀的避坑经验。</p>';
  for (const l of data.lessons) {
    const row = document.createElement('div');
    row.className = 'card';
    row.innerHTML = `<div class="card-head"><strong>[${escapeHtml(l.scope)}] ${escapeHtml(l.summary)}</strong><button type="button" class="btn btn-sm" data-del-lesson="${escapeHtml(l.id)}">移除</button></div><div class="muted small">${escapeHtml(l.detail)} (命中 ${l.hitCount} 次)</div>`;
    lessonsEl.appendChild(row);
  }
  lessonsEl.querySelectorAll('[data-del-lesson]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/lessons/${encodeURIComponent(b.dataset.delLesson)}`, { method: 'DELETE' });
    showToast('已移除该条经验');
    await refreshMemory();
  }));

  $('skills-list').innerHTML = data.skills.length
    ? data.skills.map((s) => `<div class="card"><strong>${escapeHtml(s.name)}</strong><span class="field-hint">${escapeHtml(s.description)}</span></div>`).join('')
    : '<p class="muted small">暂无自定义技能</p>';

  const { history } = await api('/api/memory/history');
  const histEl = $('history-list');
  histEl.innerHTML = history.length ? '' : '<p class="muted small">暂无历史记录</p>';
  for (const h of history.slice(0, 10)) {
    const row = document.createElement('div');
    row.className = 'card';
    row.innerHTML = `<div class="card-head"><span><strong>${escapeHtml(h.hash.slice(0, 7))}</strong> ${escapeHtml(h.message)}</span><div class="row-actions"><button type="button" class="btn btn-sm" data-diff="${escapeHtml(h.hash)}">查看变更</button><button type="button" class="btn btn-sm btn-danger" data-rev="${escapeHtml(h.hash)}">撤回</button></div></div>`;
    histEl.appendChild(row);
  }
  histEl.querySelectorAll('[data-diff]').forEach((b) => b.addEventListener('click', async () => {
    const d = await api(`/api/memory/diff?hash=${encodeURIComponent(b.dataset.diff)}`);
    openPreview(`记忆变更 ${b.dataset.diff.slice(0, 7)}`, d.diff || '(无文本差异)');
  }));
  histEl.querySelectorAll('[data-rev]').forEach((b) => b.addEventListener('click', async () => {
    await api('/api/memory/revert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hash: b.dataset.rev }) });
    showToast('已撤回到选中记忆版本');
    await refreshMemory();
  }));
}

async function loadSelectedMemoryDoc() {
  const ed = $('core-editor');
  if (activeMemDoc === 'core') {
    $('mem-active-title').textContent = '核心共识 (core.md)';
    ed.value = memSnapshot.core || '';
    ed.readOnly = false;
  } else if (activeMemDoc === 'inbox') {
    $('mem-active-title').textContent = '灵感草稿箱 (inbox.md)';
    ed.value = memSnapshot.inbox || '';
    ed.readOnly = true;
  } else if (activeMemDoc.startsWith('proj:')) {
    const name = activeMemDoc.slice(5);
    $('mem-active-title').textContent = `项目笔记 (${name})`;
    ed.value = (await api(`/api/memory/projects?name=${encodeURIComponent(name)}`)).content || '';
    ed.readOnly = false;
  }
  $('btn-save-core').classList.toggle('hidden', ed.readOnly);
}

async function refreshOps() {
  const [{ items }, { runs }] = await Promise.all([api('/api/proactive'), api('/api/evolution')]);
  const proEl = $('proactive-list');
  proEl.innerHTML = items.length ? '' : '<p class="muted small">目前安静待命中（仅在真正发现风险、灵感或到期事项时提醒）。</p>';
  for (const p of items.slice(0, 10)) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<div class="card-head"><strong>${escapeHtml(p.title)}</strong><span class="badge-pill">${escapeHtml(p.status)}</span></div><div class="muted">${escapeHtml(p.body)}</div>` +
      (p.status === 'delivered' ? `<div class="row-actions"><button type="button" class="btn btn-sm" data-ack="${escapeHtml(p.topicKey)}">有帮助</button><button type="button" class="btn btn-sm" data-ign="${escapeHtml(p.topicKey)}">减少提醒</button></div>` : '');
    proEl.appendChild(card);
  }
  proEl.querySelectorAll('[data-ack],[data-ign]').forEach((b) => b.addEventListener('click', async () => {
    await api('/api/proactive/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topicKey: b.dataset.ack || b.dataset.ign, outcome: b.dataset.ack ? 'acked' : 'ignored' }) });
    showToast('已记录你的偏好反馈');
    await refreshOps();
  }));

  const evoEl = $('evolution-list');
  evoEl.innerHTML = runs.length ? '' : '<p class="muted small">暂无自我升级记录。</p>';
  for (const r of runs.slice(0, 8)) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<div class="card-head"><strong>[${escapeHtml(r.tier)}] ${escapeHtml(r.summary)}</strong><span class="badge-pill">${escapeHtml(r.status)}</span></div>` +
      (r.status === 'waiting_approval' ? `<div class="row-actions"><button type="button" class="btn btn-sm btn-primary" data-evo-ok="${escapeHtml(r.id)}">批准合并升级</button><button type="button" class="btn btn-sm btn-danger" data-evo-no="${escapeHtml(r.id)}">拒绝</button></div>` : '');
    evoEl.appendChild(card);
  }
  evoEl.querySelectorAll('[data-evo-ok],[data-evo-no]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/evolution/${encodeURIComponent(b.dataset.evoOk || b.dataset.evoNo)}/${b.dataset.evoOk ? 'approve' : 'reject'}`, { method: 'POST' });
    await refreshOps();
  }));
}

hydrateIcons();
wireLightDismissFallback($('settings-dialog'));
wireLightDismissFallback($('preview-dialog'));
const settingsModal = initSettingsModal(api, refreshStatus, showToast);
const openSettings = () => { $('settings-dialog').showModal(); void settingsModal.render(); };

document.querySelectorAll('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));
$('btn-open-drawer').addEventListener('click', () => { $('sidebar').classList.add('open'); $('drawer-backdrop').classList.add('open'); });
const closeDrawer = () => { $('sidebar').classList.remove('open'); $('drawer-backdrop').classList.remove('open'); };
$('btn-close-drawer').addEventListener('click', closeDrawer);
$('drawer-backdrop').addEventListener('click', closeDrawer);
$('btn-open-settings').addEventListener('click', openSettings);
$('btn-mobile-settings').addEventListener('click', openSettings);
$('btn-composer-engine').addEventListener('click', openSettings);
$('btn-close-settings').addEventListener('click', () => $('settings-dialog').close());
$('btn-close-preview').addEventListener('click', () => $('preview-dialog').close());

document.querySelectorAll('.starter-card').forEach((card) => card.addEventListener('click', () => {
  if (card.dataset.action === 'open-settings') return openSettings();
  if (card.dataset.prompt) {
    $('chat-input').value = card.dataset.prompt;
    $('chat-form').requestSubmit();
  }
}));

$('chat-input').addEventListener('input', (e) => {
  e.target.style.height = 'auto';
  e.target.style.height = `${Math.min(180, e.target.scrollHeight)}px`;
});
$('chat-input').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('chat-form').requestSubmit(); }
});
$('chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  input.style.height = 'auto';
  appendBubble('user', text);
  $('status-dot').classList.add('busy');
  $('status-text').textContent = '思考中...';
  $('btn-stop').classList.remove('hidden');
  try {
    await api('/api/chat/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  } catch (err) {
    const el = appendBubble('meta', `未能发送：${err.message}`);
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'btn btn-sm btn-primary';
    go.textContent = '去设置模型 / API Key';
    go.addEventListener('click', openSettings);
    el.appendChild(go);
  } finally {
    await refreshStatus();
  }
});

$('chat-log').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy-idx]');
  if (!btn) return;
  navigator.clipboard?.writeText(btn.closest('.code-wrap')?.querySelector('code')?.textContent ?? '');
  btn.textContent = '已复制';
  setTimeout(() => { btn.textContent = '复制'; }, 1200);
});

$('btn-stop').addEventListener('click', () => api('/api/chat/stop', { method: 'POST' }));
$('btn-emergency').addEventListener('click', async () => {
  const r = await api('/api/emergency-stop', { method: 'POST' });
  showToast(`已急停对话与 ${r.cancelledTasks} 个后台任务`);
  await Promise.all([refreshTasks(), refreshApprovals(), refreshStatus()]);
});
$('btn-refresh-tasks').addEventListener('click', refreshTasks);
$('sandbox-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const cmd = $('sbx-cmd').value.trim();
  if (!cmd) return;
  $('sbx-cmd').value = '';
  await api('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'sandbox', title: `沙箱执行: ${cmd.slice(0, 40)}`, queueProfile: 'workspace', payload: { sandboxCommand: cmd }, forceRerun: true }) });
  showToast('已派发到 WSL2 Docker 隔离沙箱');
  await refreshTasks();
});
$('btn-toggle-history').addEventListener('click', () => { $('history-drawer').open = !$('history-drawer').open; });
$('btn-save-core').addEventListener('click', async () => {
  if (activeMemDoc === 'core') await api('/api/memory/core', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: $('core-editor').value, reason: 'web ui edit' }) });
  else if (activeMemDoc.startsWith('proj:')) await api('/api/memory/projects', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: activeMemDoc.slice(5), content: $('core-editor').value }) });
  showToast('记忆已保存并记录到 Git 时光机');
  await refreshMemory();
});
$('forget-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const topic = $('forget-topic').value.trim();
  if (!topic) return;
  $('forget-topic').value = '';
  const r = await api('/api/memory/forget', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic }) });
  showToast(`已遗忘相关条目 (${r.removedCount} 处)`);
  await refreshMemory();
});
$('mem-search-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('mem-query').value.trim();
  const el = $('mem-search-results');
  if (!q) { el.innerHTML = ''; return; }
  const data = await api(`/api/memory/search?q=${encodeURIComponent(q)}`);
  el.innerHTML = data.memories.map((m) => `<div class="card"><strong>${escapeHtml(m.path)}</strong><div class="muted small">${escapeHtml(m.snippet)}</div></div>`).join('') || '<p class="muted small">无匹配结果</p>';
});
$('l1-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('l1-name').value.trim();
  const scope = $('l1-scope').value.trim() || 'general';
  const content = $('l1-body').value.trim();
  if (!name || !content) return;
  await api('/api/evolution/l1-skill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, description: name, scope, content }) });
  $('l1-name').value = ''; $('l1-body').value = '';
  showToast(`已保存技能「${name}」`);
  await Promise.all([refreshOps(), refreshMemory()]);
});

const es = new EventSource('/api/events');
es.addEventListener('chat.route', (e) => {
  const { messageId, stage, label, status, durationMs, detail } = JSON.parse(e.data);
  const entry = ensureAssistantBubble(messageId);
  if (!entry) return;
  const det = entry.el.querySelector('.trace-details');
  if (det) { det.classList.remove('hidden'); if (status === 'running') det.open = true; }
  entry.routes.set(stage, { label, status, durationMs, detail });
  renderRouteSteps(entry);
  $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
});
es.addEventListener('chat.delta', (e) => {
  const { messageId, delta } = JSON.parse(e.data);
  const entry = ensureAssistantBubble(messageId);
  if (!entry) return;
  entry.raw += delta;
  entry.el.querySelector('.md-body').innerHTML = renderMarkdown(entry.raw);
  $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
});
es.addEventListener('chat.thought', (e) => {
  const { messageId, delta } = JSON.parse(e.data);
  const entry = ensureAssistantBubble(messageId);
  const det = entry?.el.querySelector('.trace-details');
  if (det) {
    det.classList.remove('hidden');
    det.open = true;
    det.querySelector('.trace-log').textContent += delta;
    $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
  }
});
es.addEventListener('chat.tool', (e) => {
  const { messageId, title, status } = JSON.parse(e.data);
  const entry = ensureAssistantBubble(messageId);
  const det = entry?.el.querySelector('.trace-details');
  if (det) {
    det.classList.remove('hidden');
    det.open = true;
    det.querySelector('.trace-log').textContent += `\n[工具] ${title} -> ${status}`;
    $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
  }
});
es.addEventListener('chat.done', (e) => {
  const { messageId, content, traceUrl, durationMs, ttftMs, inputTokens, outputTokens, thoughtTokens, model } = JSON.parse(e.data);
  const entry = ensureAssistantBubble(messageId);
  if (entry) {
    entry.raw = content;
    entry.el.querySelector('.md-body').innerHTML = renderMarkdown(content);
    const metaParts = [
      model,
      durationMs !== undefined ? `耗时 ${(durationMs / 1000).toFixed(2)}s` : undefined,
      ttftMs !== undefined ? `首字 ${ttftMs}ms` : undefined,
      (inputTokens || outputTokens) ? `${(inputTokens || 0) + (outputTokens || 0)} tok` : undefined,
      thoughtTokens ? `思考 ${thoughtTokens} tok` : undefined,
    ].filter(Boolean);
    const metaEl = entry.el.querySelector('.trace-meta');
    if (metaEl && metaParts.length) metaEl.textContent = metaParts.join(' · ');
    const footEl = entry.el.querySelector('.trace-foot');
    if (footEl && traceUrl) {
      footEl.classList.remove('hidden');
      footEl.innerHTML = `<a href="${escapeHtml(traceUrl)}" target="_blank" rel="noopener noreferrer" class="trace-link">在 Langfuse 查看完整 Trace ↗</a>`;
    }
  }
  void refreshStatus();
});
es.addEventListener('task.created', refreshTasks);
es.addEventListener('task.updated', () => Promise.all([refreshTasks(), refreshStatus()]));
es.addEventListener('task.completed', (e) => {
  const { receipt } = JSON.parse(e.data);
  appendBubble('meta', `后台任务 ${receipt.taskId} ${STATUS_LABELS[receipt.status] || receipt.status}：${receipt.summary.slice(0, 100)}`);
  void refreshTasks();
});
es.addEventListener('task.approval_needed', refreshApprovals);
es.addEventListener('task.approval_resolved', refreshApprovals);
es.addEventListener('memory.updated', refreshMemory);
es.addEventListener('proactive.notify', (e) => { const d = JSON.parse(e.data); appendBubble('meta', `主动建议 · ${d.title}：${d.body}`); void refreshOps(); });
es.addEventListener('evolution.updated', refreshOps);

Promise.all([refreshHistory(), refreshApprovals(), refreshTasks(), refreshMemory(), refreshOps(), refreshStatus()]).catch(console.error);

import { initChatComposer } from './chat-composer.js';
import { ICONS } from './icons.js';
import { initLoginModal } from './login-modal.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { initSettingsModal } from './settings-ui.js';
import { initWorkInspectorPane } from './work-inspector-pane.js';
import { initWorkView, workBody } from './work-ui.js';

const STATUS_LABELS = { queued: '排队中', running: '执行中', waiting_approval: '等待确认', needs_human_check: '需人工确认', done: '已完成', failed: '执行失败', cancelled: '已取消' };
const PERSONA_LABELS = { default: '默认', patrick: '派大星', worker: '打工人', concise: '极简', warm: '温和', custom: '自定义' };

const $ = (id) => document.getElementById(id);
const activeBubbles = new Map();
const activeChatTasks = new Map();
const deliveredTasks = new Set();
let taskSnapshotVersion = 0;
let historyVersion = 0;
let memSnapshot = { core: '', inbox: '', projects: [] };
let activeMemDoc = 'core';
let activeScopeId = 'main';
let currentScopeContext = null;
let chatScopes = [];
const BASE_TITLE = document.title;
let activeNotices = [];
let unreadNoticeCount = 0;

function renderActiveChatTasks() {
  const box = $('chat-active-tasks');
  if (!box) return;
  const tasks = [...activeChatTasks.values()].filter((task) => isActiveScopeEvent(task.scopeId));
  if (tasks.length === 0) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = tasks.map((t) => {
    const st = t.status === 'summarizing' ? '整理结果中' : (STATUS_LABELS[t.status] || t.status || '执行中');
    const detail = String(t.detail || '后台处理中...').replace(/\s+/g, ' ').trim();
    return `
      <div class="chat-task-row" data-task-id="${escapeHtml(t.id)}">
        <span class="chat-task-dot" aria-hidden="true"></span>
        <div class="chat-task-main">
          <span class="chat-task-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</span>
          <span class="badge-pill">${escapeHtml(st)}</span>
          <span class="chat-task-detail" title="${escapeHtml(detail)}">${escapeHtml(detail)}</span>
        </div>
      </div>
    `;
  }).join('');
}

async function hydrateActiveChatTasks() {
  const version = ++taskSnapshotVersion;
  const res = await api('/api/tasks?progress=1').catch(() => null);
  if (!res?.tasks || version !== taskSnapshotVersion) return;
  const snapshot = new Map();
  for (const t of res.tasks) {
    if (deliveredTasks.has(t.id) || t.deliveryStatus === 'delivered') continue;
    const status = t.deliveryStatus === 'pending' ? 'summarizing' : t.status;
    if (!['queued', 'running', 'waiting_approval', 'needs_human_check', 'summarizing'].includes(status)) continue;
    let detail = activeChatTasks.get(t.id)?.detail || '后台推进中...';
    if (t.checkpointJson) {
      try { detail = JSON.parse(t.checkpointJson).detail || detail; } catch {}
    }
    if (status === 'summarizing') detail = '任务已完成，正在准备结果';
    snapshot.set(t.id, { id: t.id, scopeId: t.scopeId, title: t.title, status, detail });
  }
  activeChatTasks.clear();
  for (const [id, item] of snapshot) activeChatTasks.set(id, item);
  renderActiveChatTasks();
}

function markTaskDelivered(taskId) {
  if (!taskId) return;
  deliveredTasks.add(taskId);
  if (deliveredTasks.size > 500) deliveredTasks.delete(deliveredTasks.values().next().value);
  if (activeChatTasks.delete(taskId)) renderActiveChatTasks();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (unreadNoticeCount > 0) {
      unreadNoticeCount = 0;
      document.title = BASE_TITLE;
    }
    if (!es || es.readyState === EventSource.CLOSED) {
      void scheduleSseReconnect(true);
    } else {
      void Promise.all([refreshHistory(), hydrateActiveChatTasks(), refreshApprovals()]);
    }
  }
});

function renderNoticeBar() {
  const bar = $('notice-bar');
  if (!bar) return;
  if (activeNotices.length === 0) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  const canAskBrowserNotify = 'Notification' in window && Notification.permission === 'default';
  bar.classList.remove('hidden');
  bar.innerHTML = activeNotices.slice(0, 5).map((n) => {
    const slug = n.topicKey?.startsWith('ws:') ? n.topicKey.slice(3) : '';
    return `
      <div class="notice-item" data-notice-id="${escapeHtml(n.id)}">
        <div class="notice-main">
          <strong>${escapeHtml(n.title)}</strong>
          <div class="notice-body">${escapeHtml(n.body)}</div>
        </div>
        <div class="row-actions approval-actions">
          ${canAskBrowserNotify ? '<button type="button" class="btn btn-sm" data-enable-browser-notify>开启桌面提醒</button>' : ''}
          ${slug ? `<button type="button" class="btn btn-sm" data-open-ws="${escapeHtml(slug)}">查看工位</button>` : ''}
          <button type="button" class="btn btn-sm btn-primary" data-ack-notice="${escapeHtml(n.id)}" data-ack-topic="${escapeHtml(n.topicKey || 'general')}">已知晓</button>
        </div>
      </div>
    `;
  }).join('');

  bar.querySelectorAll('[data-enable-browser-notify]').forEach((b) => b.addEventListener('click', async () => {
    try { await Notification.requestPermission(); } catch {}
    renderNoticeBar();
  }));
  bar.querySelectorAll('[data-open-ws]').forEach((b) => b.addEventListener('click', () => {
    const slug = b.dataset.openWs;
    switchView('tasks');
    void workView.selectDesk(slug);
  }));
  bar.querySelectorAll('[data-ack-notice]').forEach((b) => b.addEventListener('click', async () => {
    const itemId = b.dataset.ackNotice;
    const topicKey = b.dataset.ackTopic;
    b.disabled = true;
    await api('/api/proactive/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topicKey, itemId, outcome: 'acked' }),
    }).finally(() => { b.disabled = false; });
    await refreshOps();
  }));
}

function isActiveScopeEvent(evScopeId) {
  return (evScopeId || 'main') === activeScopeId;
}

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toast-region').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function wireLightDismissFallback(dialog) {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e) => {
    const rect = dialog.getBoundingClientRect();
    return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
  dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) dialog.close(); });
}

let es = null;
let sseReconnectTimer = null;
let sseDisconnected = false;
let sseRetryDelayMs = 1000;

async function scheduleSseReconnect(immediate = false) {
  if (sseReconnectTimer) {
    if (!immediate) return;
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  const delay = immediate ? 0 : sseRetryDelayMs;
  if (!immediate) sseRetryDelayMs = Math.min(5000, Math.round(sseRetryDelayMs * 1.6));
  sseReconnectTimer = setTimeout(async () => {
    sseReconnectTimer = null;
    if (await checkSession()) {
      connectEvents();
      return;
    }
    void scheduleSseReconnect(false);
  }, delay);
}

async function checkSession() {
  try {
    const response = await fetch('/api/health', { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) return false;
    if ((await response.json()).status) return true;
    location.replace('/');
  } catch {}
  return false;
}

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}

async function api(url, opts = {}) {
  const send = () => {
    const headers = new Headers(opts.headers || undefined);
    if (opts.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(url, { ...opts, headers, credentials: 'same-origin' });
  };
  const res = await send();
  if (res.status === 401) await checkSession();
  const data = await parseJsonSafe(res);
  if (!res.ok) throw new Error(data.error || res.statusText || `HTTP ${res.status}`);
  return data;
}

window.addEventListener('unhandledrejection', (e) => {
  const msg = e.reason?.message || String(e.reason || '请求失败');
  if (msg) showToast(`操作失败：${msg}`);
});

function hydrateIcons() {
  $('brand-logo').innerHTML = ICONS.logo;
  $('welcome-logo').innerHTML = ICONS.logo;
  $('btn-send').innerHTML = ICONS.send;
  $('btn-open-drawer').innerHTML = ICONS.menu;
  $('btn-close-drawer').innerHTML = ICONS.close;
  $('btn-close-settings').innerHTML = ICONS.close;
  $('btn-close-preview').innerHTML = ICONS.close;
  $('btn-close-login').innerHTML = ICONS.close;
  document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = ICONS[el.dataset.icon] || ''; });
}

function switchView(name) {
  document.querySelectorAll('.nav-item, .view').forEach((el) => el.classList.remove('active'));
  document.querySelector(`.nav-item[data-view="${name}"]`)?.classList.add('active');
  $(`view-${name}`)?.classList.add('active');
  $('sidebar').classList.remove('open');
  $('drawer-backdrop').classList.remove('open');
}

function openPreview(title, content, mode = 'text') {
  $('preview-title').textContent = title;
  const preEl = $('preview-body');
  const mdEl = $('preview-md');
  const imgEl = $('preview-image');
  preEl.classList.toggle('hidden', mode !== 'text');
  mdEl.classList.toggle('hidden', mode !== 'markdown');
  imgEl.classList.toggle('hidden', mode !== 'image');
  if (mode === 'image') {
    imgEl.src = content;
    imgEl.alt = title;
  } else if (mode === 'markdown') {
    mdEl.innerHTML = renderMarkdown(content);
  } else {
    imgEl.removeAttribute('src');
    preEl.textContent = content;
  }
  $('preview-dialog').showModal();
}

function updateWelcomeVisibility() {
  $('chat-welcome').classList.toggle('hidden', $('chat-log').children.length > 0);
}

const ARTIFACT_TOKEN_RE = /(!?\[[^\]]+\]\(\/api\/artifacts\?path=[^)\s]+\))/g;

function renderUserBubbleContent(el, text, localAttachments = []) {
  el.textContent = '';
  const imgs = [];
  const files = [];
  const plainParts = [];
  for (const seg of String(text || '').split(ARTIFACT_TOKEN_RE)) {
    const imgM = /^!\[([^\]]+)\]\((\/api\/artifacts\?path=[^)\s]+)\)$/.exec(seg);
    if (imgM) { imgs.push({ name: imgM[1], src: imgM[2] }); continue; }
    const fileM = /^\[(?:📎\s*)?([^\]]+)\]\((\/api\/artifacts\?path=[^)\s]+)\)$/.exec(seg);
    if (fileM) { files.push({ name: fileM[1], href: fileM[2] }); continue; }
    if (seg.trim()) plainParts.push(seg.trim());
  }
  const cleanText = plainParts.join('\n').trim();
  if (cleanText) {
    const txtEl = document.createElement('div');
    txtEl.className = 'user-text';
    txtEl.textContent = cleanText;
    el.appendChild(txtEl);
  }
  const mediaItems = imgs.length || files.length ? { imgs, files } : {
    imgs: localAttachments.filter((a) => a.mimeType.startsWith('image/') && a.previewUrl).map((a) => ({ name: a.name, src: a.previewUrl })),
    files: localAttachments.filter((a) => !a.mimeType.startsWith('image/')).map((a) => ({ name: `${a.name} (${a.mimeType})`, href: '' })),
  };
  if (mediaItems.imgs.length || mediaItems.files.length) {
    const grid = document.createElement('div');
    grid.className = 'chat-media-grid';
    for (const im of mediaItems.imgs) {
      const imgEl = document.createElement('img');
      imgEl.className = 'chat-img-thumb';
      imgEl.src = im.src;
      imgEl.alt = im.name;
      imgEl.addEventListener('click', () => openPreview(im.name, im.src, 'image'));
      grid.appendChild(imgEl);
    }
    for (const f of mediaItems.files) {
      const chip = document.createElement(f.href ? 'a' : 'span');
      chip.className = 'chat-file-chip';
      chip.textContent = `📎 ${f.name}`;
      if (f.href) { chip.href = f.href; chip.target = '_blank'; chip.rel = 'noopener noreferrer'; }
      grid.appendChild(chip);
    }
    el.appendChild(grid);
  }
}

function appendBubble(role, text, id, localAttachments = []) {
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  if (role === 'assistant') {
    el.innerHTML = `<details class="trace-details hidden"><summary class="trace-summary"><span>思考链路与执行路线</span><span class="trace-meta"></span></summary><div class="route-steps"></div><div class="trace-log"></div><div class="trace-foot hidden"></div></details><div class="md-body">${renderMarkdown(text)}</div>`;
  } else if (role === 'user') {
    renderUserBubbleContent(el, text, localAttachments);
  } else {
    el.textContent = text;
  }
  $('chat-log').appendChild(el);
  updateWelcomeVisibility();
  $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
  const entry = { el, raw: text, routes: new Map(), live: false };
  if (id) activeBubbles.set(id, entry);
  return el;
}

function ensureAssistantBubble(messageId) {
  if (messageId && activeBubbles.has(messageId)) return activeBubbles.get(messageId);
  if (messageId) {
    appendBubble('assistant', '', messageId);
  activeBubbles.get(messageId).live = true;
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
  latestSites = settingsRes.settings?.sites || [];
  const persona = settingsRes.settings?.persona || { assistantName: 'Kith', userName: '', tonePreset: 'default' };
  const brandEl = document.querySelector('.brand-name');
  if (brandEl) brandEl.textContent = persona.assistantName || 'Kith';
  const welcomeH1 = document.querySelector('#chat-welcome h1');
  if (welcomeH1) welcomeH1.textContent = persona.userName ? `${persona.userName}，今天想一起推进什么？` : '今天想一起推进什么？';
  const toneTxt = PERSONA_LABELS[persona.tonePreset] || '默认';
  const personaBtn = $('btn-composer-persona');
  if (personaBtn) personaBtn.textContent = persona.userName ? `称呼: ${persona.userName} · ${toneTxt}` : `语气: ${toneTxt}`;
  const catalog = settingsRes.settings?.models;
  const slug = activeScopeId.startsWith('ws:') ? activeScopeId.slice(3) : '';
  const selection = catalog?.workstreams[slug]?.chat ?? catalog?.defaults.chat;
  const connection = catalog?.connections.find(c => c.id === selection?.connectionId);
  const label = connection ? connection.name + ' · ' + (selection.model || '自动') : '选择模型';
  const authStatus = selection === catalog?.defaults.chat ? settingsRes.authStatus : undefined;
  $('engine-label').textContent = label;
  $('btn-composer-engine').textContent = label + ' ▾';
  $('btn-composer-engine').title = (slug ? '本工位对话 · ' : '全局默认对话 · ') + label;
  const busyHere = composer.isSending(activeScopeId) || (status.busy && isActiveScopeEvent(status.activeScopeId));
  $('status-dot').classList.toggle('busy', busyHere);
  $('status-text').textContent = busyHere ? '思考中...' : '已就绪';
  $('btn-stop').classList.toggle('hidden', !busyHere);

  const authBanner = $('auth-banner');
  if (authBanner) {
    if (!authStatus || authStatus.authorized) {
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
      $('btn-banner-auth')?.addEventListener('click', () => openSettings('engines'));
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

let latestLoginRequests = [];
let latestSites = [];

async function refreshApprovals() {
  const [{ approvals }, loginRes] = await Promise.all([api('/api/approvals'), api('/api/login-requests')]);
  const requests = loginRes.requests || [];
  latestLoginRequests = requests;
  const bar = $('approvals-bar');
  bar.classList.toggle('hidden', approvals.length === 0 && requests.length === 0);
  const approvalHtml = approvals.map((a) => {
    const m = /^\[([^\]]+)\]\s*(.*)$/.exec(a.title || '');
    const reason = m ? m[1] : '';
    const rawSummary = m ? m[2] : (a.title || a.toolName || '');
    const summary = rawSummary.replace(/\s+/g, ' ').trim();
    const shortSummary = summary.length > 72 ? `${summary.slice(0, 72)}…` : summary;
    let rawCmd = a.toolName || '';
    const metaTags = [];
    if (a.rawInputJson) {
      try {
        const parsed = JSON.parse(a.rawInputJson);
        if (parsed && typeof parsed === 'object') {
          rawCmd = JSON.stringify(parsed, null, 2);
          if (typeof parsed.workDir === 'string' && parsed.workDir) metaTags.push(`workDir: ${parsed.workDir}`);
          if (typeof parsed.cwd === 'string' && parsed.cwd) metaTags.push(`cwd: ${parsed.cwd}`);
          if (typeof parsed.path === 'string' && parsed.path) metaTags.push(`path: ${parsed.path}`);
          if (typeof parsed.file_path === 'string' && parsed.file_path) metaTags.push(`file: ${parsed.file_path}`);
          if (typeof parsed.allowNetwork === 'boolean') metaTags.push(`网络: ${parsed.allowNetwork ? '允许' : '关闭'}`);
        } else if (typeof parsed === 'string') {
          rawCmd = parsed;
        }
      } catch {}
    }
    const showDetails = Boolean(rawCmd && (rawCmd !== shortSummary || rawCmd.length > 72 || rawCmd.includes('\n') || metaTags.length > 0));
    const metaHtml = metaTags.length
      ? `<div class="field-hint">${metaTags.map((t) => escapeHtml(t)).join(' · ')}</div>`
      : '';
    return `
      <div class="approval-item">
        <div class="approval-main">
          <div class="approval-head">
            <strong>需要你确认：</strong>
            ${reason ? `<span class="badge-pill badge-warn">${escapeHtml(reason)}</span>` : ''}
            <span>${escapeHtml(shortSummary)}</span>
            <span class="field-hint">(${escapeHtml(a.taskId)})</span>
          </div>
          ${metaHtml}
          ${showDetails ? `<details class="approval-details"><summary>查看操作参数（已脱敏）</summary><pre class="approval-cmd">${escapeHtml(rawCmd)}</pre></details>` : ''}
        </div>
        <div class="row-actions approval-actions">
          <button type="button" class="btn btn-sm btn-primary" data-ok="${escapeHtml(a.id)}">同意执行</button>
          <button type="button" class="btn btn-sm btn-danger" data-no="${escapeHtml(a.id)}">拒绝</button>
        </div>
      </div>
    `;
  }).join('');
  const loginHtml = requests.map((r) => `
    <div class="approval-item">
      <div class="approval-main">
        <div class="approval-head">
          <strong>需要网站登录：</strong>
          <span class="badge-pill badge-ok">${escapeHtml(r.site)}</span>
          <span>${escapeHtml(r.reason)}</span>
        </div>
      </div>
      <div class="row-actions approval-actions">
        <button type="button" class="btn btn-sm btn-primary" data-login-open="${escapeHtml(r.id)}">打开登录弹窗</button>
        <button type="button" class="btn btn-sm" data-login-cancel="${escapeHtml(r.id)}">取消</button>
      </div>
    </div>
  `).join('');
  bar.innerHTML = approvalHtml + loginHtml;
  bar.querySelectorAll('[data-ok],[data-no]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/approvals/${encodeURIComponent(b.dataset.ok || b.dataset.no)}/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: b.dataset.ok ? 'approved' : 'denied' }),
    });
    showToast(b.dataset.ok ? '已批准继续执行' : '已拒绝该操作');
    await Promise.all([refreshApprovals(), workView.refresh(), refreshStatus()]);
  }));
  bar.querySelectorAll('[data-login-open]').forEach((b) => b.addEventListener('click', () => {
    const rec = latestLoginRequests.find((r) => r.id === b.dataset.loginOpen);
    if (rec) loginModal.openRequest(rec);
  }));
  bar.querySelectorAll('[data-login-cancel]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/login-requests/${encodeURIComponent(b.dataset.loginCancel)}/cancel`, { method: 'POST' });
    await refreshApprovals();
  }));
  return requests;
}

function renderScopeBar() {
  const pillsEl = $('chat-scope-pills');
  if (pillsEl) {
    const list = chatScopes.length > 0 ? chatScopes : [{ scopeId: 'main', kind: 'main', title: '总对话', messageCount: 0 }];
    pillsEl.innerHTML = list.map((s) => {
      const active = s.scopeId === activeScopeId;
      const count = s.messageCount > 0 ? `<span class="tab-count">${s.messageCount}</span>` : '';
      return `<button type="button" class="scope-pill ${active ? 'active' : ''}" data-scope="${escapeHtml(s.scopeId)}" aria-pressed="${active}">${escapeHtml(s.title)}${count}</button>`;
    }).join('');
    pillsEl.querySelectorAll('[data-scope]').forEach((btn) => {
      btn.addEventListener('click', () => { void switchChatScope(btn.dataset.scope); });
    });
  }
  const hasSum = Boolean(currentScopeContext?.summaryText);
  $('btn-scope-summary')?.classList.toggle('hidden', !hasSum);
  $('btn-scope-summary-clear')?.classList.toggle('hidden', !hasSum);
  const title = chatScopes.find((scope) => scope.scopeId === activeScopeId)?.title;
  $('chat-input').placeholder = activeScopeId === 'main' || !title ? '发消息给 Kith...' : `在「${title}」工作会话中继续推进...`;
}

async function refreshScopes() {
  const res = await api('/api/chat/scopes').catch(() => ({ scopes: [] }));
  chatScopes = res.scopes || [];
  renderScopeBar();
}

async function switchChatScope(scopeId) {
  if (!scopeId || scopeId === activeScopeId) return;
  activeScopeId = scopeId;
  currentScopeContext = null;
  activeBubbles.clear();
  $('chat-log').replaceChildren();
  composer.select(scopeId);
  updateWelcomeVisibility();
  renderScopeBar();
  renderActiveChatTasks();
  await Promise.all([refreshHistory(), refreshScopes(), refreshStatus()]);
}

async function refreshHistory() {
  const requestedScope = activeScopeId;
  const version = ++historyVersion;
  const data = await api(`/api/chat/history?limit=40&scopeId=${encodeURIComponent(requestedScope)}`);
  if (version !== historyVersion || requestedScope !== activeScopeId || data.scopeId !== requestedScope) return;
  currentScopeContext = data.context || null;
  const logEl = $('chat-log');
  const msgs = data.messages || [];
  const savedIds = new Set(msgs.map((m) => m.id));
  const live = [...activeBubbles].filter(([id, entry]) => entry.live && !savedIds.has(id));
  const pending = [...logEl.querySelectorAll('[data-pending-chat]')];
  activeBubbles.clear();
  logEl.replaceChildren();
  const winStart = currentScopeContext?.windowStartAt;
  let dividerInserted = false;
  const appendTopicDivider = () => {
    const div = document.createElement('div');
    div.className = 'topic-divider';
    div.innerHTML = '<span>新话题起点 · 以上历史不自动带入模型（省 Token）</span>';
    logEl.appendChild(div);
    dividerInserted = true;
  };
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i];
    if (winStart && !dividerInserted && i > 0 && m.createdAt >= winStart) appendTopicDivider();
    appendBubble(m.role === 'system' ? 'meta' : m.role, m.content, m.id);
  }
  if (winStart && !dividerInserted && msgs.length > 0 && msgs[msgs.length - 1].createdAt < winStart) {
    appendTopicDivider();
  }
  logEl.append(...pending);
  for (const [id, entry] of live) {
    activeBubbles.set(id, entry);
    logEl.appendChild(entry.el);
  }
  updateWelcomeVisibility();
  renderScopeBar();
  const scroller = $('chat-scroll');
  if (scroller && msgs.length > 0) scroller.scrollTop = scroller.scrollHeight;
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
    ed.readOnly = true;
    delete ed.dataset.revision;
    const {detail} = await api(`/api/workstreams/${encodeURIComponent(name.replace(/\.md$/i, ''))}/detail`);
    if (activeMemDoc !== 'proj:' + name) return;
    ed.value = workBody(detail.workstream);
    ed.dataset.revision = detail.workstream.revision;
    ed.readOnly = false;
  }
  $('btn-save-core').classList.toggle('hidden', ed.readOnly);
}

const noticeStatus = {queued:'待送达', local:'仅本地', uncertain:'送达待确认', delivered:'通道已受理', drafted:'草稿', acked:'已确认', ignored:'已忽略'};
const visibleNotice = status => ['queued','local','uncertain','delivered'].includes(status);
async function refreshOps() {
  const [{ items }, { runs }] = await Promise.all([api('/api/proactive'), api('/api/evolution')]);
  activeNotices = (items || []).filter((i) => visibleNotice(i.status) && i.urgency === 'urgent');
  renderNoticeBar();
  const proEl = $('proactive-list');
  proEl.innerHTML = items.length ? '' : '<p class="muted small">目前安静待命中（仅在真正发现风险、灵感或到期事项时提醒）。</p>';
  for (const p of items.slice(0, 10)) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<div class="card-head"><strong>${escapeHtml(p.title)}</strong><span class="badge-pill">${escapeHtml(noticeStatus[p.status] ?? p.status)}</span></div><div class="muted">${escapeHtml(p.body)}</div>` +
      (visibleNotice(p.status) ? `<div class="row-actions"><button type="button" class="btn btn-sm" data-ack="${escapeHtml(p.topicKey)}">有帮助</button><button type="button" class="btn btn-sm" data-ign="${escapeHtml(p.topicKey)}">减少提醒</button></div>` : '');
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
wireLightDismissFallback($('work-dialog'));
const settingsModal = initSettingsModal(api, refreshStatus, showToast, (rec) => {
  if ($('settings-dialog').open) $('settings-dialog').close();
  void refreshApprovals();
  loginModal.openRequest(rec);
});
const openWorkInChat = async (ws) => {
  switchView('chat');
  await switchChatScope(`ws:${ws.slug}`);
  $('chat-input').focus();
};
const inspectorPane = initWorkInspectorPane({
  root: $('work-inspector-pane'),
  api,
  showToast,
  openPreview,
  openWorkInChat,
  onTrigger: (ws) => workView.runAction('trigger', ws),
  onEdit: (ws) => workView.runAction('edit', ws),
  onEditWake: (ws) => workView.runAction('edit-wake', ws),
  onTogglePause: (ws) => workView.runAction('pause', ws),
  onToggleArchive: (ws) => workView.runAction('archive', ws),
  onOpenLogin: (ws, platform) => {
    const scope = `ws:${ws.slug}`;
    const pLower = String(platform || '').trim().toLowerCase();
    const pending = latestLoginRequests.find((r) => r.scopeId === scope && (!pLower || r.site.toLowerCase().includes(pLower)))
      || latestLoginRequests.find((r) => r.scopeId === scope);
    if (pending) loginModal.openRequest(pending);
    else loginModal.openQuickStart(platform || ws.platforms?.[0] || '');
  },
  onOpenLiveBrowser: (ws) => loginModal.openLiveBrowser(ws?.slug),
  onOpenApprovals: async () => {
    await refreshApprovals();
    const bar = $('approvals-bar');
    if (bar && !bar.classList.contains('hidden')) {
      bar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else {
      showToast('当前没有待处理的顶部审批项');
    }
  },
});
const workView = initWorkView({
  api,
  showToast,
  openPreview,
  inspectorPane,
  onAfterMemoryChange: refreshMemory,
});
const loginModal = initLoginModal({
  dialog: $('login-dialog'),
  body: $('login-dialog-body'),
  closeBtn: $('btn-close-login'),
  api,
  showToast,
  onChanged: () => Promise.all([refreshApprovals(), workView.refresh(), refreshStatus()]),
  getSites: () => latestSites,
  getScopeId: () => activeScopeId,
});
const openSettings = (section, focus) => { $('settings-dialog').showModal(); void settingsModal.render(section, focus); };
document.addEventListener('click', e => {
  const target = e.target.closest('[data-model-scope]');
  if (target) openSettings('engines', { slug: target.dataset.modelScope, lane: 'task' });
});

document.querySelectorAll('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));
$('btn-open-drawer').addEventListener('click', () => { $('sidebar').classList.add('open'); $('drawer-backdrop').classList.add('open'); });
const closeDrawer = () => { $('sidebar').classList.remove('open'); $('drawer-backdrop').classList.remove('open'); };
$('btn-close-drawer').addEventListener('click', closeDrawer);
$('drawer-backdrop').addEventListener('click', closeDrawer);
$('btn-open-settings').addEventListener('click', () => openSettings());
$('btn-mobile-settings').addEventListener('click', () => openSettings());
$('btn-composer-engine').addEventListener('click', () => openSettings('engines',
  activeScopeId.startsWith('ws:') ? { slug: activeScopeId.slice(3), lane: 'chat' } : undefined));
$('btn-composer-persona')?.addEventListener('click', () => openSettings('persona'));
$('btn-composer-login').addEventListener('click', () => {
  const pending = latestLoginRequests.find((rec) => isActiveScopeEvent(rec.scopeId));
  if (pending) loginModal.openRequest(pending);
  else loginModal.openQuickStart();
});
$('btn-open-live-browser')?.addEventListener('click', () => loginModal.openLiveBrowser(workView.selectedSlug()));
$('btn-close-settings').addEventListener('click', () => $('settings-dialog').close());
$('btn-close-preview').addEventListener('click', () => $('preview-dialog').close());
$('btn-scope-new')?.addEventListener('click', async () => {
  await api('/api/chat/new', { method: 'POST', body: JSON.stringify({ scopeId: activeScopeId }) });
  await refreshHistory();
  await refreshScopes();
  showToast('已开启新话题（历史仍保留可查）');
});
$('btn-scope-compact')?.addEventListener('click', async () => {
  const res = await api('/api/chat/compact', { method: 'POST', body: JSON.stringify({ scopeId: activeScopeId }) });
  await refreshHistory();
  await refreshScopes();
  showToast(res.compactedMessages > 0 ? `已压缩 ${res.compactedMessages} 条较早消息，保留最近 ${res.keptMessages} 条` : `当前仅 ${res.keptMessages} 条近期消息，无需压缩`);
});
$('btn-scope-summary')?.addEventListener('click', () => {
  if (currentScopeContext?.summaryText) openPreview(`上下文摘要 (${activeScopeId})`, currentScopeContext.summaryText, 'text');
});
$('btn-scope-summary-clear')?.addEventListener('click', async () => {
  await api('/api/chat/summary/clear', { method: 'POST', body: JSON.stringify({ scopeId: activeScopeId }) });
  await refreshHistory();
  await refreshScopes();
  showToast('已清除当前作用域摘要');
});

document.querySelectorAll('.starter-card').forEach((card) => card.addEventListener('click', () => {
  if (card.dataset.action === 'open-settings') return openSettings();
  if (card.dataset.prompt) {
    $('chat-input').value = card.dataset.prompt;
    $('chat-form').requestSubmit();
  }
}));

const composer = initChatComposer({
  api,
  showToast,
  appendPending(text, attachments) {
    const bubble = appendBubble('user', text || '请查看我发送的图片/附件。', undefined, attachments);
    bubble.dataset.pendingChat = 'true';
    return bubble;
  },
  onStart(scopeId) {
    if (!isActiveScopeEvent(scopeId)) return;
    $('status-dot').classList.add('busy');
    $('status-text').textContent = '思考中...';
    $('btn-stop').classList.remove('hidden');
  },
  onComplete(scopeId) {
    if (!isActiveScopeEvent(scopeId)) return;
    for (const bubble of $('chat-log').querySelectorAll('[data-pending-chat]')) bubble.remove();
    void refreshHistory();
  },
  onSettled() {
    updateWelcomeVisibility();
    void refreshStatus();
  },
});

$('chat-log').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy-idx]');
  if (!btn) return;
  navigator.clipboard?.writeText(btn.closest('.code-wrap')?.querySelector('code')?.textContent ?? '');
  btn.textContent = '已复制';
  setTimeout(() => { btn.textContent = '复制'; }, 1200);
});

$('btn-stop').addEventListener('click', async () => {
  const result = await api('/api/chat/stop', { method: 'POST', body: JSON.stringify({ scopeId: activeScopeId }) });
  showToast(result.stopped ? '已停止当前对话' : '当前对话没有运行中的回复');
});
$('btn-emergency').addEventListener('click', async () => {
  if (!window.confirm('确认停止对话并取消全部正在执行和排队的后台任务？')) return;
  const r = await api('/api/emergency-stop', { method: 'POST' });
  showToast(`已急停对话与 ${r.cancelledTasks} 个后台任务`);
  await Promise.all([workView.refresh(), refreshApprovals(), refreshStatus()]);
});
$('btn-toggle-history').addEventListener('click', () => { $('history-drawer').open = !$('history-drawer').open; });
$('btn-save-core').addEventListener('click', async () => {
  if (activeMemDoc === 'core') await api('/api/memory/core', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: $('core-editor').value, reason: 'web ui edit' }) });
  else if (activeMemDoc.startsWith('proj:')) {
    const ed = $('core-editor');
    await api('/api/workstreams/' + encodeURIComponent(activeMemDoc.slice(5).replace(/\.md$/i, '')), {
      method: 'PATCH', body: JSON.stringify({ revision: ed.dataset.revision, content: ed.value }),
    });
  }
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

function bindSseStream(stream) {
  stream.addEventListener('chat.route', (e) => {
    const { scopeId, messageId, stage, label, status, durationMs, detail } = JSON.parse(e.data);
    if (!isActiveScopeEvent(scopeId)) return;
    const entry = ensureAssistantBubble(messageId);
    if (!entry) return;
    const det = entry.el.querySelector('.trace-details');
    if (det) { det.classList.remove('hidden'); if (status === 'running') det.open = true; }
    entry.routes.set(stage, { label, status, durationMs, detail });
    renderRouteSteps(entry);
    $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
  });
  stream.addEventListener('chat.delta', (e) => {
    const { scopeId, messageId, delta } = JSON.parse(e.data);
    if (!isActiveScopeEvent(scopeId)) return;
    const entry = ensureAssistantBubble(messageId);
    if (!entry) return;
    entry.raw += delta;
    entry.el.querySelector('.md-body').innerHTML = renderMarkdown(entry.raw);
    $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
  });
  stream.addEventListener('chat.thought', (e) => {
    const { scopeId, messageId, delta } = JSON.parse(e.data);
    if (!isActiveScopeEvent(scopeId)) return;
    const entry = ensureAssistantBubble(messageId);
    const det = entry?.el.querySelector('.trace-details');
    if (det) {
      det.classList.remove('hidden');
      det.open = true;
      det.querySelector('.trace-log').textContent += delta;
      $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
    }
  });
  stream.addEventListener('chat.tool', (e) => {
    const { scopeId, messageId, title, status } = JSON.parse(e.data);
    if (!isActiveScopeEvent(scopeId)) return;
    const entry = ensureAssistantBubble(messageId);
    const det = entry?.el.querySelector('.trace-details');
    if (det) {
      det.classList.remove('hidden');
      det.open = true;
      det.querySelector('.trace-log').textContent += `\n[工具] ${title} -> ${status}`;
      $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
    }
  });
  stream.addEventListener('chat.done', (e) => {
    const { scopeId, taskId, messageId, content, traceUrl, durationMs, ttftMs, inputTokens, outputTokens, thoughtTokens, model } = JSON.parse(e.data);
    markTaskDelivered(taskId);
    if (scopeId?.startsWith('ws:')) inspectorPane.refreshIfSelected(scopeId.slice(3));
    if (!isActiveScopeEvent(scopeId)) { void refreshScopes(); return; }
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
        let openHref = traceUrl;
        try {
          const u = new URL(traceUrl);
          if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
            openHref = `/api/observability/open?path=${encodeURIComponent(u.pathname + u.search)}`;
          }
        } catch {}
        footEl.classList.remove('hidden');
        footEl.innerHTML = `<a href="${escapeHtml(openHref)}" target="_blank" rel="noopener noreferrer" class="trace-link">在 Langfuse 查看完整 Trace ↗</a>`;
      }
    }
    void Promise.all([refreshStatus(), refreshScopes()]);
  });
  stream.addEventListener('open', () => {
    sseRetryDelayMs = 1000;
    if (sseDisconnected) {
      sseDisconnected = false;
      void Promise.all([refreshHistory(), hydrateActiveChatTasks(), refreshApprovals(), refreshStatus(), refreshOps(), workView.refresh()]);
    }
  });
  stream.addEventListener('workstream.activity', (e) => {
    workView.handleLiveActivity(JSON.parse(e.data));
  });
  stream.addEventListener('task.created', () => {
    void Promise.all([hydrateActiveChatTasks(), workView.refresh()]);
  });
  stream.addEventListener('task.progress', (e) => {
    const d = JSON.parse(e.data);
    const cur = activeChatTasks.get(d.taskId);
    if (cur?.status === 'running' && d.detail) {
      cur.detail = d.detail;
      renderActiveChatTasks();
    }
  });
  stream.addEventListener('task.updated', (e) => {
    const d = JSON.parse(e.data);
    if (d.scopeId?.startsWith('ws:')) inspectorPane.refreshIfSelected(d.scopeId.slice(3));
    void Promise.all([hydrateActiveChatTasks(), workView.refresh(), refreshStatus()]);
  });
  stream.addEventListener('task.cancelled', (e) => {
    markTaskDelivered(JSON.parse(e.data).taskId);
  });
  stream.addEventListener('task.completed', (e) => {
    const { receipt } = JSON.parse(e.data);
    void hydrateActiveChatTasks();
    const stText = STATUS_LABELS[receipt.status] || receipt.status;
    if (isActiveScopeEvent(receipt.scopeId) && !deliveredTasks.has(receipt.taskId)) {
      const msg = `后台任务 ${receipt.taskId} ${stText}：${receipt.summary.slice(0, 100)}`;
      const pill = appendBubble('meta', msg);
      if (receipt.artifactPath) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-sm';
        btn.style.marginLeft = '8px';
        btn.textContent = '查看完整产出';
        btn.addEventListener('click', async () => {
          const res = await api(`/api/artifacts?path=${encodeURIComponent(receipt.artifactPath)}`).catch(() => null);
          openPreview(`任务 ${receipt.taskId} 产出`, res?.content || receipt.summary || '', 'markdown');
        });
        pill.appendChild(btn);
      }
    }
    void Promise.all([workView.refresh(), refreshScopes()]);
  });
  stream.addEventListener('task.approval_needed', refreshApprovals);
  stream.addEventListener('task.approval_resolved', refreshApprovals);
  stream.addEventListener('memory.updated', () => Promise.all([refreshMemory(), workView.refresh(), refreshScopes()]));
  stream.addEventListener('proactive.notify', (e) => {
    const d = JSON.parse(e.data);
    activeNotices = [
      { id: d.id, topicKey: d.topicKey, title: d.title, body: d.body, urgency: d.urgency || 'urgent', status: 'queued' },
      ...activeNotices.filter((x) => x.id !== d.id),
    ].slice(0, 8);
    renderNoticeBar();
    showToast(`${d.title}：${String(d.body || '').replace(/\s+/g, ' ').slice(0, 80)}`);
    if (activeScopeId === 'main') appendBubble('meta', `提醒 · ${d.title}：${d.body}`);
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification(d.title, { body: String(d.body || '').slice(0, 180) });
        n.onclick = () => { window.focus(); n.close(); };
      } catch {}
    }
    if (document.hidden) {
      unreadNoticeCount += 1;
      document.title = `(${unreadNoticeCount}条新消息) ${BASE_TITLE}`;
    }
    void Promise.all([refreshOps(), workView.refresh()]);
  });
  stream.addEventListener('evolution.updated', refreshOps);
  stream.addEventListener('login.requested', (e) => {
    const rec = JSON.parse(e.data);
    void refreshApprovals();
    if (isActiveScopeEvent(rec.scopeId) && !$('settings-dialog').open && !$('preview-dialog').open && !$('login-dialog').open) loginModal.openRequest(rec);
    else showToast(`需要登录 ${rec.site}，请点击顶部横幅`);
  });
  stream.addEventListener('login.resolved', (e) => {
    const d = JSON.parse(e.data);
    loginModal.closeIfMatch(d.id);
    void refreshApprovals();
    const label = d.status === 'completed' ? '已完成' : d.status === 'cancelled' ? '已取消' : '已超时';
    showToast(`${d.site} 登录${label}`);
  });
  stream.addEventListener('error', () => {
    if (stream !== es) return;
    sseDisconnected = true;
    try { stream.close(); } catch {}
    es = null;
    void scheduleSseReconnect(false);
  });
}

function connectEvents() {
  if (es) {
    try { es.close(); } catch {}
  }
  es = new EventSource('/api/events');
  bindSseStream(es);
}

connectEvents();

document.addEventListener('click', (e) => {
  const img = e.target?.closest?.('img.md-inline-img');
  if (!img) return;
  openPreview(img.dataset.previewTitle || img.alt || '图片预览', img.dataset.previewSrc || img.src, 'image');
});

Promise.all([refreshHistory(), refreshScopes(), refreshApprovals(), hydrateActiveChatTasks(), workView.refresh(), refreshMemory(), refreshOps(), refreshStatus()])
  .then(([, , requests]) => {
    if (requests?.length && !$('settings-dialog').open && !$('preview-dialog').open && !$('login-dialog').open) {
      loginModal.openRequest(requests[0]);
    }
  })
  .catch(console.error);

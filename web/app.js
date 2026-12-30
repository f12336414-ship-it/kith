import { approvalCards, bindApprovalCards } from './approval-cards.js';
import { initChatComposer } from './chat-composer.js';
import { initGrowthView } from './growth-view.js';
import { ICONS } from './icons.js';
import { initLoginModal } from './login-modal.js';
import { initMemoryView } from './memory-view.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { initSettingsModal } from './settings-ui.js';
import {renderPermissionCenter} from './permission-center.js';
import { initWorkInspectorPane } from './work-inspector-pane.js';
import { createWorkStore } from './work-store.js';
import { initGoalsView, workBody } from './goals-ui.js';
import { renderWorkerPool } from './worker-pool.js';
import {createTaskTimeline,timelineStatus} from './task-timeline.js';
import {workerPortrait} from './worker-avatar.js';
import { RUN_STATUS_LABELS } from './work-view-model.js';

const PERSONA_LABELS = { default: '默认', patrick: '派大星', worker: '打工人', concise: '极简', warm: '温和', custom: '自定义' };

const $ = (id) => document.getElementById(id);
const activeBubbles = new Map();
const activeChatTasks = new Map();
const deliveredTasks = new Set();
let taskSnapshotVersion = 0;
let historyVersion = 0;
let activeScopeId = 'main';
let currentScopeContext = null;
let chatScopes = [];
const BASE_TITLE = document.title;
let activeNotices = [];
let unreadNoticeCount = 0;

const activeTaskText={queued:'等待协调层分配执行资源',running:'已进入执行过程',waiting_approval:'需要你核对本次操作',needs_human_check:'实际结果等待核对',summarizing:'执行已结束，准备呈现回执'};
function renderActiveChatTasks() {
  const box = $('chat-active-tasks');
  if (!box) return;
  const focused=box.contains(document.activeElement)?document.activeElement.dataset.chatTaskLink:null;
  const tasks = [...activeChatTasks.values()].filter((task) => isActiveScopeEvent(task.scopeId));
  box.classList.toggle('hidden',tasks.length===0);
  box.innerHTML = tasks.map(t=>{
    const st=t.status==='summarizing'?'准备回执':timelineStatus(t.status);
    return `<div class="chat-task-row" data-task-id="${escapeHtml(t.id)}">
      ${t.worker?.workerId?workerPortrait(t.worker.workerId,'sm'):'<span class="chat-task-dot" aria-hidden="true"></span>'}
      <div class="chat-task-main"><strong class="chat-task-title">${escapeHtml(t.title||'后台任务')}</strong>
        <span class="badge-pill">${escapeHtml(st)}</span><small class="chat-task-detail">${t.worker?.workerId?escapeHtml(t.worker.workerName||'AI 执行者')+' · ':''}${escapeHtml(activeTaskText[t.status]||'状态待确认')}</small></div>
      <button type="button" class="btn btn-sm" data-chat-task-link="${escapeHtml(t.id)}">查看任务轨迹</button>
      </div>`;
  }).join('');
  if(focused){
    const b=[...box.querySelectorAll('[data-chat-task-link]')].find(el=>el.dataset.chatTaskLink===focused);
    (b||$('chat-input'))?.focus({preventScroll:true});
  }
}
function addTaskLink(el,id){
  if(!el||!id||[...el.querySelectorAll('[data-task-link]')].some(b=>b.dataset.taskLink===id))return;
  const button=document.createElement('button');button.type='button';button.className='btn btn-sm task-link';button.dataset.taskLink=id;button.textContent='查看任务轨迹';
  button.addEventListener('click',()=>taskTimeline.open(id,button));el.append(button);
}
function trustedTaskMessageId(m){
  if(m?.sessionId==='task-fallback'&&m?.role==='assistant')return /^task-(?:result|interrupted|cancelled)-(.+)$/.exec(m.id)?.[1];
  if(m?.sessionId==='task-receipt'&&m?.role==='system')return /^task-receipt-(.+)$/.exec(m.id)?.[1];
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
    snapshot.set(t.id, {id:t.id,scopeId:t.scopeId,title:t.title,status,
      worker:t.status!=='queued'?t.workerAssignment:undefined});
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

function openGrowthDesk(slug) {
  switchView('work');
  void goalsView.selectDesk(slug);
}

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
    openGrowthDesk(b.dataset.openWs);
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
  $('toast-region').replaceChildren(el);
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
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText || `HTTP ${res.status}`), { status: res.status });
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
  $('btn-close-goals').innerHTML = ICONS.close;
  $('btn-close-preview').innerHTML = ICONS.close;
  $('btn-close-login').innerHTML = ICONS.close;
  document.querySelectorAll('[data-icon]').forEach((el) => { el.innerHTML = ICONS[el.dataset.icon] || ''; });
}

function switchView(name) {
  document.querySelectorAll('.nav-item, .view').forEach(el=>{el.classList.remove('active');if(el.classList.contains('nav-item'))el.removeAttribute('aria-current');});
  const nav=document.querySelector(`.nav-item[data-view="${name}"]`);nav?.classList.add('active');nav?.setAttribute('aria-current','page');
  $(`view-${name}`)?.classList.add('active');
  $('sidebar').classList.remove('open');
  $('drawer-backdrop').classList.remove('open');
  if (name === 'memory') void refreshMemory();
  if (name === 'ops') void Promise.all([refreshStatus(), refreshOps()]);
  if (name === 'work') {
    document.querySelector('.goal-work-page').scrollTop=0;
    void Promise.all([goalsView.refresh(),workerView.refresh()]);
  }
}

function openPreview(title, content, mode = 'text') {
  $('preview-title').textContent = title;
  const preEl = $('preview-body');
  const mdEl = $('preview-md');
  const imgEl = $('preview-image');
  const vidEl = $('preview-video');
  preEl.classList.toggle('hidden', mode !== 'text');
  mdEl.classList.toggle('hidden', mode !== 'markdown');
  imgEl.classList.toggle('hidden', mode !== 'image');
  vidEl.classList.toggle('hidden', mode !== 'video');
  if (mode !== 'video') {
    vidEl.pause();
    vidEl.removeAttribute('src');
    vidEl.load();
  }
  if (mode === 'image') {
    imgEl.src = content;
    imgEl.alt = title;
  } else if (mode === 'video') {
    imgEl.removeAttribute('src');
    vidEl.src = content;
  } else if (mode === 'markdown') {
    imgEl.removeAttribute('src');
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
  const [{ status, usage }, settingsRes, ctrlRes] = await Promise.all([
    api('/api/usage'),
    api('/api/settings'),
    api('/api/scheduler-control').catch(() => null),
  ]);
  const ctrl = ctrlRes?.control;
  const stopBanner = $('scheduler-stop-banner');
  const resumeBtn = $('btn-emergency-resume');
  const stopped = ctrl?.state === 'stopped';
  if (resumeBtn) resumeBtn.classList.toggle('hidden', !stopped);
  if (stopBanner) {
    stopBanner.classList.toggle('hidden', !stopped);
    if (stopped) {
      stopBanner.innerHTML = '';
      const txt = document.createElement('div');
      txt.className = 'auth-banner-text';
      const strong = document.createElement('strong');
      strong.textContent = '调度已急停 · 已阻止新任务';
      const span = document.createElement('span');
      span.textContent = `仍在收尾 ${ctrl.finishingCount || 0} 项 · 待核实 ${ctrl.needsCheckCount || 0} 项（重启不自动解除）`;
      txt.append(strong, span);
      stopBanner.appendChild(txt);
    } else {
      stopBanner.innerHTML = '';
    }
  }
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

  updateUsage(usage);
}

let latestLoginRequests = [];
let latestSites = [];

async function refreshApprovals() {
  const [{ approvals }, loginRes] = await Promise.all([api('/api/approvals'), api('/api/login-requests')]);
  const requests = loginRes.requests || [];
  const goalPending=$('goal-pending-count');
  if(goalPending){goalPending.textContent=String(approvals.length);goalPending.classList.toggle('hidden',approvals.length===0);}
  latestLoginRequests = requests;
  const bar = $('approvals-bar');
  bar.classList.toggle('hidden', approvals.length === 0 && requests.length === 0);
  const approvalHtml = approvalCards(approvals);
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
  bindApprovalCards(bar, approvals, {api, showToast,
    onResolved: () => Promise.all([refreshApprovals(), goalsView.refresh(), refreshStatus()])});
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
  memory.setScopes(chatScopes);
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
  const pending = [...logEl.querySelectorAll('[data-pending-chat]')].filter((el) => !savedIds.has(el.dataset.pendingChat));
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
    const bubble=appendBubble(m.role === 'system' ? 'meta' : m.role, m.content, m.id);
    addTaskLink(bubble,trustedTaskMessageId(m));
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

const memory = initMemoryView({ api, workBody, showToast, openPreview, openRestrictions:()=>openSettings('approvals',{tab:'restrictions'}) });
const refreshMemory = memory.refresh;
const { refreshActivity: refreshOps, updateUsage } = initGrowthView({
  api, showToast, refreshMemory, refreshStatus,
  onUrgent(items) { activeNotices = items; renderNoticeBar(); },
  openDesk: openGrowthDesk,
});

hydrateIcons();
wireLightDismissFallback($('settings-dialog'));
wireLightDismissFallback($('goals-dialog'));
wireLightDismissFallback($('mem-dialog'));
wireLightDismissFallback($('growth-detail'));
wireLightDismissFallback($('growth-skill'));
wireLightDismissFallback($('preview-dialog'));
wireLightDismissFallback($('work-dialog'));
const settingsModal = initSettingsModal(api, refreshStatus, showToast, (rec) => {
  if ($('settings-dialog').open) $('settings-dialog').close();
  void refreshApprovals();
  loginModal.openRequest(rec);
});
let goalCenter,goalOpenVersion=0;
async function prefillGoalChat(goal,{verbatim=false}={}){
  if ($('goals-dialog').open) $('goals-dialog').close();
  switchView('chat');
  await switchChatScope('main').catch(err=>showToast(err.message));
  const input=$('chat-input'),existing=input.value.trim();
  input.value=(existing?existing+'\n\n':'')+(verbatim?goal:'我想交给你做这件事：'+goal+'。请先帮我规划并确认授权边界。');
  input.dispatchEvent(new Event('input',{bubbles:true}));input.focus();
}
async function openGoals(focus){
  const dialog=$('goals-dialog'),root=$('goals-root');
  if($('settings-dialog').open)$('settings-dialog').close();
  if(!dialog.open)dialog.showModal();
  const seq=++goalOpenVersion;
  goalCenter=undefined;root.textContent='正在读取你的目标…';
  const [emailRes,wsRes]=await Promise.all([
    api('/api/emails').catch(error=>({accounts:[],error:error.message})),
    api('/api/workstreams').catch(error=>({workstreams:[],error:error.message})),
  ]);
  if(seq!==goalOpenVersion||!dialog.open)return;
  goalCenter=renderPermissionCenter(root,{api,showToast,emails:emailRes.accounts||[],workstreams:wsRes.workstreams||[],
    emailsError:emailRes.error,workstreamsError:wsRes.error,focus,onResolved:refreshApprovals,openChat:prefillGoalChat});
}
$('goals-dialog').addEventListener('close',()=>{goalOpenVersion++;goalCenter=undefined;});

const openWorkInChat = async (ws) => {
  switchView('chat');
  await switchChatScope(`ws:${ws.slug}`);
  $('chat-input').focus();
};
const workStore = createWorkStore({ api });
const inspectorPane = initWorkInspectorPane({
  root: $('work-inspector-pane'),
  api,
  workStore,
  showToast,
  openPreview,
  openWorkInChat,
  openTask:(id,source)=>taskTimeline.open(id,source),
  onTrigger: (ws) => goalsView.runAction('trigger', ws),
  onEdit: (ws) => goalsView.runAction('edit', ws),
  onEditWake: (ws) => goalsView.runAction('edit-wake', ws),
  onClearWait: (ws) => goalsView.runAction('clear-wait', ws),
  onTogglePause: (ws) => goalsView.runAction('pause', ws),
  onToggleArchive: (ws) => goalsView.runAction('archive', ws),
  onOpenLogin: (ws, platform) => {
    const scope = `ws:${ws.slug}`;
    const pLower = String(platform || '').trim().toLowerCase();
    const pending = latestLoginRequests.find((r) => r.scopeId === scope && (!pLower || r.site.toLowerCase().includes(pLower)))
      || latestLoginRequests.find((r) => r.scopeId === scope);
    if (pending) loginModal.openRequest(pending);
    else loginModal.openQuickStart(platform || ws.platforms?.[0] || '');
  },
  onOpenLiveBrowser: (ws) => loginModal.openLiveBrowser(ws?.slug),
  onOpenApprovals: () => {
    openSettings('approvals',{tab:'pending'});
  },
});
const goalsView = initGoalsView({
  api,
  workStore,
  showToast,
  openPreview,
  inspectorPane,
  onAfterMemoryChange: refreshMemory,
  openDecisions:focus=>void openGoals(focus),
  openDiscussion:goal=>void prefillGoalChat(goal.objective||goal.title),
  openWorker:id=>{switchView('work');if(id)void workerView.focusWorker(id);else $('work-office-heading').scrollIntoView({block:'start'});},
  openTask:(id,source)=>taskTimeline.open(id,source),
});
const workerView=renderWorkerPool($('worker-pool'),{api,showToast,openTask:(id,source)=>taskTimeline.open(id,source),openConnections:()=>openSettings('engines'),
  openGoal:id=>{switchView('work');void goalsView.focusGoal(id);},onChanged:()=>goalsView.refresh(),
  onCount:n=>{$('badge-work').textContent=n==null?'':String(n);$('badge-work').classList.toggle('hidden',!n);},
});
const taskTimeline=createTaskTimeline({api,showToast,
  openGoal:id=>{switchView('work');void goalsView.focusGoal(id);},
  openWorker:id=>{switchView('work');void workerView.focusWorker(id);},
  openDecisions:()=>void openGoals({tab:'pending'}),
});
$('chat-active-tasks')?.addEventListener('click',e=>{const b=e.target instanceof Element?e.target.closest('[data-chat-task-link]'):null;if(b instanceof HTMLButtonElement)taskTimeline.open(b.dataset.chatTaskLink,b);});
const loginModal = initLoginModal({
  dialog: $('login-dialog'),
  body: $('login-dialog-body'),
  closeBtn: $('btn-close-login'),
  api,
  showToast,
  onChanged: () => Promise.all([refreshApprovals(), goalsView.refresh(), refreshStatus(), settingsModal.refreshIfOpen?.()]),
  getSites: () => latestSites,
  getScopeId: () => activeScopeId,
});
const openSettings = (section, focus) => {
  if (section==='approvals'||section==='mailMandates') {void openGoals(focus);return;}
  $('settings-dialog').showModal(); void settingsModal.render(section, focus);
};
document.addEventListener('click', e => {
  const target = e.target.closest('[data-model-scope]');
  if (target) openSettings('engines', { slug: target.dataset.modelScope, lane: 'task' });
});

document.querySelectorAll('.nav-item[data-view]').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));
$('btn-show-workers').addEventListener('click', () => {
  $('work-office-heading').focus({preventScroll:true});
  $('work-office-heading').scrollIntoView({block:'start'});
});
$('btn-show-tasks').addEventListener('click', () => {
  $('work-heading').focus({preventScroll:true});
  document.querySelector('.goal-work-page').scrollTop=0;
});
$('btn-open-drawer').addEventListener('click', () => { $('sidebar').classList.add('open'); $('drawer-backdrop').classList.add('open'); });
const closeDrawer = () => { $('sidebar').classList.remove('open'); $('drawer-backdrop').classList.remove('open'); };
$('btn-close-drawer').addEventListener('click', closeDrawer);
$('drawer-backdrop').addEventListener('click', closeDrawer);
$('btn-open-settings').addEventListener('click', () => openSettings());
$('btn-open-goals').addEventListener('click',()=>{closeDrawer();void openGoals();});
$('btn-discuss-new-goal').addEventListener('click',async()=>{
  const mode=goalsView.taskMode();
  switchView('chat');await switchChatScope('main').catch(err=>showToast(err.message));
  const input=$('chat-input');
  if(!input.value.trim()&&mode!=='runs'){
    input.value=mode==='recurring'?'我想交给你一个长期任务：':'我想交给你一个临时任务：';
    input.dispatchEvent(new Event('input',{bubbles:true}));
  }
  input.focus();
});
$('btn-close-goals').addEventListener('click',()=> $('goals-dialog').close());
$('btn-mobile-settings').addEventListener('click', () => openSettings());
$('btn-composer-engine').addEventListener('click', () => openSettings('engines',
  activeScopeId.startsWith('ws:') ? { slug: activeScopeId.slice(3), lane: 'chat' } : undefined));
$('btn-composer-persona')?.addEventListener('click', () => openSettings('persona'));
$('btn-composer-login').addEventListener('click', () => {
  const pending = latestLoginRequests.find((rec) => isActiveScopeEvent(rec.scopeId));
  if (pending) loginModal.openRequest(pending);
  else loginModal.openQuickStart();
});
$('btn-open-live-browser')?.addEventListener('click', () => loginModal.openLiveBrowser(goalsView.selectedSlug()));
$('btn-close-settings').addEventListener('click', () => $('settings-dialog').close());
$('btn-close-preview').addEventListener('click', () => $('preview-dialog').close());
$('preview-dialog').addEventListener('close', () => {
  const vidEl = $('preview-video');
  vidEl.pause();
  vidEl.removeAttribute('src');
  vidEl.load();
});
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
  appendPending(text, attachments, requestId) {
    const bubble = appendBubble('user', text || '请查看我发送的图片/附件。', undefined, attachments);
    bubble.dataset.pendingChat = requestId || 'true';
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

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy-idx]');
  if (!btn) return;
  try {
    await navigator.clipboard.writeText(btn.closest('.code-wrap').querySelector('code').textContent);
  } catch {
    showToast('无法复制，请手动选择代码');
    return;
  }
  btn.textContent = '已复制';
  setTimeout(() => { btn.textContent = '复制'; }, 1200);
});

$('btn-stop').addEventListener('click', async () => {
  const result = await api('/api/chat/stop', { method: 'POST', body: JSON.stringify({ scopeId: activeScopeId }) });
  showToast(result.stopped ? '已停止当前对话' : '当前对话没有运行中的回复');
});
$('btn-emergency').addEventListener('click', async () => {
  if (!window.confirm('确认停止对话并持久化急停所有后台自动运行？')) return;
  const r = await api('/api/emergency-stop', { method: 'POST' });
  showToast(`已阻止新任务，取消 ${r.cancelledTasks} 个后台任务`);
  await Promise.all([goalsView.refresh(),workerView.refresh(), refreshApprovals(), refreshStatus()]);
});
$('btn-emergency-resume')?.addEventListener('click', async () => {
  if (!window.confirm('确认恢复自动运行？仅重新验过的安全待办与新事件将被调度，不会重放旧审批。')) return;
  await api('/api/emergency-resume', { method: 'POST' });
  showToast('已恢复自动调度');
  await Promise.all([goalsView.refresh(),workerView.refresh(), refreshApprovals(), refreshStatus()]);
});

function bindSseStream(stream) {
  stream.addEventListener('chat.route', (e) => {
    const { scopeId, messageId, stage, label, status, durationMs, detail } = JSON.parse(e.data);
    if (!isActiveScopeEvent(scopeId)) return;
    const entry = ensureAssistantBubble(messageId);
    if (!entry) return;
    const det = entry.el.querySelector('.trace-details');
    if (det) { det.classList.remove('hidden'); }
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
  stream.addEventListener('chat.thought',e=>{
    const {scopeId,messageId}=JSON.parse(e.data);
    if(!isActiveScopeEvent(scopeId))return;
    const entry=ensureAssistantBubble(messageId);
    if(entry&&!entry.raw){entry.el.querySelector('.md-body').innerHTML='<span class="muted small">正在整理回复…</span>';}
  });
  stream.addEventListener('chat.tool', (e) => {
    const { scopeId, messageId, title, status } = JSON.parse(e.data);
    if (!isActiveScopeEvent(scopeId)) return;
    const entry = ensureAssistantBubble(messageId);
    const det = entry?.el.querySelector('.trace-details');
    if (det) {
      det.classList.remove('hidden');
      det.querySelector('.trace-log').textContent += `\n[工具] ${title} -> ${status}`;
      $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
    }
  });
  stream.addEventListener('chat.done', (e) => {
    const { scopeId, taskId, messageId, content, traceUrl, durationMs, ttftMs, inputTokens, outputTokens, thoughtTokens, model } = JSON.parse(e.data);
    markTaskDelivered(taskId);
    if (scopeId?.startsWith('ws:')) void workStore.refreshDetailIfSelected(scopeId.slice(3));
    if (!isActiveScopeEvent(scopeId)) { void refreshScopes(); return; }
    const entry = ensureAssistantBubble(messageId);
    if (entry) {
      addTaskLink(entry.el,taskId);entry.raw = content;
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
      void Promise.all([refreshHistory(), hydrateActiveChatTasks(), refreshApprovals(), refreshStatus(), refreshOps(), goalsView.refresh(), workerView.refresh()]);
    }
  });
  stream.addEventListener('worker.updated',()=>{workerView.scheduleRefresh();goalsView.scheduleGoalRefresh();});
  stream.addEventListener('system.emergency_stop',()=>{workerView.scheduleRefresh();void refreshStatus();});
  stream.addEventListener('workstream.activity', (e) => {
    goalsView.handleLiveActivity(JSON.parse(e.data));
  });
  stream.addEventListener('mission.updated', (e) => {
    let status = '';
    try { status = JSON.parse(e.data)?.status || ''; } catch {}
    if (status === 'promoted') goalsView.scheduleRefresh();
    else goalsView.scheduleMissionsRefresh();
  });
  stream.addEventListener('task.created', e => {
    taskTimeline.schedule(JSON.parse(e.data).taskId);void hydrateActiveChatTasks();
    goalsView.scheduleRefresh();workerView.scheduleRefresh();
  });
  stream.addEventListener('task.progress',e=>{const d=JSON.parse(e.data);taskTimeline.schedule(d.taskId);});
  stream.addEventListener('task.updated', e => {
    taskTimeline.schedule(JSON.parse(e.data).taskId);void Promise.all([hydrateActiveChatTasks(), refreshStatus()]);
    workStore.scheduleRefresh(120);workerView.scheduleRefresh();
  });
  stream.addEventListener('task.cancelled', (e) => {
    const {taskId}=JSON.parse(e.data);markTaskDelivered(taskId);workerView.scheduleRefresh();taskTimeline.schedule(taskId);
  });
  stream.addEventListener('task.completed', (e) => {
    workerView.scheduleRefresh();
    const { receipt } = JSON.parse(e.data);
    taskTimeline.schedule(receipt.taskId);void hydrateActiveChatTasks();
    const stText = RUN_STATUS_LABELS[receipt.status] || receipt.status;
    if (isActiveScopeEvent(receipt.scopeId) && !deliveredTasks.has(receipt.taskId)) {
      const title=activeChatTasks.get(receipt.taskId)?.title||'后台任务';
      const msg=`${title} · ${receipt.status==='done'?'已取得执行回执':stText}`;
      const pill=appendBubble('meta',msg);addTaskLink(pill,receipt.taskId);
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
    void refreshScopes();
    goalsView.scheduleRefresh();
  });
  const refreshApprovalViews = e => {
    taskTimeline.schedule(JSON.parse(e.data).taskId);void refreshApprovals();
    if ($("goals-dialog").open) goalCenter?.refresh();
    goalsView.scheduleGoalRefresh?.();workerView.scheduleRefresh();
  };
  stream.addEventListener('task.approval_needed', refreshApprovalViews);
  stream.addEventListener('task.approval_resolved', refreshApprovalViews);
  stream.addEventListener('memory.updated', () => {
    void Promise.all([refreshMemory(), refreshScopes()]);
    goalsView.scheduleRefresh();
  });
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
    void refreshOps();
    goalsView.scheduleRefresh();
  });
  stream.addEventListener('evolution.updated', refreshOps);
  stream.addEventListener('login.requested', (e) => {
    const rec = JSON.parse(e.data);
    void refreshApprovals();
    settingsModal.refreshIfOpen?.();
    if (isActiveScopeEvent(rec.scopeId) && !$('settings-dialog').open && !$('preview-dialog').open && !$('login-dialog').open) loginModal.openRequest(rec);
    else showToast(`需要登录 ${rec.site}，请点击顶部横幅`);
  });
  stream.addEventListener('login.resolved', (e) => {
    const d = JSON.parse(e.data);
    loginModal.closeIfMatch(d.id);
    void refreshApprovals();
    settingsModal.refreshIfOpen?.();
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
  if (img) {
    openPreview(img.dataset.previewTitle || img.alt || '图片预览', img.dataset.previewSrc || img.src, 'image');
    return;
  }
  const vidBtn = e.target?.closest?.('button[data-preview-video]');
  if (vidBtn) {
    openPreview(vidBtn.dataset.previewTitle || '视频预览', vidBtn.dataset.previewVideo, 'video');
    return;
  }
  const docLink = e.target?.closest?.('a[data-artifact-preview]');
  if (docLink && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    const rel = decodeURIComponent(docLink.dataset.artifactPreview || '');
    const title = docLink.dataset.previewTitle || rel.split('/').pop() || '文档预览';
    api(`/api/artifacts?path=${encodeURIComponent(rel)}`)
      .then((d) => openPreview(title, d.content || '', /\.(?:md|markdown)$/i.test(rel) ? 'markdown' : 'text'))
      .catch((err) => showToast(err.message || '文档读取失败'));
  }
});

Promise.all([refreshHistory(), refreshScopes(), refreshApprovals(), hydrateActiveChatTasks(), goalsView.refresh(), workerView.refresh(), refreshOps(), refreshStatus()])
  .then(([, , requests]) => {
    if (requests?.length && !$('settings-dialog').open && !$('preview-dialog').open && !$('login-dialog').open) {
      loginModal.openRequest(requests[0]);
    }
  })
  .catch(console.error);

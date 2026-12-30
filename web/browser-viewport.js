import { escapeHtml } from './markdown.js';

const PASSTHROUGH_KEYS = new Set([
  'Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'Home', 'End',
  'PageUp', 'PageDown', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown',
]);

const MODE_LABEL = { xvfb: 'Xvfb 后台渲染', headless: '无头后台引擎', desktop: '桌面渲染窗口' };

export function mountBrowserViewport(container, { api: request, scope = 'main', loginId, initialUrl = '', initialTargetId, showToast, autoStart = true, onStatusChange }) {
  const route = (url) => url + (url.includes('?') ? '&' : '?') + new URLSearchParams(loginId ? { login: loginId } : { scope });
  const api = (url, options) => request(route(url), options);
  const emitStatus = (status) => { try { onStatusChange?.(status); } catch {} };
  let destroyed = false;
  let es = null;
  let currentTargetId = null;
  let frameTargetId = null;
  let selectionVersion = 0;
  let selecting = false;
  let lastDragPos = null;
  let dragTargetId = null;
  let dragging = false;
  let moved = false;
  let lastMoveSentAt = 0;
  let imgBusy = false;
  let pendingFrame = null;
  let passMasked = false;
  const img = new Image();

  container.innerHTML = `
    <div class="bv-shell">
      <div class="bv-tabs-row">
        <div class="bv-tabs" role="tablist" aria-label="浏览器标签页"></div>
        <button type="button" class="bv-new-tab" title="新建标签页" aria-label="新建标签页">+</button>
        <span class="bv-mode-badge">连接中...</span>
      </div>
      <div class="bv-toolbar">
        <button type="button" class="btn btn-sm bv-back" title="后退" aria-label="后退">←</button>
        <button type="button" class="btn btn-sm bv-fwd" title="前进" aria-label="前进">→</button>
        <button type="button" class="btn btn-sm bv-reload" title="刷新" aria-label="刷新">↻</button>
        <input type="url" class="bv-url" placeholder="https://..." autocorrect="off" autocapitalize="none" spellcheck="false" aria-label="网页地址" />
        <button type="button" class="btn btn-sm bv-go">前往</button>
        <button type="button" class="btn btn-sm bv-launch">启动/重连</button>
      </div>
      <div class="bv-stage">
        <canvas class="bv-canvas" tabindex="0" width="1180" height="820" aria-label="实时浏览器交互画布"></canvas>
        <div class="bv-overlay">正在启动 Kith 内置浏览器...</div>
      </div>
      <div class="bv-input-bar">
        <input type="text" class="bv-text-input" placeholder="输入或粘贴账号、密码、验证码、中文，按 Enter 发送到当前网页焦点" autocomplete="off" />
        <button type="button" class="btn btn-sm bv-mask-btn" title="隐藏/显示输入内容">隐藏明文</button>
        <button type="button" class="btn btn-sm bv-send-text">发送到网页</button>
        <button type="button" class="btn btn-sm bv-send-enter">回车</button>
        <button type="button" class="btn btn-sm bv-send-bs">退格</button>
      </div>
    </div>
  `;

  const tabsEl = container.querySelector('.bv-tabs');
  const modeEl = container.querySelector('.bv-mode-badge');
  const urlInput = container.querySelector('.bv-url');
  const canvas = container.querySelector('.bv-canvas');
  const ctx = canvas.getContext('2d');
  const overlayEl = container.querySelector('.bv-overlay');
  const textInput = container.querySelector('.bv-text-input');
  const maskBtn = container.querySelector('.bv-mask-btn');

  function drawFrame(frame) {
    if (destroyed || selecting || !frame?.dataBase64 || frame.targetId !== currentTargetId) return;
    const version = selectionVersion;
    if (imgBusy) {
      pendingFrame = frame;
      return;
    }
    imgBusy = true;
    img.onload = () => {
      imgBusy = false;
      if (!destroyed && ctx && version === selectionVersion && frame.targetId === currentTargetId) {
        if (img.naturalWidth > 0 && (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight)) {
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        frameTargetId = frame.targetId;
        overlayEl.classList.add('hidden');
      }
      if (pendingFrame) {
        const next = pendingFrame;
        pendingFrame = null;
        drawFrame(next);
      }
    };
    img.onerror = () => { imgBusy = false; };
    img.src = `data:image/jpeg;base64,${frame.dataBase64}`;
  }

  function renderState(state) {
    if (destroyed || !state) return;
    const phase = state.phase || (state.activeTargetId ? 'attached' : 'offline');
    modeEl.textContent = state.running ? (MODE_LABEL[state.mode] || '后台运行中') : '未启动';
    modeEl.classList.toggle('ok', Boolean(state.running));
    currentTargetId = phase === 'attached' ? (state.activeTargetId || null) : null;
    const activeTab = currentTargetId ? ((state.tabs || []).find((t) => t.id === currentTargetId) || null) : null;
    if (document.activeElement !== urlInput) {
      urlInput.value = activeTab?.url || state.desiredUrl || initialUrl || '';
    }
    if (phase === 'recovering') {
      clearFrame(state.message || '目标标签已关闭，正在自动重新打开...');
    } else if (phase !== 'attached') {
      const msg = state.message || (!state.running ? '内置浏览器未启动，点击「启动/重连」开启' : '没有可操作的目标标签，请启动浏览器或重新选择');
      clearFrame(msg);
    }

    const modeName = MODE_LABEL[state.mode] || '后台浏览器';
    const statusMessage = state.message || (activeTab ? `已连接 ${modeName} · ${activeTab.title || activeTab.url}` : (!state.running ? '内置浏览器未启动' : '等待绑定目标标签页'));
    emitStatus({ phase, ready: phase === 'attached', message: statusMessage, activeTab, running: Boolean(state.running), mode: state.mode });

    tabsEl.innerHTML = (state.tabs || []).map((t) => `
      <div class="bv-tab ${t.active ? 'active' : ''}" data-tab-id="${escapeHtml(t.id)}">
        <span class="bv-tab-title" title="${escapeHtml(t.url)}">${escapeHtml(t.title || t.url)}</span>
        <button type="button" class="bv-tab-close" data-close-tab="${escapeHtml(t.id)}" aria-label="关闭标签">×</button>
      </div>
    `).join('') || '<span class="muted small">暂无页面</span>';

    tabsEl.querySelectorAll('[data-tab-id]').forEach((el) => el.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-close-tab]')) return;
      const tid = el.dataset.tabId;
      if (tid && tid !== currentTargetId) void switchTarget(tid);
    }));
    tabsEl.querySelectorAll('[data-close-tab]').forEach((btn) => btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void sendAction({ action: 'close_tab', targetId: btn.dataset.closeTab }, true);
    }));
  }

  function clearFrame(message) {
    frameTargetId = null;
    pendingFrame = null;
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    overlayEl.textContent = message;
    overlayEl.classList.remove('hidden');
  }

  function closeStream() {
    es?.close();
    es = null;
  }

  function connectStream(targetId) {
    if (destroyed) return;
    closeStream();
    if (!targetId && !initialUrl) {
      clearFrame('没有可操作的目标标签，请启动浏览器或重新选择');
      emitStatus({ phase: 'offline', ready: false, message: '没有可操作的目标标签，请点击「启动/重连」' });
      return;
    }
    let boundTargetId = targetId || null;
    const qs = new URLSearchParams();
    if (targetId) qs.set('targetId', targetId);
    if (initialUrl) qs.set('desiredUrl', initialUrl);
    const query = qs.toString();
    const stream = new EventSource(route(`/api/browser/stream${query ? `?${query}` : ''}`), { withCredentials: true });
    es = stream;
    stream.addEventListener('tabs', (e) => {
      if (es !== stream) return;
      try {
        const state = JSON.parse(e.data);
        const phase = state.phase || (state.activeTargetId ? 'attached' : 'offline');
        if (phase === 'attached' && state.activeTargetId && state.activeTargetId !== boundTargetId) {
          boundTargetId = state.activeTargetId;
          clearFrame('已切换或恢复目标页面，正在加载画面...');
        } else if (phase !== 'attached') {
          boundTargetId = null;
        }
        renderState(state);
      } catch {}
    });
    stream.addEventListener('frame', (e) => {
      if (es !== stream) return;
      try { drawFrame(JSON.parse(e.data)); } catch {}
    });
    stream.addEventListener('error', (e) => {
      if (es !== stream) return;
      let text = '实时画面已断开，正在重连';
      if (e.data) {
        try { text = JSON.parse(e.data).message || text; } catch {}
      }
      clearFrame(text);
      emitStatus({ phase: 'recovering', ready: false, message: text });
    });
  }

  function beginSelection(message) {
    selecting = true;
    closeStream();
    clearFrame(message);
    return ++selectionVersion;
  }

  function finishSelection(version, state) {
    if (destroyed || version !== selectionVersion) return;
    selecting = false;
    if (state?.activeTargetId !== currentTargetId) textInput.value = '';
    renderState(state);
    connectStream(state?.activeTargetId);
  }

  async function switchTarget(targetId) {
    await sendAction({ action: 'switch_tab', targetId }, true);
  }

  async function sendAction(payload, refreshStream = false) {
    if (destroyed || selecting) return null;
    const current = currentTargetId;
    const tabAction = ['new_tab', 'switch_tab', 'close_tab'].includes(payload.action);
    if (!tabAction && (!current || frameTargetId !== current)) return null;
    const version = refreshStream ? beginSelection('正在连接目标标签...') : selectionVersion;
    const body = payload.targetId || payload.action === 'new_tab' ? payload : { ...payload, targetId: current };
    try {
      const res = await api('/api/browser/action', { method: 'POST', body: JSON.stringify(body) });
      if (destroyed || version !== selectionVersion) return null;
      const state = res.state;
      if (payload.action === 'close_tab' && payload.targetId !== current && state?.tabs?.some((tab) => tab.id === current)) {
        state.activeTargetId = current;
        state.tabs.forEach((tab) => { tab.active = tab.id === current; });
      }
      if (refreshStream) finishSelection(version, state);
      else renderState(state);
      return state || null;
    } catch (err) {
      if (version === selectionVersion && !destroyed) {
        if (refreshStream) {
          selecting = false;
          currentTargetId = null;
        }
        clearFrame(`操作失败：${err.message}`);
        showToast?.(`操作失败：${err.message}`);
      }
      return null;
    }
  }

  async function launchOrReconnect(targetId) {
    if (destroyed) return;
    const version = beginSelection('正在启动或连接 Kith 内置浏览器...');
    emitStatus({ phase: 'connecting', ready: false, message: '正在连接内置浏览器并打开目标页面...' });
    try {
      const url = initialUrl || urlInput.value.trim();
      const body = { ...(targetId ? { targetId } : {}), ...(url ? { url } : {}) };
      const { state } = await api('/api/browser/open', { method: 'POST', body: JSON.stringify(body) });
      finishSelection(version, state);
    } catch (err) {
      if (destroyed || version !== selectionVersion) return;
      selecting = false;
      currentTargetId = null;
      clearFrame(`启动失败：${err.message}`);
      emitStatus({ phase: 'failed', ready: false, message: `连接内置浏览器失败：${err.message}` });
      showToast?.(`启动浏览器失败：${err.message}`);
    }
  }

  function toCanvasCoords(ev) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / (rect.width || canvas.width);
    const scaleY = canvas.height / (rect.height || canvas.height);
    return {
      x: Math.max(0, Math.min(canvas.width, Math.round((ev.clientX - rect.left) * scaleX))),
      y: Math.max(0, Math.min(canvas.height, Math.round((ev.clientY - rect.top) * scaleY))),
    };
  }

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('mousedown', (e) => {
    if (!frameTargetId) return;
    canvas.focus();
    dragTargetId = frameTargetId;
    dragging = true;
    moved = false;
    lastDragPos = toCanvasCoords(e);
  });
  window.addEventListener('mousemove', onWindowMove);
  window.addEventListener('mouseup', onWindowUp);

  function onWindowMove(e) {
    if (!dragging || !lastDragPos || destroyed || frameTargetId !== dragTargetId) return;
    const pos = toCanvasCoords(e);
    if (!moved && Math.hypot(pos.x - lastDragPos.x, pos.y - lastDragPos.y) <= 4) return;
    if (!moved) {
      moved = true;
      void sendAction({ action: 'mouse_down', x: lastDragPos.x, y: lastDragPos.y, button: 'left' });
    }
    const now = Date.now();
    if (now - lastMoveSentAt < 45) return;
    lastMoveSentAt = now;
    void sendAction({ action: 'mouse_move', x: pos.x, y: pos.y, buttons: 1 });
  }

  function onWindowUp(e) {
    if (!dragging || destroyed) return;
    dragging = false;
    if (!dragTargetId || frameTargetId !== dragTargetId) return;
    const pos = toCanvasCoords(e);
    const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
    if (moved) void sendAction({ action: 'mouse_up', x: pos.x, y: pos.y, button: button === 'right' ? 'right' : 'left' });
    else void sendAction({ action: 'click', x: pos.x, y: pos.y, button, clickCount: e.detail >= 2 ? 2 : 1 });
    lastDragPos = null;
  }

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const pos = toCanvasCoords(e);
    void sendAction({ action: 'wheel', x: pos.x, y: pos.y, deltaX: e.deltaX, deltaY: e.deltaY });
  }, { passive: false });

  canvas.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (PASSTHROUGH_KEYS.has(e.key)) {
      e.preventDefault();
      void sendAction({ action: 'key', key: e.key });
    } else if (e.key.length === 1) {
      e.preventDefault();
      void sendAction({ action: 'text', text: e.key });
    }
  });

  container.querySelector('.bv-back').addEventListener('click', () => void sendAction({ action: 'back' }, true));
  container.querySelector('.bv-fwd').addEventListener('click', () => void sendAction({ action: 'forward' }, true));
  container.querySelector('.bv-reload').addEventListener('click', () => void sendAction({ action: 'reload' }, true));
  container.querySelector('.bv-launch').addEventListener('click', () => void launchOrReconnect());
  container.querySelector('.bv-new-tab').addEventListener('click', () => void sendAction({ action: 'new_tab', url: 'https://www.baidu.com/' }, true));

  const submitUrl = () => {
    const u = urlInput.value.trim();
    if (u) void sendAction({ action: 'navigate', url: /^https?:\/\//i.test(u) ? u : `https://${u}` }, true);
  };
  container.querySelector('.bv-go').addEventListener('click', submitUrl);
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitUrl(); } });

  const submitText = async () => {
    const val = textInput.value;
    if (!val) return;
    const sent = await sendAction({ action: 'text', text: val });
    if (sent && textInput.value === val) textInput.value = '';
  };
  container.querySelector('.bv-send-text').addEventListener('click', submitText);
  container.querySelector('.bv-send-enter').addEventListener('click', () => void sendAction({ action: 'key', key: 'Enter' }));
  container.querySelector('.bv-send-bs').addEventListener('click', () => void sendAction({ action: 'key', key: 'Backspace' }));
  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitText(); }
  });
  maskBtn.addEventListener('click', () => {
    passMasked = !passMasked;
    textInput.type = passMasked ? 'password' : 'text';
    maskBtn.textContent = passMasked ? '显示明文' : '隐藏明文';
  });

  if (autoStart) void launchOrReconnect(initialTargetId);
  else void api('/api/browser/state').then((r) => { renderState(r.state); connectStream(r.state?.activeTargetId); }).catch(() => undefined);

  return {
    launch: launchOrReconnect,
    destroy() {
      destroyed = true;
      window.removeEventListener('mousemove', onWindowMove);
      window.removeEventListener('mouseup', onWindowUp);
      closeStream();
    },
  };
}

import { escapeHtml } from './markdown.js';

const PASSTHROUGH_KEYS = new Set([
  'Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'Home', 'End',
  'PageUp', 'PageDown', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown',
]);

const MODE_LABEL = { xvfb: 'Xvfb 后台渲染', headless: '无头后台引擎', desktop: '桌面渲染窗口' };

export function mountBrowserViewport(container, { api, initialUrl = '', showToast, autoStart = true }) {
  let destroyed = false;
  let es = null;
  let currentTargetId = null;
  let lastDragPos = null;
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
    if (destroyed || !frame?.dataBase64) return;
    if (imgBusy) {
      pendingFrame = frame;
      return;
    }
    imgBusy = true;
    img.onload = () => {
      imgBusy = false;
      if (!destroyed && ctx) {
        if (img.naturalWidth > 0 && (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight)) {
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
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
    modeEl.textContent = state.running ? (MODE_LABEL[state.mode] || '后台运行中') : '未启动';
    modeEl.classList.toggle('ok', Boolean(state.running));
    if (!state.running) {
      overlayEl.textContent = '内置浏览器未启动，点击「启动/重连」开启';
      overlayEl.classList.remove('hidden');
    }
    if (state.activeTargetId) currentTargetId = state.activeTargetId;
    const activeTab = (state.tabs || []).find((t) => t.active) || state.tabs?.[0];
    if (activeTab && document.activeElement !== urlInput) urlInput.value = activeTab.url || '';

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

  function connectStream(targetId) {
    if (destroyed) return;
    if (es) { es.close(); es = null; }
    const qs = targetId ? `?targetId=${encodeURIComponent(targetId)}` : '';
    es = new EventSource(`/api/browser/stream${qs}`, { withCredentials: true });
    es.addEventListener('tabs', (e) => {
      try { renderState(JSON.parse(e.data)); } catch {}
    });
    es.addEventListener('frame', (e) => {
      try { drawFrame(JSON.parse(e.data)); } catch {}
    });
    es.addEventListener('error', (e) => {
      if (e.data) {
        try {
          const msg = JSON.parse(e.data).message;
          if (msg) overlayEl.textContent = msg;
        } catch {}
      }
    });
  }

  async function switchTarget(tid) {
    currentTargetId = tid;
    await sendAction({ action: 'switch_tab', targetId: tid }, true);
    connectStream(tid);
  }

  async function sendAction(payload, refreshStream = false) {
    if (destroyed) return null;
    try {
      const body = currentTargetId && !payload.targetId ? { targetId: currentTargetId, ...payload } : payload;
      const res = await api('/api/browser/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.state) {
        const prev = currentTargetId;
        renderState(res.state);
        if (refreshStream && res.state.activeTargetId && res.state.activeTargetId !== prev) {
          connectStream(res.state.activeTargetId);
        }
      }
      return res.state || null;
    } catch (err) {
      showToast?.(`操作失败：${err.message}`);
      return null;
    }
  }

  async function launchOrReconnect() {
    overlayEl.textContent = '正在启动 Kith 内置浏览器...';
    overlayEl.classList.remove('hidden');
    try {
      const targetUrl = urlInput.value.trim() || initialUrl || '';
      const res = await api('/api/browser/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(targetUrl ? { url: targetUrl } : {}),
      });
      if (res.state) {
        renderState(res.state);
        connectStream(res.state.activeTargetId);
      }
    } catch (err) {
      overlayEl.textContent = `启动失败：${err.message}`;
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
    canvas.focus();
    dragging = true;
    moved = false;
    lastDragPos = toCanvasCoords(e);
  });
  window.addEventListener('mousemove', onWindowMove);
  window.addEventListener('mouseup', onWindowUp);

  function onWindowMove(e) {
    if (!dragging || !lastDragPos || destroyed) return;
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

  container.querySelector('.bv-back').addEventListener('click', () => void sendAction({ action: 'back' }));
  container.querySelector('.bv-fwd').addEventListener('click', () => void sendAction({ action: 'forward' }));
  container.querySelector('.bv-reload').addEventListener('click', () => void sendAction({ action: 'reload' }));
  container.querySelector('.bv-launch').addEventListener('click', () => void launchOrReconnect());
  container.querySelector('.bv-new-tab').addEventListener('click', () => void sendAction({ action: 'new_tab', url: 'https://www.baidu.com/' }, true));

  const submitUrl = () => {
    const u = urlInput.value.trim();
    if (u) void sendAction({ action: 'navigate', url: /^https?:\/\//i.test(u) ? u : `https://${u}` });
  };
  container.querySelector('.bv-go').addEventListener('click', submitUrl);
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitUrl(); } });

  const submitText = () => {
    const val = textInput.value;
    if (!val) return;
    textInput.value = '';
    void sendAction({ action: 'text', text: val });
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

  if (autoStart) void launchOrReconnect();
  else void api('/api/browser/state').then((r) => { renderState(r.state); connectStream(r.state?.activeTargetId); }).catch(() => undefined);

  return {
    launch: launchOrReconnect,
    destroy() {
      destroyed = true;
      window.removeEventListener('mousemove', onWindowMove);
      window.removeEventListener('mouseup', onWindowUp);
      if (es) { es.close(); es = null; }
    },
  };
}

import { mountBrowserViewport } from './browser-viewport.js';
import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';

const FALLBACK_SITES = [
  { site: 'GitHub', url: 'https://github.com/', secretPrefix: 'GITHUB' },
  { site: 'Gitee', url: 'https://gitee.com/', secretPrefix: 'GITEE' },
  { site: 'CSDN', url: 'https://mp.csdn.net/', secretPrefix: 'CSDN' },
  { site: 'X', url: 'https://x.com/', secretPrefix: 'X' },
];

export function initLoginModal({ dialog, body, closeBtn, api, showToast, onChanged, getSites, getScopeId }) {
  let activeId = null;
  let activeViewport = null;
  const titleEl = dialog.querySelector('#login-dialog-title');

  function cleanupViewport() {
    if (activeViewport) {
      activeViewport.destroy();
      activeViewport = null;
    }
  }

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
    dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) dialog.close('dismiss'); });
  }

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    cleanupViewport();
  });

  closeBtn.addEventListener('click', () => dialog.close('dismiss'));

  function renderBrowserStatus(box, status) {
    const phase = status?.phase || (status?.ready ? 'attached' : 'connecting');
    if (phase === 'attached') {
      box.className = 'login-status-pill ok';
      box.innerHTML = `${ICONS.check}<span>${escapeHtml(status?.message || '已连接内置浏览器并打开目标页面')}</span>`;
    } else if (phase === 'connecting' || phase === 'recovering') {
      box.className = 'login-status-pill';
      box.innerHTML = `<span>⏳ ${escapeHtml(status?.message || '正在连接内置浏览器并打开目标页面...')}</span>`;
    } else {
      box.className = 'login-status-pill warn';
      box.innerHTML = `${ICONS.alert}<span>${escapeHtml(status?.message || '内置浏览器尚未就绪，请点击「重连 / 切换页面」')}</span>`;
    }
  }

  function openRequest(rec) {
    cleanupViewport();
    activeId = rec.id;
    if (titleEl) titleEl.textContent = `网站登录 · ${rec.site}`;
    dialog.classList.add('modal-browser');
    const actionUrl = `/api/login-requests/${encodeURIComponent(rec.id)}/complete`;
    body.innerHTML = `
      <div class="login-site-meta">
        <div class="row-actions">
          <span class="badge-pill badge-ok">${escapeHtml(rec.site)}</span>
          <a href="${escapeHtml(rec.url)}" target="_blank" rel="noopener noreferrer" class="trace-link">${escapeHtml(rec.url)} ↗</a>
        </div>
        <p class="muted small">${escapeHtml(rec.reason)}</p>
        <div id="login-browser-status" class="login-status-pill" role="status" aria-live="polite"></div>
      </div>

      <div id="login-live-viewport"></div>

      <form id="login-modal-form" class="stack-form" method="POST" action="${actionUrl}" aria-labelledby="login-dialog-title">
        <div class="row-actions">
          <button type="button" id="btn-relaunch-browser" class="btn">重连 / 切换页面</button>
          <span class="field-hint">支持在上方内置窗口直接扫码、点验证码或填密码，登录态持久保存在本机。</span>
        </div>

        <details class="login-cred-details">
          <summary>或填写账号密码 / Cookie 保存给 Kith（可选）</summary>
          <fieldset class="group">
            <legend>可选登录凭据（仅本地 0600 加密权限文件保存）</legend>
            <div class="field">
              <label for="lf-site-user">账号 / 邮箱 / 手机号</label>
              <input id="lf-site-user" name="username" type="text" autocomplete="username" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-describedby="login-cred-hint" />
            </div>
            <div class="field">
              <label for="lf-site-pass">密码</label>
              <div class="pw-wrap">
                <input id="lf-site-pass" name="password" type="password" autocomplete="current-password" enterkeyhint="done" />
                <button type="button" id="btn-toggle-site-pass" class="icon-btn" aria-pressed="false" aria-label="显示密码">${ICONS.eye}</button>
              </div>
            </div>
            <div class="field">
              <label for="lf-site-cookie">Cookie 字符串（可选）</label>
              <textarea id="lf-site-cookie" name="cookie" rows="2" autocorrect="off" autocapitalize="none" spellcheck="false"></textarea>
            </div>
            <span id="login-cred-hint" class="field-hint">提交后仅保存至本机 secrets.env（前缀 ${escapeHtml(rec.secretPrefix)}_），不会出现在聊天记录中。</span>
          </fieldset>
        </details>

        <div class="login-actions">
          <button type="button" id="btn-cancel-login" class="btn">暂不登录</button>
          <button type="submit" id="btn-complete-login" class="btn btn-primary" autofocus>我已完成登录，继续执行</button>
        </div>
      </form>
    `;

    const statusEl = body.querySelector('#login-browser-status');
    renderBrowserStatus(statusEl, { phase: 'connecting', message: '正在连接内置浏览器并打开目标页面...' });
    activeViewport = mountBrowserViewport(body.querySelector('#login-live-viewport'), {
      api, loginId: rec.id, initialUrl: rec.url, initialTargetId: rec.browserTargetId, showToast, autoStart: true,
      onStatusChange: (status) => renderBrowserStatus(statusEl, status),
    });

    const passInput = body.querySelector('#lf-site-pass');
    const toggleBtn = body.querySelector('#btn-toggle-site-pass');
    toggleBtn.addEventListener('click', () => {
      const show = passInput.type === 'password';
      passInput.type = show ? 'text' : 'password';
      toggleBtn.setAttribute('aria-pressed', String(show));
      toggleBtn.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
      toggleBtn.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
    });

    body.querySelector('#btn-relaunch-browser').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = '正在拉起...';
      try {
        const res = await api(`/api/login-requests/${encodeURIComponent(rec.id)}/launch-browser`, { method: 'POST' });
        await activeViewport?.launch(res.request?.browserTargetId);
      } catch (err) {
        showToast(`连接浏览器失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = '重连 / 切换页面';
      }
    });

    body.querySelector('#btn-cancel-login').addEventListener('click', async () => {
      await api(`/api/login-requests/${encodeURIComponent(rec.id)}/cancel`, { method: 'POST' });
      activeId = null;
      if (dialog.open) dialog.close('cancel');
      await onChanged?.();
    });

    body.querySelector('#login-modal-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = body.querySelector('#btn-complete-login');
      submitBtn.disabled = true;
      submitBtn.textContent = '正在确认...';
      try {
        const payload = {
          username: body.querySelector('#lf-site-user').value.trim(),
          password: passInput.value,
          cookie: body.querySelector('#lf-site-cookie').value.trim(),
        };
        const res = await api(actionUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        activeId = null;
        if (dialog.open) dialog.close('completed');
        showToast(res.result?.message || `${rec.site} 登录已确认`);
        await onChanged?.();
      } catch (err) {
        showToast(`提交失败：${err.message}`);
        submitBtn.disabled = false;
        submitBtn.textContent = '我已完成登录，继续执行';
      }
    });

    if (!dialog.open) dialog.showModal();
  }

  function openQuickStart(preferredSite = '') {
    cleanupViewport();
    activeId = null;
    if (titleEl) titleEl.textContent = '网站登录';
    dialog.classList.remove('modal-browser');
    const configured = (getSites?.() || []).map((s) => ({ site: s.name, url: s.url, secretPrefix: s.secretPrefix }));
    const presets = configured.length ? configured : FALLBACK_SITES;
    const prefLower = String(preferredSite || '').trim().toLowerCase();
    const matched = prefLower ? presets.find((p) => p.site.toLowerCase() === prefLower || p.site.toLowerCase().includes(prefLower)) : null;
    const defPreset = matched || presets.find((p) => p.site.toUpperCase() === 'CSDN') || presets[0];
    const initialSite = matched ? matched.site : (preferredSite ? String(preferredSite).trim() : defPreset.site);
    const initialUrl = matched ? matched.url : defPreset.url;
    let selectedPrefix = matched ? (matched.secretPrefix || '') : (preferredSite ? '' : (defPreset.secretPrefix || ''));
    body.innerHTML = `
      <form id="login-quick-form" class="stack-form" method="POST" action="/api/login-requests" aria-labelledby="login-dialog-title">
        <p class="muted small">选择或输入需要登录的网站，直接在 Kith 内置浏览器窗口完成登录（扫码、短信、密码均适用）。</p>
        <div class="row-actions">
          ${presets.map((p) => `<button type="button" class="chip-btn" data-preset-site="${escapeHtml(p.site)}" data-preset-url="${escapeHtml(p.url)}" data-preset-prefix="${escapeHtml(p.secretPrefix || '')}">${escapeHtml(p.site)}</button>`).join('')}
        </div>
        <div class="field">
          <label for="lq-site">网站名称</label>
          <input id="lq-site" name="site" type="text" value="${escapeHtml(initialSite)}" required enterkeyhint="next" />
        </div>
        <div class="field">
          <label for="lq-url">登录地址</label>
          <input id="lq-url" name="url" type="url" value="${escapeHtml(initialUrl)}" required autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="done" />
        </div>
        <div class="login-actions">
          <button type="button" id="btn-quick-cancel" class="btn">关闭</button>
          <button type="submit" id="btn-quick-launch" class="btn btn-primary" autofocus>弹出登录窗口</button>
        </div>
      </form>
    `;

    body.querySelectorAll('[data-preset-site]').forEach((btn) => btn.addEventListener('click', () => {
      body.querySelector('#lq-site').value = btn.dataset.presetSite;
      body.querySelector('#lq-url').value = btn.dataset.presetUrl;
      selectedPrefix = btn.dataset.presetPrefix || '';
    }));
    body.querySelector('#btn-quick-cancel').addEventListener('click', () => dialog.close('cancel'));
    body.querySelector('#login-quick-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = body.querySelector('#btn-quick-launch');
      submitBtn.disabled = true;
      submitBtn.textContent = '正在打开...';
      try {
        const site = body.querySelector('#lq-site').value.trim();
        const url = body.querySelector('#lq-url').value.trim();
        const { result } = await api('/api/login-requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            site,
            url,
            reason: `登录 ${site} 以便后续任务直接操作`,
            scopeId: getScopeId?.(),
            ...(selectedPrefix ? { secretPrefix: selectedPrefix } : {}),
          }),
        });
        const listRes = await api('/api/login-requests');
        const found = (listRes.requests || []).find((r) => r.id === result.requestId);
        if (found) openRequest(found);
        await onChanged?.();
      } catch (err) {
        showToast(`打开失败：${err.message}`);
        submitBtn.disabled = false;
        submitBtn.textContent = '弹出登录窗口';
      }
    });

    if (!dialog.open) dialog.showModal();
  }

  function openLiveBrowser(slug) {
    cleanupViewport();
    activeId = null;
    if (titleEl) titleEl.textContent = 'Kith 内置实时浏览器';
    dialog.classList.add('modal-browser');
    body.innerHTML = `
      <p class="muted small">所有站点操作均在后端静默渲染并持久保留 Cookie，关闭此弹窗即停止画面传输。</p>
      <div id="live-browser-viewport"></div>
      <div class="login-actions">
        <button type="button" id="btn-live-browser-close" class="btn">关闭</button>
      </div>
    `;
    body.querySelector('#btn-live-browser-close').addEventListener('click', () => dialog.close('close'));
    activeViewport = mountBrowserViewport(body.querySelector('#live-browser-viewport'), {
      api, scope: slug ? 'ws:' + slug : 'main', showToast, autoStart: true,
    });
    if (!dialog.open) dialog.showModal();
  }

  return {
    openRequest,
    openQuickStart,
    openLiveBrowser,
    getActiveId: () => activeId,
    closeIfMatch(id) {
      if (activeId === id) {
        activeId = null;
        cleanupViewport();
        if (dialog.open) dialog.close('resolved');
      }
    },
  };
}

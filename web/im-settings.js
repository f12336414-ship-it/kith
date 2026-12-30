import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';

export function renderImConnectMarkup(settings, secMap) {
  const im = settings.im || {};
  const wx = im.weixin || { enabled: false, botId: '', allowedUserIds: [], notifyEnabled: true };
  const qq = im.qqBot || {
    enabled: false,
    mode: 'websocket',
    appId: '',
    appSecretName: 'QQBOT_APP_SECRET',
    sandbox: false,
    allowedOpenIds: [],
    allowGroupAt: false,
    notifyEnabled: true,
  };
  const wxSec = secMap[wx.tokenSecretName || 'WEIXIN_BOT_TOKEN'];
  const qqSec = secMap[qq.appSecretName || 'QQBOT_APP_SECRET'];
  const wxBtnText = wx.botId || wxSec?.configured ? '重新扫码连接' : '扫码连接微信';
  const qqBtnText = qq.appId || qqSec?.configured ? '重新扫码绑定' : '扫码连接 QQ';

  return `
    <fieldset class="group">
      <legend>微信（扫码直连）</legend>
      <div class="card-head">
        <span class="field-hint">用手机微信扫一扫直接双向对话与接收提醒，无需申请或填写任何密钥。</span>
        <span id="wx-status-pill" class="badge-pill">检查中...</span>
      </div>
      <div class="row-actions">
        <button type="button" id="btn-wx-qr" class="btn btn-primary btn-sm">${wxBtnText}</button>
        ${wx.botId || wxSec?.configured ? '<button type="button" id="btn-wx-disconnect" class="btn btn-sm">断开连接</button>' : ''}
      </div>
      <div id="wx-qr-box" class="hidden" style="margin-top:10px;padding:12px;border:1px solid var(--border);border-radius:8px;">
        <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;">
          <img id="wx-qr-img" width="180" height="180" alt="微信扫码登录" style="background:#fff;padding:8px;border-radius:8px;display:none;" />
          <div style="flex:1;min-width:200px;">
            <div id="wx-qr-msg" class="field-hint">正在生成二维码...</div>
            <div id="wx-verify-row" class="row-actions hidden" style="margin-top:8px;">
              <input id="wx-verify-input" type="text" placeholder="输入微信数字验证码" style="max-width:180px;" />
              <button type="button" id="btn-wx-verify" class="btn btn-sm btn-primary">提交验证码</button>
            </div>
            <div class="row-actions" style="margin-top:8px;">
              <button type="button" id="btn-wx-qr-cancel" class="btn btn-sm">取消</button>
            </div>
          </div>
        </div>
      </div>
    </fieldset>

    <fieldset class="group">
      <legend>QQ（扫码直连）</legend>
      <div class="card-head">
        <span class="field-hint">扫码绑定 QQ 机器人后，使用本页生成的配对码确认接收提醒的私聊账号。</span>
        <span id="qq-status-pill" class="badge-pill">检查中...</span>
      </div>
      <div class="row-actions">
        <button type="button" id="btn-qq-qr" class="btn btn-primary btn-sm">${qqBtnText}</button>
        ${qq.appId || qqSec?.configured ? '<button type="button" id="btn-test-qq-notify" class="btn btn-sm">发送测试通知</button><button type="button" id="btn-qq-disconnect" class="btn btn-sm">断开连接</button>' : ''}
      </div>
      <div id="qq-pair-controls" class="hidden" style="margin-top:8px;">
        <button type="button" id="btn-qq-pair" class="btn btn-sm">生成私聊配对码</button>
        <p id="qq-pair-hint" class="field-hint" role="status"></p>
      </div>
      <div id="qq-notify-test-result" style="margin-top:8px;"></div>
      <div id="qq-qr-box" class="hidden" style="margin-top:10px;padding:12px;border:1px solid var(--border);border-radius:8px;">
        <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;">
          <img id="qq-qr-img" width="180" height="180" alt="QQ 扫码绑定" style="background:#fff;padding:8px;border-radius:8px;display:none;" />
          <div style="flex:1;min-width:200px;">
            <div id="qq-qr-msg" class="field-hint">正在生成二维码...</div>
            <div id="qq-qr-link-wrap" class="field-hint hidden" style="margin-top:6px;">
              <a id="qq-qr-link" href="#" target="_blank" rel="noopener noreferrer" class="trace-link">在浏览器中打开 QQ 授权页 ↗</a>
            </div>
            <div class="row-actions" style="margin-top:8px;">
              <button type="button" id="btn-qq-qr-cancel" class="btn btn-sm">取消</button>
            </div>
          </div>
        </div>
      </div>
      <details id="qq-advanced" style="margin-top:10px;">
        <summary class="field-hint" style="cursor:pointer;">高级 / 手动配置（仅需手动填写 AppID、白名单或 Webhook 时展开）</summary>
        <div style="margin-top:10px;">
          <div class="field-row">
            <div class="field">
              <label for="set-qq-mode">接入模式</label>
              <select id="set-qq-mode">
                <option value="websocket" ${qq.mode !== 'webhook' ? 'selected' : ''}>WebSocket 长连接（推荐，免公网域名）</option>
                <option value="webhook" ${qq.mode === 'webhook' ? 'selected' : ''}>Webhook HTTPS 回调</option>
              </select>
              <span class="field-hint">Webhook 回调路径: <code>/api/channels/qqbot/webhook</code></span>
            </div>
            <div class="field">
              <label for="set-qq-appid">AppID</label>
              <input id="set-qq-appid" type="text" value="${escapeHtml(qq.appId || '')}" placeholder="扫码后自动填充" autocorrect="off" autocapitalize="none" spellcheck="false" />
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="set-qq-secret">AppSecret <span class="badge-pill ${qqSec?.configured ? 'badge-ok' : ''}">${qqSec?.configured ? `已保存 ${escapeHtml(qqSec.masked)}` : '未配置'}</span></label>
              <div class="pw-wrap">
                <input id="set-qq-secret" type="password" autocomplete="new-password" placeholder="扫码后自动写入密钥库" />
                <button type="button" id="btn-toggle-qq-sec" class="icon-btn" aria-pressed="false" aria-label="显示密钥">${ICONS.eye}</button>
              </div>
            </div>
            <div class="field">
              <label for="set-qq-allow">OpenID 白名单（逗号分隔）</label>
              <input id="set-qq-allow" type="text" value="${escapeHtml((qq.allowedOpenIds || []).join(', '))}" placeholder="生成配对码确认，或手动填写 OpenID" autocorrect="off" autocapitalize="none" spellcheck="false" />
            </div>
          </div>
          <div class="field-row">
            <label class="check-row"><input id="set-qq-enabled" type="checkbox" ${qq.enabled ? 'checked' : ''} /> <span>启用 QQBot 双向对话</span></label>
            <label class="check-row"><input id="set-qq-sandbox" type="checkbox" ${qq.sandbox ? 'checked' : ''} /> <span>使用 QQ 沙箱环境</span></label>
          </div>
          <div class="field-row">
            <label class="check-row"><input id="set-qq-group" type="checkbox" ${qq.allowGroupAt ? 'checked' : ''} /> <span>允许响应群聊 @机器人</span></label>
            <label class="check-row"><input id="set-qq-notify" type="checkbox" ${qq.notifyEnabled !== false ? 'checked' : ''} /> <span>向 QQ 推送任务/审批提醒</span></label>
          </div>
          <div class="row-actions">
            <button type="button" id="btn-test-qq" class="btn btn-sm">保存并测试 QQBot 连接</button>
          </div>
          <div id="qq-probe-result"></div>
        </div>
      </details>
    </fieldset>
  `;
}

export function readQqBotFormPatch(pane, prevQq) {
  const base = prevQq || {
    enabled: false,
    mode: 'websocket',
    appId: '',
    appSecretName: 'QQBOT_APP_SECRET',
    sandbox: false,
    allowedOpenIds: [],
    allowGroupAt: false,
    notifyEnabled: true,
  };
  const read = (id) => pane.querySelector(id);
  const allowedOpenIds = (read('#set-qq-allow')?.value || '').split(/[\s,，]+/).filter(Boolean);
  const next = {
    enabled: Boolean(read('#set-qq-enabled')?.checked),
    mode: read('#set-qq-mode')?.value === 'webhook' ? 'webhook' : 'websocket',
    appId: read('#set-qq-appid')?.value.trim() || '',
    sandbox: Boolean(read('#set-qq-sandbox')?.checked),
    allowedOpenIds,
    allowGroupAt: Boolean(read('#set-qq-group')?.checked),
    notifyEnabled: read('#set-qq-notify')?.checked !== false,
  };
  return {
    secretValue: read('#set-qq-secret')?.value.trim() || '',
    secretKey: base.appSecretName || 'QQBOT_APP_SECRET',
    qqBot: Object.fromEntries(Object.entries(next).filter(([key, value]) => JSON.stringify(base[key]) !== JSON.stringify(value))),
  };
}

export function wireImConnectControls(pane, opts) {
  const { api, wirePasswordToggle, saveAll, showToast, onConnected } = opts;
  wirePasswordToggle(pane.querySelector('#set-qq-secret'), pane.querySelector('#btn-toggle-qq-sec'));

  let wxTimer = null;
  let qqTimer = null;
  let pairingTimer = null;
  const stopWxTimer = () => { if (wxTimer) { clearInterval(wxTimer); wxTimer = null; } };
  const stopQqTimer = () => { if (qqTimer) { clearInterval(qqTimer); qqTimer = null; } };

  api('/api/channels/weixin/status')
    .then((st) => {
      const pill = pane.querySelector('#wx-status-pill');
      if (!pill || !st) return;
      const ok = Boolean(st.enabled && st.configured && st.connected);
      pill.textContent = st.lastError ? '连接异常' : ok ? '已连接' : st.enabled && st.configured ? '连接中...' : '未连接';
      pill.className = `badge-pill ${ok ? 'badge-ok' : ''}`;
    })
    .catch(() => {});

  api('/api/channels/qqbot/status')
    .then((st) => {
      const pill = pane.querySelector('#qq-status-pill');
      const pairControls = pane.querySelector('#qq-pair-controls');
      if (!pill || !st) return;
      const ok = Boolean(st.enabled && st.configured && (st.mode === 'webhook' || st.connected));
      const unpaired = ok && (st.pairedCount ?? 0) === 0;
      pill.textContent = st.lastError && !unpaired
        ? '连接异常'
        : unpaired
          ? '已连接 · 待配对'
          : ok
            ? (st.mode === 'webhook' ? 'Webhook 待命' : '已连接')
            : st.enabled && st.configured ? '连接中...' : '未连接';
      pill.className = `badge-pill ${ok && !unpaired ? 'badge-ok' : ''}`;
      pairControls?.classList.toggle('hidden', !(st.enabled && st.configured && (st.pairedCount ?? 0) === 0));
      if (st.lastBlockedOpenId) {
        const box = pane.querySelector('#qq-probe-result');
        if (box && !box.innerHTML.trim()) {
          box.innerHTML = `<div class="field-hint">最近拦截的 OpenID: <code>${escapeHtml(st.lastBlockedOpenId)}</code></div>`;
        }
      }
    })
    .catch(() => {});

  const applyWxState = (st) => {
    const box = pane.querySelector('#wx-qr-box');
    const img = pane.querySelector('#wx-qr-img');
    const msg = pane.querySelector('#wx-qr-msg');
    const vRow = pane.querySelector('#wx-verify-row');
    if (!box || !msg || !st) return;
    box.classList.remove('hidden');
    msg.textContent = st.verifyPrompt || st.message || '';
    if (st.qrDataUrl && img) { img.src = st.qrDataUrl; img.style.display = 'block'; }
    else if (img) { img.style.display = 'none'; }
    vRow?.classList.toggle('hidden', st.status !== 'need_verifycode');
    if (st.status === 'confirmed') {
      stopWxTimer();
      showToast('微信扫码连接成功');
      onConnected();
    } else if (st.status === 'expired' || st.status === 'error' || st.status === 'idle') {
      stopWxTimer();
    }
  };

  const applyQqState = (st) => {
    const box = pane.querySelector('#qq-qr-box');
    const img = pane.querySelector('#qq-qr-img');
    const msg = pane.querySelector('#qq-qr-msg');
    const linkWrap = pane.querySelector('#qq-qr-link-wrap');
    const linkEl = pane.querySelector('#qq-qr-link');
    if (!box || !msg || !st) return;
    box.classList.remove('hidden');
    msg.textContent = st.message || '';
    if (st.qrDataUrl && img) { img.src = st.qrDataUrl; img.style.display = 'block'; }
    else if (img) { img.style.display = 'none'; }
    if (st.connectUrl && linkWrap && linkEl) {
      linkEl.href = st.connectUrl;
      linkWrap.classList.remove('hidden');
    } else {
      linkWrap?.classList.add('hidden');
    }
    if (st.status === 'confirmed') {
      stopQqTimer();
      showToast('QQ 扫码绑定成功');
      onConnected();
    } else if (st.status === 'expired' || st.status === 'error' || st.status === 'idle') {
      stopQqTimer();
    }
  };

  pane.querySelector('#btn-wx-qr')?.addEventListener('click', async () => {
    stopWxTimer();
    const box = pane.querySelector('#wx-qr-box');
    const msg = pane.querySelector('#wx-qr-msg');
    box?.classList.remove('hidden');
    if (msg) msg.textContent = '正在获取微信二维码...';
    try {
      const st = await api('/api/channels/weixin/qr/start', { method: 'POST' });
      applyWxState(st);
      if (st.status === 'pending' || st.status === 'scanned' || st.status === 'need_verifycode') {
        wxTimer = setInterval(async () => {
          if (!pane.isConnected) { stopWxTimer(); return; }
          try { applyWxState(await api('/api/channels/weixin/qr/status')); } catch { stopWxTimer(); }
        }, 1500);
      }
    } catch (err) {
      if (msg) msg.textContent = `获取二维码失败: ${err.message || err}`;
    }
  });

  pane.querySelector('#btn-wx-verify')?.addEventListener('click', async () => {
    const code = pane.querySelector('#wx-verify-input')?.value.trim() || '';
    if (!code) return;
    applyWxState(await api('/api/channels/weixin/qr/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
    }));
  });

  pane.querySelector('#btn-wx-qr-cancel')?.addEventListener('click', async () => {
    stopWxTimer();
    await api('/api/channels/weixin/qr/cancel', { method: 'POST' }).catch(() => {});
    pane.querySelector('#wx-qr-box')?.classList.add('hidden');
  });

  pane.querySelector('#btn-wx-disconnect')?.addEventListener('click', async () => {
    stopWxTimer();
    await api('/api/channels/weixin/disconnect', { method: 'POST' });
    showToast('已断开微信连接');
    onConnected();
  });

  pane.querySelector('#btn-qq-qr')?.addEventListener('click', async () => {
    stopQqTimer();
    const box = pane.querySelector('#qq-qr-box');
    const msg = pane.querySelector('#qq-qr-msg');
    box?.classList.remove('hidden');
    if (msg) msg.textContent = '正在获取 QQ 授权二维码...';
    try {
      const st = await api('/api/channels/qqbot/qr/start', { method: 'POST' });
      applyQqState(st);
      if (st.status === 'pending' || st.status === 'scanned') {
        qqTimer = setInterval(async () => {
          if (!pane.isConnected) { stopQqTimer(); return; }
          try { applyQqState(await api('/api/channels/qqbot/qr/status')); } catch { stopQqTimer(); }
        }, 1500);
      }
    } catch (err) {
      if (msg) msg.textContent = `获取二维码失败: ${err.message || err}`;
    }
  });

  pane.querySelector('#btn-qq-qr-cancel')?.addEventListener('click', async () => {
    stopQqTimer();
    await api('/api/channels/qqbot/qr/cancel', { method: 'POST' }).catch(() => {});
    pane.querySelector('#qq-qr-box')?.classList.add('hidden');
  });

  pane.querySelector('#btn-qq-disconnect')?.addEventListener('click', async () => {
    stopQqTimer();
    clearInterval(pairingTimer);
    await api('/api/channels/qqbot/disconnect', { method: 'POST' });
    showToast('已断开 QQ 机器人绑定');
    onConnected();
  });

  pane.querySelector('#btn-qq-pair')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const hint = pane.querySelector('#qq-pair-hint');
    clearInterval(pairingTimer);
    btn.disabled = true;
    try {
      const { code, expiresAt } = await api('/api/channels/qqbot/pair', { method: 'POST' });
      hint.textContent = `5 分钟内从自己的手机 QQ 私聊发送 /pair ${code} 给机器人。`;
      pairingTimer = setInterval(async () => {
        if (!pane.isConnected || Date.now() >= Date.parse(expiresAt)) {
          clearInterval(pairingTimer);
          hint.textContent = '配对码已过期，请重新生成。';
          return;
        }
        try {
          const status = await api('/api/channels/qqbot/status');
          if (!status.pairedCount) return;
          clearInterval(pairingTimer);
          showToast('QQ 私聊已配对');
          onConnected();
        } catch {}
      }, 1500);
    } catch (err) {
      hint.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  pane.querySelector('#btn-test-qq-notify')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const box = pane.querySelector('#qq-notify-test-result');
    btn.disabled = true;
    btn.textContent = '发送中...';
    try {
      const r = await api('/api/channels/qqbot/test-notify', { method: 'POST' });
      if (box && r) {
        box.innerHTML = `<div class="status-banner ${r.ok ? 'ok' : 'err'}"><span>${r.ok ? ICONS.check : ICONS.alert}</span><div><strong>${escapeHtml(r.detail)}</strong>${r.actionHint ? `<div class="field-hint">${escapeHtml(r.actionHint)}</div>` : ''}</div></div>`;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '发送测试通知';
    }
  });

  pane.querySelector('#btn-test-qq')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const box = pane.querySelector('#qq-probe-result');
    btn.disabled = true;
    btn.textContent = '测试中...';
    try {
      await saveAll();
      const r = await api('/api/channels/qqbot/test', { method: 'POST' });
      if (box) {
        box.innerHTML = `<div class="status-banner ${r.ok ? 'ok' : 'err'}"><span>${r.ok ? ICONS.check : ICONS.alert}</span><div><strong>${r.ok ? 'QQBot 已连通' : 'QQBot 测试未通过'} (${r.latencyMs}ms)</strong><div>${escapeHtml(r.detail)}</div>${r.actionHint ? `<div class="field-hint">${escapeHtml(r.actionHint)}</div>` : ''}</div></div>`;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '保存并测试 QQBot 连接';
    }
  });
}

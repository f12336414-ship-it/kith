import { ICONS } from './icons.js';
import { escapeHtml } from './markdown.js';

const lastCardTestById = new Map();

function formatShortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function wireEyeToggle(input, btn) {
  if (!input || !btn) return;
  btn.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', String(show));
    btn.setAttribute('aria-label', show ? '隐藏授权码' : '显示授权码');
    btn.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
  });
}

function linkError(el, shown) {
  const errId = el.dataset.error;
  if (!errId) return;
  const ids = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== errId);
  if (shown) ids.push(errId);
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
  else el.removeAttribute('aria-describedby');
}

function bindValidationSync(form) {
  const supportsUserInvalid = typeof CSS !== 'undefined' && CSS.supports('selector(:user-invalid)');
  const dirty = new WeakMap();

  const update = (el, isInvalid) => {
    el.setAttribute('aria-invalid', isInvalid ? 'true' : 'false');
    linkError(el, isInvalid);
    if (!supportsUserInvalid) {
      el.classList.toggle('user-invalid-fallback', isInvalid);
    }
  };

  form.querySelectorAll('input, select, textarea').forEach((el) => {
    el.setAttribute('aria-invalid', 'false');
  });

  form.addEventListener('blur', (e) => {
    const el = e.target;
    if (!el.matches?.('input, select, textarea') || !el.checkValidity) return;
    if (supportsUserInvalid) {
      update(el, el.matches(':user-invalid'));
    } else {
      const state = dirty.get(el) || { edited: false, blurred: false };
      state.blurred = true;
      dirty.set(el, state);
      if (state.edited) update(el, !el.validity.valid);
    }
  }, true);

  form.addEventListener('input', (e) => {
    const el = e.target;
    if (!el.matches?.('input, select, textarea') || !el.checkValidity) return;
    if (supportsUserInvalid) {
      if (el.getAttribute('aria-invalid') === 'true') update(el, el.matches(':user-invalid'));
    } else {
      const state = dirty.get(el) || { edited: false, blurred: false };
      state.edited = true;
      dirty.set(el, state);
      if (state.blurred) update(el, !el.validity.valid);
    }
  });

  form.addEventListener('invalid', (e) => {
    const el = e.target;
    if (!el.matches?.('input, select, textarea')) return;
    dirty.set(el, { edited: true, blurred: true });
    update(el, true);
  }, true);
}

function accountStatus(acc) {
  if (acc.lastVerifiedAt) return { cls: 'badge-ok', icon: ICONS.check, text: `已连通 · ${formatShortTime(acc.lastVerifiedAt)}` };
  if (acc.hasPassword) return { cls: 'badge-ok', icon: ICONS.check, text: `已存授权码 ${acc.maskedPassword || ''}`.trim() };
  return { cls: 'badge-warn', icon: ICONS.alert, text: '未填授权码' };
}

function detectPresetByEmail(email, presets) {
  const at = email.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return presets.find((p) => Array.isArray(p.domains) && p.domains.includes(domain)) || null;
}

export function renderEmailsPane(pane, accounts, presets, settings, { api, showToast, refresh, features }) {
  const list = Array.isArray(accounts) ? accounts : [];
  const presetList = Array.isArray(presets) ? presets : [];
  const presetMap = Object.fromEntries(presetList.map((p) => [p.id, p]));
  const hasGlobalProxy = Boolean(settings?.network?.proxyUrl);

  const cardsHtml = list.length === 0
    ? '<p class="muted small">尚未绑定邮箱。点击下方常用邮箱模板或直接输入邮箱地址即可快速绑定。</p>'
    : list.map((acc, idx) => {
      const st = accountStatus(acc);
      const presetLabel = presetMap[acc.provider]?.label || acc.provider;
      const editId = `email-edit-panel-${idx}`;
      const pwdId = `email-edit-pwd-${idx}`;
      const testRes = lastCardTestById.get(acc.id);
      return `
        <div class="site-card" data-email-id="${escapeHtml(acc.id)}">
          <div class="site-card-head">
            <div class="row-actions">
              <strong>${escapeHtml(acc.label)}</strong>
              ${acc.isDefault ? '<span class="badge-pill badge-accent">默认邮箱</span>' : ''}
              <span class="badge-pill">${escapeHtml(presetLabel)}</span>
              <span class="badge-pill ${st.cls}">${st.icon}<span>${escapeHtml(st.text)}</span></span>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-sm" data-email-test="${escapeHtml(acc.id)}">测试连接</button>
              ${acc.isDefault ? '' : `<button type="button" class="btn btn-sm" data-email-default="${escapeHtml(acc.id)}">设为默认</button>`}
              <button type="button" class="btn btn-sm" aria-expanded="false" aria-controls="${editId}" data-email-edit-btn="${editId}">编辑 / 改授权码</button>
              <button type="button" class="btn btn-sm btn-danger" data-email-del="${escapeHtml(acc.id)}">删除</button>
            </div>
          </div>
          <div class="email-meta">${escapeHtml(acc.email)} · IMAP ${escapeHtml(acc.imapHost)}:${acc.imapPort} (${acc.imapSecure ? 'SSL' : 'STARTTLS'}) · SMTP ${escapeHtml(acc.smtpHost)}:${acc.smtpPort} (${acc.smtpSecure ? 'SSL' : 'STARTTLS'})${acc.useProxy ? ' · 走代理' : ''}</div>
          ${acc.note ? `<div class="field-hint">${escapeHtml(acc.note)}</div>` : ''}
          ${testRes ? `
            <div class="status-banner ${testRes.ok ? 'ok' : 'err'}" role="status">
              <div>
                <strong>${testRes.ok ? 'IMAP / SMTP 连接正常' : '连接测试失败'}</strong>
                <div>${escapeHtml(testRes.detail)} (${testRes.latencyMs}ms)</div>
                ${testRes.actionHint ? `<div class="field-hint">${escapeHtml(testRes.actionHint)}</div>` : ''}
              </div>
            </div>
          ` : ''}
          <div id="${editId}" class="hidden">
            <form class="site-inline-form stack-form email-edit-form" method="POST" action="/api/emails" data-account-id="${escapeHtml(acc.id)}" aria-label="编辑 ${escapeHtml(acc.label)}">
              <div class="field-row">
                <div class="field">
                  <label for="edit-label-${idx}">备注名称</label>
                  <input id="edit-label-${idx}" name="label" type="text" maxlength="80" value="${escapeHtml(acc.label)}" required />
                </div>
                <div class="field">
                  <label for="${pwdId}">更新密码 / 授权码（留空保留已存）</label>
                  <div class="pw-wrap">
                    <input id="${pwdId}" name="password" type="password" autocomplete="new-password" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="${acc.hasPassword ? `已存 (${escapeHtml(acc.maskedPassword || '******')})，留空保留` : '输入 IMAP/SMTP 授权码'}" />
                    <button type="button" class="icon-btn" data-eye-for="${pwdId}" aria-pressed="false" aria-label="显示授权码">${ICONS.eye}</button>
                  </div>
                </div>
              </div>
              <div class="field-row">
                <div class="field">
                  <label for="edit-imap-${idx}">IMAP 主机 : 端口</label>
                  <div class="pw-wrap">
                    <input id="edit-imap-${idx}" name="imapHost" type="text" value="${escapeHtml(acc.imapHost)}" autocorrect="off" autocapitalize="none" spellcheck="false" required />
                    <input name="imapPort" type="text" inputmode="numeric" pattern="[0-9]{1,5}" value="${acc.imapPort}" aria-label="IMAP 端口" style="max-width:86px" required />
                  </div>
                </div>
                <div class="field">
                  <label for="edit-smtp-${idx}">SMTP 主机 : 端口</label>
                  <div class="pw-wrap">
                    <input id="edit-smtp-${idx}" name="smtpHost" type="text" value="${escapeHtml(acc.smtpHost)}" autocorrect="off" autocapitalize="none" spellcheck="false" required />
                    <input name="smtpPort" type="text" inputmode="numeric" pattern="[0-9]{1,5}" value="${acc.smtpPort}" aria-label="SMTP 端口" style="max-width:86px" required />
                  </div>
                </div>
              </div>
              <div class="field">
                <label for="edit-note-${idx}">用途说明（可选）</label>
                <input id="edit-note-${idx}" name="note" type="text" maxlength="200" value="${escapeHtml(acc.note || '')}" placeholder="例如：用于接收 GitHub 通知或发送周报" />
              </div>
              <div class="row-actions">
                <label class="check-row"><input type="checkbox" name="imapSecure" ${acc.imapSecure ? 'checked' : ''} /> IMAP SSL</label>
                <label class="check-row"><input type="checkbox" name="smtpSecure" ${acc.smtpSecure ? 'checked' : ''} /> SMTP SSL</label>
                <label class="check-row"><input type="checkbox" name="useProxy" ${acc.useProxy ? 'checked' : ''} /> 通过代理连接</label>
                <label class="check-row"><input type="checkbox" name="isDefault" ${acc.isDefault ? 'checked' : ''} /> 设为默认邮箱</label>
              </div>
              <div class="row-actions">
                <button type="submit" class="btn btn-sm btn-primary">保存修改</button>
                <button type="button" class="btn btn-sm" data-close-edit="${editId}">收起</button>
              </div>
            </form>
          </div>
        </div>
      `;
    }).join('');

  const defaultPreset = presetMap.qq || presetList[0] || { id: 'custom', label: '自定义', imapHost: '', imapPort: 993, imapSecure: true, smtpHost: '', smtpPort: 465, smtpSecure: true, authHint: '' };

  pane.innerHTML = `
    <div class="site-list">${cardsHtml}</div>

    <form id="add-email-form" class="stack-form" method="POST" action="/api/emails" aria-labelledby="add-email-legend">
      <fieldset class="group">
        <legend id="add-email-legend">添加新邮箱账号</legend>

        <div class="site-template-group">
          <span class="field-hint">常用邮箱一键填参（输入 @qq.com / @163.com / @gmail.com 等也会自动识别）</span>
          <div class="site-template-chips">
            ${presetList.map((p) => `<button type="button" class="chip-btn" data-mail-preset="${escapeHtml(p.id)}">${escapeHtml(p.label)}</button>`).join('')}
          </div>
        </div>

        <div class="field-row">
          <div class="field">
            <label for="email-new-addr">邮箱地址 <span aria-hidden="true">*</span></label>
            <span id="email-addr-hint" class="field-hint">支持同时绑定任意多个个人或企业邮箱</span>
            <input id="email-new-addr" name="email" type="email" required autocomplete="email" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-describedby="email-addr-hint" data-error="email-addr-err" placeholder="例如: 123456@qq.com 或 work@company.com" />
            <div id="email-addr-err" class="email-error-msg"><span role="img" aria-label="错误">✕</span> 请输入有效邮箱地址（如 name@example.com）</div>
          </div>
          <div class="field">
            <label for="email-new-label">备注名称（便于对话指定）</label>
            <span id="email-label-hint" class="field-hint">如「个人QQ」「工作邮箱」「报警通知」</span>
            <input id="email-new-label" name="label" type="text" maxlength="80" enterkeyhint="next" aria-describedby="email-label-hint" placeholder="留空自动使用邮箱名" />
          </div>
        </div>

        <div class="field">
          <label for="email-new-pwd">IMAP / SMTP 授权码或应用密码 <span aria-hidden="true">*</span></label>
          <span id="email-auth-hint" class="field-hint">${escapeHtml(defaultPreset.authHint || '')}</span>
          <div class="pw-wrap">
            <input id="email-new-pwd" name="password" type="password" required autocomplete="new-password" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="done" aria-describedby="email-auth-hint" data-error="email-pwd-err" placeholder="粘贴邮箱授权码 / App Password（仅存入本机 secrets.env）" />
            <button type="button" id="btn-email-new-eye" class="icon-btn" aria-pressed="false" aria-label="显示授权码">${ICONS.eye}</button>
          </div>
          <div id="email-pwd-err" class="email-error-msg"><span role="img" aria-label="错误">✕</span> 请填写邮箱授权码或密码</div>
        </div>

        <details id="email-adv-details" class="work-details">
          <summary>服务器协议与高级设置（已按预设自动填充，可展开微调）</summary>
          <div class="work-details-body">
            <div class="field-row">
              <div class="field">
                <label for="email-new-provider">服务商预设</label>
                <select id="email-new-provider" name="provider">
                  ${presetList.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`).join('')}
                </select>
              </div>
              <div class="field">
                <label for="email-new-username">登录用户名（通常与邮箱相同，可留空）</label>
                <input id="email-new-username" name="username" type="text" autocomplete="username" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="留空默认使用邮箱地址" />
              </div>
            </div>
            <div class="field-row">
              <div class="field">
                <label for="email-new-imap-host">IMAP 主机 / 端口</label>
                <div class="pw-wrap">
                  <input id="email-new-imap-host" name="imapHost" type="text" value="${escapeHtml(defaultPreset.imapHost)}" autocorrect="off" autocapitalize="none" spellcheck="false" required placeholder="imap.example.com" />
                  <input id="email-new-imap-port" name="imapPort" type="text" inputmode="numeric" pattern="[0-9]{1,5}" value="${defaultPreset.imapPort}" aria-label="IMAP 端口" style="max-width:86px" required />
                </div>
              </div>
              <div class="field">
                <label for="email-new-smtp-host">SMTP 主机 / 端口</label>
                <div class="pw-wrap">
                  <input id="email-new-smtp-host" name="smtpHost" type="text" value="${escapeHtml(defaultPreset.smtpHost)}" autocorrect="off" autocapitalize="none" spellcheck="false" required placeholder="smtp.example.com" />
                  <input id="email-new-smtp-port" name="smtpPort" type="text" inputmode="numeric" pattern="[0-9]{1,5}" value="${defaultPreset.smtpPort}" aria-label="SMTP 端口" style="max-width:86px" required />
                </div>
              </div>
            </div>
            <div class="field">
              <label for="email-new-note">用途备注（可选）</label>
              <input id="email-new-note" name="note" type="text" maxlength="200" placeholder="例如：日常通知、GitHub 账号、对外发信" />
            </div>
            <div class="row-actions">
              <label class="check-row"><input id="email-new-imap-ssl" type="checkbox" name="imapSecure" ${defaultPreset.imapSecure ? 'checked' : ''} /> IMAP SSL</label>
              <label class="check-row"><input id="email-new-smtp-ssl" type="checkbox" name="smtpSecure" ${defaultPreset.smtpSecure ? 'checked' : ''} /> SMTP SSL</label>
              <label class="check-row"><input id="email-new-proxy" type="checkbox" name="useProxy" /> 通过系统代理连接${hasGlobalProxy ? '' : '（需先在网络区配置代理）'}</label>
            </div>
          </div>
        </details>

        <div class="row-actions">
          <label class="check-row"><input id="email-new-default" type="checkbox" name="isDefault" ${list.length === 0 ? 'checked' : ''} /> 设为默认收发邮箱</label>
        </div>

        <div id="email-draft-test-box" class="hidden"></div>

        <div class="row-actions">
          <button type="submit" id="btn-email-save" class="btn btn-primary">保存并绑定邮箱</button>
          <button type="button" id="btn-email-test-draft" class="btn">先测试连接</button>
        </div>
      </fieldset>
    </form>
  `;

  pane.querySelectorAll('[data-eye-for]').forEach((btn) => {
    wireEyeToggle(pane.querySelector(`#${btn.dataset.eyeFor}`), btn);
  });
  wireEyeToggle(pane.querySelector('#email-new-pwd'), pane.querySelector('#btn-email-new-eye'));

  const addForm = pane.querySelector('#add-email-form');
  bindValidationSync(addForm);

  const addrEl = pane.querySelector('#email-new-addr');
  const labelEl = pane.querySelector('#email-new-label');
  const providerEl = pane.querySelector('#email-new-provider');
  const imapHostEl = pane.querySelector('#email-new-imap-host');
  const imapPortEl = pane.querySelector('#email-new-imap-port');
  const imapSslEl = pane.querySelector('#email-new-imap-ssl');
  const smtpHostEl = pane.querySelector('#email-new-smtp-host');
  const smtpPortEl = pane.querySelector('#email-new-smtp-port');
  const smtpSslEl = pane.querySelector('#email-new-smtp-ssl');
  const proxyEl = pane.querySelector('#email-new-proxy');
  const authHintEl = pane.querySelector('#email-auth-hint');
  const advDetails = pane.querySelector('#email-adv-details');
  let manualHostEdit = false;

  const applyPreset = (preset) => {
    if (!preset) return;
    providerEl.value = preset.id;
    imapHostEl.value = preset.imapHost || '';
    imapPortEl.value = String(preset.imapPort || 993);
    imapSslEl.checked = Boolean(preset.imapSecure);
    smtpHostEl.value = preset.smtpHost || '';
    smtpPortEl.value = String(preset.smtpPort || 465);
    smtpSslEl.checked = Boolean(preset.smtpSecure);
    proxyEl.checked = Boolean(preset.defaultUseProxy && hasGlobalProxy);
    authHintEl.textContent = preset.authHint || '';
    if (preset.id === 'custom') advDetails.open = true;
    manualHostEdit = false;
  };

  for (const el of [imapHostEl, smtpHostEl]) {
    el.addEventListener('input', () => { manualHostEdit = true; });
  }

  pane.querySelectorAll('[data-mail-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyPreset(presetMap[btn.dataset.mailPreset]);
      addrEl.focus();
    });
  });

  providerEl.addEventListener('change', () => {
    applyPreset(presetMap[providerEl.value]);
  });

  addrEl.addEventListener('input', () => {
    if (manualHostEdit) return;
    const matched = detectPresetByEmail(addrEl.value.trim(), presetList);
    if (matched && matched.id !== providerEl.value) {
      applyPreset(matched);
    }
  });

  const readAddPayload = () => ({
    account: {
      email: addrEl.value.trim(),
      label: labelEl.value.trim() || addrEl.value.trim(),
      username: pane.querySelector('#email-new-username').value.trim(),
      provider: providerEl.value,
      imapHost: imapHostEl.value.trim(),
      imapPort: Number(imapPortEl.value) || 993,
      imapSecure: imapSslEl.checked,
      smtpHost: smtpHostEl.value.trim(),
      smtpPort: Number(smtpPortEl.value) || 465,
      smtpSecure: smtpSslEl.checked,
      useProxy: proxyEl.checked,
      isDefault: pane.querySelector('#email-new-default').checked,
      note: pane.querySelector('#email-new-note').value.trim(),
    },
    password: pane.querySelector('#email-new-pwd').value,
  });

  pane.querySelector('#btn-email-test-draft').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (!addForm.checkValidity()) {
      addForm.reportValidity();
      return;
    }
    const box = pane.querySelector('#email-draft-test-box');
    btn.disabled = true;
    btn.textContent = '测试中...';
    try {
      const { result } = await api('/api/emails/test', { method: 'POST', body: JSON.stringify(readAddPayload()) });
      box.className = `status-banner ${result.ok ? 'ok' : 'err'}`;
      box.setAttribute('role', 'status');
      box.innerHTML = `<div><strong>${result.ok ? 'IMAP / SMTP 连通成功' : '连接测试失败'}</strong><div>${escapeHtml(result.detail)} (${result.latencyMs}ms)</div>${result.actionHint ? `<div class="field-hint">${escapeHtml(result.actionHint)}</div>` : ''}</div>`;
    } catch (err) {
      box.className = 'status-banner err';
      box.innerHTML = `<div><strong>测试异常</strong><div>${escapeHtml(err.message)}</div></div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = '先测试连接';
    }
  });

  addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!addForm.checkValidity()) {
      addForm.reportValidity();
      return;
    }
    const sub = pane.querySelector('#btn-email-save');
    sub.disabled = true;
    sub.textContent = '保存中...';
    try {
      const res = await api('/api/emails', { method: 'POST', body: JSON.stringify(readAddPayload()) });
      showToast(`已绑定邮箱 ${res.account?.email || addrEl.value.trim()}`);
      await refresh();
    } catch (err) {
      showToast(`绑定失败：${err.message}`);
    } finally {
      sub.disabled = false;
      sub.textContent = '保存并绑定邮箱';
    }
  });

  pane.querySelectorAll('[data-email-edit-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const panel = pane.querySelector(`#${btn.dataset.emailEditBtn}`);
      const opening = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !opening);
      btn.setAttribute('aria-expanded', String(opening));
    });
  });

  pane.querySelectorAll('[data-close-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.closeEdit;
      pane.querySelector(`#${id}`)?.classList.add('hidden');
      pane.querySelector(`[data-email-edit-btn="${id}"]`)?.setAttribute('aria-expanded', 'false');
    });
  });

  pane.querySelectorAll('.email-edit-form').forEach((form) => {
    if (features) {
      const note=document.createElement('p');note.className='field-hint';note.textContent='旧目标的邮箱身份与授权不会转移；更换账号服务器或代理模式需要新增独立绑定。当前账号可更新名称、授权码及默认项。';form.prepend(note);
      for(const field of ['imapHost','imapPort','imapSecure','smtpHost','smtpPort','smtpSecure','useProxy']){const control=form.querySelector(`[name="${field}"]`);if(control)control.disabled=true;}
    }
    const id = form.dataset.accountId;
    const orig = list.find((a) => a.id === id);
    if (!orig) return;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!form.checkValidity()) {
        form.reportValidity();
        return;
      }
      const sub = form.querySelector('button[type="submit"]');
      sub.disabled = true;
      sub.textContent = '保存中...';
      try {
        await api('/api/emails', {
          method: 'POST',
          body: JSON.stringify({
            account: {
              ...orig,
              label: form.querySelector('[name="label"]').value.trim() || orig.email,
              imapHost: form.querySelector('[name="imapHost"]').value.trim(),
              imapPort: Number(form.querySelector('[name="imapPort"]').value) || orig.imapPort,
              imapSecure: form.querySelector('[name="imapSecure"]').checked,
              smtpHost: form.querySelector('[name="smtpHost"]').value.trim(),
              smtpPort: Number(form.querySelector('[name="smtpPort"]').value) || orig.smtpPort,
              smtpSecure: form.querySelector('[name="smtpSecure"]').checked,
              useProxy: form.querySelector('[name="useProxy"]').checked,
              isDefault: form.querySelector('[name="isDefault"]').checked,
              note: form.querySelector('[name="note"]').value.trim(),
            },
            password: form.querySelector('[name="password"]').value,
          }),
        });
        showToast(`已更新邮箱 ${orig.email}`);
        await refresh();
      } catch (err) {
        showToast(`更新失败：${err.message}`);
      } finally {
        sub.disabled = false;
        sub.textContent = '保存修改';
      }
    });
  });

  pane.querySelectorAll('[data-email-test]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.emailTest;
      btn.disabled = true;
      btn.textContent = '测试中...';
      try {
        const { result } = await api('/api/emails/test', {
          method: 'POST',
          body: JSON.stringify({ accountId: id }),
        });
        lastCardTestById.set(id, result);
        showToast(result.ok ? '邮箱连接测试通过' : '邮箱连接测试失败，请查看详情');
        await refresh();
      } catch (err) {
        showToast(`测试失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = '测试连接';
      }
    });
  });

  pane.querySelectorAll('[data-email-default]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.emailDefault;
      await api(`/api/emails/${encodeURIComponent(id)}/default`, { method: 'POST', body: '{}' });
      showToast('已切换默认邮箱');
      await refresh();
    });
  });

  pane.querySelectorAll('[data-email-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.emailDel;
      await api(`/api/emails/${encodeURIComponent(id)}`, { method: 'DELETE' });
      lastCardTestById.delete(id);
      showToast('已删除邮箱绑定及对应授权码');
      await refresh();
    });
  });
}

import { escapeHtml as esc } from './markdown.js';

const providers = { google: 'Google', openai: 'OpenAI', anthropic: 'Anthropic', 'openai-compatible': 'OpenAI 兼容 / 本地服务' };
const option = (id, name, current) => `<option value="${esc(id)}" ${id === current ? 'selected' : ''}>${esc(name)}</option>`;
const limit = value => `<label class="field">后台并发上限<select name="maxTasks">${[1,2,3,4].map(n => option(n, n + ' 个任务', value)).join('')}</select></label>`;
const nickname = value => `<label class="field">连接名称<input name="name" required maxlength="48" placeholder="例如 日常助理" value="${esc(value || '')}"></label>`;
const identity = (c, clients) => {
  if (c.kind === 'api') return c.baseUrl ? new URL(c.baseUrl).host : providers[c.provider];
  const name = clients.find(p => p.id === c.acp.preset)?.name || '自定义 ACP';
  return name + ' · ' + (c.account || (c.usesKey ? '密钥登录' : c.acp.profileId === 'default' ? '本机登录' : '独立档案'));
};

export function renderConnectionList(root, ctx) {
  const { data, send, uses, refresh, openForm, addedId, assign, withBusyButton } = ctx;
  const { connections, clients, revision } = data;
  function row(c) {
    const usage = uses(c.id);
    const busy = c.active.length;
    const caption = [identity(c, clients), c.browser ? '浏览器 MCP' : c.kind === 'api' ? '仅内置工具' : '无浏览器', '并发 ' + c.maxTasks];
    const detail = c.models.join('、') || '客户端自动选择';
    return `<article class="model-panel" data-id="${esc(c.id)}">
      <div class="model-actions"><strong>${esc(c.name)}</strong>
        <span class="badge-pill ${c.status === '已验证' ? 'badge-ok' : 'badge-warn'}">${esc(c.status)}</span>
        <span class="model-caption">${c.verifiedAt ? esc(new Date(c.verifiedAt).toLocaleString()) : ''}</span>
      </div>
      <div class="model-caption">${esc(caption.join(' · '))}</div>
      <details><summary>${c.models.length ? '模型 ' + c.models.length + ' 个' : '自动选择模型'} · 分配 ${usage.length} 项 · 未结束任务 ${busy}</summary>
        <p>${esc(detail)}</p>${usage.map(t => `<div>${esc(t)}</div>`).join('')}
        ${c.active.map(t => `<div>${esc(t.scopeId)} · ${esc(t.model || '自动')} · ${esc(t.status)} · ${esc(t.taskId)}</div>`).join('')}
      </details>
      <div class="model-actions">
        <button class="btn btn-sm" data-test>验证 / 添加模型</button>
        <button class="btn btn-sm" data-edit>编辑</button>
        <button class="btn btn-sm btn-danger" data-remove ${busy || usage.length ? 'disabled title="请先改派并等任务结束"' : ''}>移除</button>
      </div>
      <div data-editor hidden></div>
    </article>`;
  }
  root.innerHTML = `${addedId ? `<div class="model-notice model-actions"><b>连接已保存，现有分配保持不变</b>
      <button class="btn btn-sm" data-later>稍后</button><button class="btn btn-sm btn-primary" data-now>立即分配</button></div>` : ''}
    ${['acp', 'api'].map(kind => {
      const items = connections.filter(c => c.kind === kind);
      return `<div class="model-group"><b>${kind === 'acp' ? 'ACP 客户端' : '直连 API'} · ${items.length}</b>
        ${items.length ? items.map(row).join('') : `<div class="model-caption">${kind === 'acp' ? '可添加已登录的客户端或新账号' : '支持官方接口、兼容网关与本地模型'}</div>`}</div>`;
    }).join('')}`;
  root.querySelector('[data-now]')?.addEventListener('click', assign);
  root.querySelector('[data-later]')?.addEventListener('click', e => e.currentTarget.parentElement.remove());
  root.querySelectorAll('article').forEach(card => {
    const id = card.dataset.id;
    const c = connections.find(c => c.id === id);
    const panel = card.querySelector('[data-editor]');
    const edit = remove => {
      panel.hidden = false;
      panel.innerHTML = `${remove ? '<div class="model-alert">移除此连接及其专属密钥，保留 CLI 登录档案。</div>' :
        `<div class="model-pair">${nickname(c.name)}${limit(c.maxTasks)}</div>`}
        <div class="model-actions"><button class="btn btn-sm" data-cancel>取消</button>
          <button class="btn btn-sm ${remove ? 'btn-danger' : 'btn-primary'}" data-confirm>${remove ? '确认移除' : '保存修改'}</button></div>`;
      panel.querySelector('[data-cancel]').onclick = () => { panel.hidden = true; };
      panel.querySelector('[data-confirm]').onclick = e => withBusyButton(e.currentTarget, '处理中…', async () => {
        const patch = remove ? {} : { name: panel.querySelector('input').value, maxTasks: Number(panel.querySelector('select').value) };
        await send('/api/models/connections', { revision, id, ...patch }, remove ? 'DELETE' : 'PATCH');
        await refresh('connections');
      });
    };
    card.querySelector('[data-test]').onclick = () => openForm(c);
    card.querySelector('[data-edit]').onclick = () => edit(false);
    card.querySelector('[data-remove]').onclick = () => edit(true);
  });
}

export function renderConnectionForm(root, ctx, existing) {
  const { api, send, data, withBusyButton, refresh, back } = ctx;
  const clients = [...data.clients].sort((a, b) => Number(b.available) - Number(a.available));
  const current = existing?.acp?.preset ?? clients.find(c => c.available)?.id ?? 'agy';
  const provider = existing?.provider ?? 'google';
  root.innerHTML = `<div class="model-panel">
    <div class="model-actions"><b>${existing ? '验证连接 · ' + esc(existing.name) : '添加连接'}</b>
      <button class="btn btn-sm" data-back>返回</button></div>
    <form class="model-content" autocomplete="off">
      ${existing ? `<span class="model-caption">${esc(identity(existing, clients))} · 原地址和服务商已锁定</span>` :
        `<div class="model-pair">${nickname()}${limit(1)}</div>
        <div class="model-bar"><nav aria-label="接入类型">
          <button type="button" data-kind="acp">ACP 客户端</button><button type="button" data-kind="api">直连 API</button>
        </nav></div>`}
      <div data-fields class="model-content"></div>
      <label class="field">模型 ID
        <input name="model" list="known-models" maxlength="160" spellcheck="false">
        <datalist id="known-models">${(existing?.models || []).map(v => option(v, v)).join('')}</datalist>
      </label>
      <div role="status" class="model-caption" data-result></div>
      <div class="model-actions">
        <span class="model-caption" data-cost></span>
        <button class="btn" type="submit" data-test>验证连接</button>
        <button class="btn btn-primary" type="button" data-save disabled>保存连接</button>
      </div>
    </form>
  </div>`;
  const get = sel => root.querySelector(sel);
  const form = get('form'), fields = get('[data-fields]'), result = get('[data-result]'), save = get('[data-save]');
  const value = name => form.elements.namedItem(name)?.value.trim() || '';
  let kind, flow, version = 0, token;
  function invalidate() {
    version++;
    token = undefined;
    save.disabled = true;
    result.textContent = '';
    result.classList.remove('model-alert');
  }
  const fail = err => {
    result.textContent = err.message;
    result.classList.add('model-alert');
  };
  function cancel() {
    if (flow) void send('/api/auth/oauth/' + encodeURIComponent(flow.flowId) + '/cancel', {}).catch(() => {});
    flow = undefined;
  }
  get('[data-back]').onclick = () => { cancel(); back(); };
  form.oninput = invalidate;
  const keyInput = (optional = false) => `<label class="field">API Key${optional ? '（留空沿用）' : ''}
    <input type="password" name="key" autocomplete="new-password" placeholder="${optional ? '填写新密钥可更新授权' : '仅保存在本机'}"></label>`;
  function choose(next) {
    cancel();
    invalidate();
    kind = next;
    const isApi = kind === 'api';
    root.querySelectorAll('[data-kind]').forEach(btn => btn.setAttribute('aria-pressed', String(kind === btn.dataset.kind)));
    form.elements.model.required = isApi;
    form.elements.model.value = isApi ? existing?.models[0] || '' : '';
    form.elements.model.placeholder = isApi ? '输入服务商提供的模型 ID' : '留空使用自动选择，验证时获取模型列表';
    get('[data-cost]').textContent = isApi ? '验证会发送一次简短请求，可能计费。' : '验证只建立会话，不发送对话。';
    fields.innerHTML = `<label class="field">${isApi ? '服务商' : '本地客户端'}
      <select name="provider" ${existing ? 'disabled' : ''}>${isApi
        ? Object.entries(providers).map(([k, name]) => option(k, name, provider)).join('')
        : clients.map(c => option(c.id, c.name + (c.available ? ' · 已检测' : ' · 未检测到'), current)).join('') + option('custom', '自定义 ACP 命令', current)}
      </select></label><div data-identity class="model-content"></div>`;
    form.elements.provider.onchange = identityFields;
    identityFields();
  }

  function identityFields() {
    cancel();
    invalidate();
    const target = get('[data-identity]');
    const id = value('provider');
    if (kind === 'api') {
      const custom = id === 'openai-compatible';
      target.innerHTML = `${custom ? `<label class="field">接口地址
        <input name="url" required type="url" value="${esc(existing?.baseUrl || '')}" placeholder="http://127.0.0.1:11434/v1" ${existing ? 'disabled' : ''}>
        <span class="model-caption">仅本机回环地址允许 HTTP 或免密。变更地址需新增连接。</span></label>` : ''}
        ${keyInput(existing?.usesKey)}`;
      return;
    }
    if (id === 'custom') {
      target.innerHTML = existing ? '<span class="model-caption">使用原命令和本机环境</span>' :
        `<label class="field">可执行文件<input name="command" required></label>
          <label class="field">启动参数（每行一个，勿填写密钥）<textarea name="args" rows="2">--acp</textarea></label>`;
      return;
    }
    const cli = clients.find(c => c.id === id);
    target.innerHTML = `<label class="field">认证方式<select name="auth">
      ${existing ? option('keep', '使用现有凭据') : ''}
      ${cli.profile ? option('profile', '登录档案') : ''}${cli.keyTargets.length ? option('key', 'API Key') : ''}
    </select></label><div data-login class="model-content"></div>`;
    const login = get('[data-login]');
    const auth = form.elements.auth;
    const update = () => {
      cancel();
      invalidate();
      login.replaceChildren();
      if (auth.value === 'key') {
        const options = cli.keyTargets.map(k => option(k, k.split('_')[0], existing?.acp?.apiKeyEnv));
        login.innerHTML = (options.length > 1 ? `<label class="field">密钥所属服务<select name="keyEnv">${options.join('')}</select></label>` : '') + keyInput();
      }
      if (auth.value === 'profile') {
        const box = document.createElement('div');
        box.className = 'model-content';
        login.append(box);
        void profiles(box, cli).catch(fail);
      }
    };
    auth.onchange = update;
    update();
  }

  async function profiles(box, cli, selected) {
    const response = await api('/api/auth/profiles?preset=' + encodeURIComponent(cli.id));
    if (!box.isConnected) return;
    const items = response.profiles.sort((a, b) => Number(b.loggedIn) - Number(a.loggedIn));
    box.innerHTML = `<label class="field">账号档案<select name="profile" required>${items.map(p =>
      option(p.id, p.label + (p.loggedIn ? ' · 已登录' : ' · 待验证'), selected || existing?.acp?.profileId)).join('')}</select></label>
      ${cli.oauth ? '<button type="button" class="btn btn-sm" data-login-new>＋ 登录另一个账号</button>'
        : `<div class="model-caption">仅支持本机登录，请先在服务端运行 ${esc(cli.login)}</div>`}<div data-oauth></div>`;
    box.querySelector('[data-login-new]')?.addEventListener('click', e => withBusyButton(e.currentTarget, '获取授权链接…', async () => {
      cancel();
      invalidate();
      const started = await send('/api/auth/oauth/start', { preset: cli.id, label: value('name') });
      if (!box.isConnected) return;
      if (!started.flow?.authUrl) throw new Error(started.flow?.detail || '未获取到授权链接');
      flow = started.flow;
      const oauth = box.querySelector('[data-oauth]');
      oauth.innerHTML = `<a target="_blank" rel="noopener noreferrer" href="${esc(flow.authUrl)}">打开授权页面 ↗</a>
        <label class="field">粘贴授权码或回调链接<input type="password" name="code" autocomplete="off"></label>
        <div class="model-actions"><button type="button" class="btn btn-sm" data-cancel>取消授权</button>
        <button type="button" class="btn btn-sm btn-primary" data-code>完成登录</button></div>`;
      oauth.querySelector('[data-cancel]').onclick = () => { cancel(); oauth.replaceChildren(); };
      oauth.querySelector('[data-code]').onclick = event => withBusyButton(event.currentTarget, '登录中…', async () => {
        const { flow: done } = await send('/api/auth/oauth/' + encodeURIComponent(flow.flowId) + '/code', { code: value('code') });
        if (!box.isConnected || done.flowId !== flow?.flowId) return;
        if (done.status !== 'succeeded') throw new Error(done.detail || '登录未完成');
        flow = undefined;
        invalidate();
        await profiles(box, cli, done.profileId);
        result.textContent = '登录成功，验证并保存后才会绑定。';
      }, fail);
    }, fail));
  }

  form.onsubmit = event => {
    event.preventDefault();
    invalidate();
    const seq = version;
    void withBusyButton(get('[data-test]'), '验证中…', async () => {
      const request = { revision: data.revision, model: value('model') };
      if (existing) request.id = existing.id;
      else {
        Object.assign(request, { name: value('name'), maxTasks: Number(value('maxTasks')), kind });
        if (kind === 'api') Object.assign(request, { provider: value('provider'), baseUrl: value('url') || undefined });
        else if (value('provider') === 'custom') Object.assign(request, { preset: 'custom', customCommand: value('command'), customArgs: value('args').split(/\r?\n/).filter(Boolean) });
        else request.preset = value('provider');
      }
      if (flow) throw new Error('请先完成或取消本次登录');
      if (value('auth') === 'profile' && !value('profile')) throw new Error('请先选择登录档案');
      if (value('auth') === 'key' && !value('key')) throw new Error('请填写密钥');
      if (value('key')) request.key = value('key');
      if (value('keyEnv')) request.apiKeyEnv = value('keyEnv');
      if (value('profile')) request.profileId = value('profile');
      const checked = await send('/api/models/probe', request);
      if (seq !== version) return;
      if (!checked.ok) throw new Error([checked.detail, checked.actionHint].filter(Boolean).join(' · '));
      token = checked.token;
      result.textContent = ['验证成功', checked.latencyMs + ' ms', checked.currentModel, checked.models?.length && checked.models.length + ' 个模型'].filter(Boolean).join(' · ');
      get('#known-models').innerHTML = (checked.models || []).map(id => option(id, id)).join('');
      save.disabled = !token;
    }, err => { if (seq === version) fail(err); });
  };
  save.onclick = () => withBusyButton(save, '保存中…', async () => {
    if (!token) throw new Error('请先验证');
    const { id } = await send('/api/models/connections', { token });
    await refresh('connections', existing ? undefined : id);
  }, fail);
  root.querySelectorAll('[data-kind]').forEach(btn => btn.onclick = () => choose(btn.dataset.kind));
  choose(existing?.kind || 'acp');
}

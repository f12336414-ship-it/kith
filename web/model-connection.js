import { escapeHtml as esc } from './markdown.js';
import {isGoalNative,nativeAdapterLabel,nativeStatusMarkup} from './model-native-status.js';

const providers = { google: 'Google', openai: 'OpenAI', anthropic: 'Anthropic', 'openai-compatible': 'OpenAI 兼容 / 本地服务' };
const option = (id, name, current) => `<option value="${esc(id)}" ${id === current ? 'selected' : ''}>${esc(name)}</option>`;
const limit = value => `<label class="field">后台并发上限<select name="maxTasks">${[1,2,3,4].map(n => option(n, n + ' 个任务', value)).join('')}</select></label>`;
const nickname = value => `<label class="field">连接名称<input name="name" required maxlength="48" placeholder="例如 日常助理" value="${esc(value || '')}"></label>`;
const identity = (c, clients) => {
  if (c.kind === 'api') return c.baseUrl ? new URL(c.baseUrl).host : providers[c.provider];
  const name = clients.find(p => p.id === c.acp.preset)?.name || '自定义 ACP';
  return name + ' · ' + (c.account || (c.usesKey ? '密钥登录' : c.acp.profileId === 'default' ? '本机登录' : '独立档案'));
};

const fmtTok = n => (n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0));
const fmtMoney = (n, cur = 'USD') => {
  const sym = cur === 'CNY' || cur === 'RMB' ? '¥' : '$';
  const num = Number(n) || 0;
  return sym + (num > 0 && num < 0.01 ? num.toFixed(4) : num.toFixed(2));
};
const fmtReset = iso => {
  if (!iso) return '';
  const diffMin = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000));
  if (!Number.isFinite(diffMin)) return '';
  if (diffMin < 60) return `${diffMin} 分钟后刷新`;
  const h = Math.floor(diffMin / 60);
  if (h < 24) return `${h} 小时 ${diffMin % 60} 分后刷新`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时后刷新`;
};

function renderQuotaHtml(c, q, loading) {
  const u = q?.localUsage || c.localUsage || { calls: 0, todayCalls: 0, inputTokens: 0, outputTokens: 0, todayCostUsd: 0, totalCostUsd: 0 };
  const cdIso = q?.cooldownUntil || c.cooldownUntil;
  const cdHtml = cdIso ? `<div class="quota-cool">限流冷却至 ${esc(new Date(cdIso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</div>` : '';
  if (loading && !q) {
    return `${cdHtml}<div class="model-caption">${c.kind === 'acp' ? '正在读取套餐额度…' : '正在读取余额与金额…'}</div>`;
  }
  if (c.kind === 'acp') {
    const groupsHtml = (q?.groups || []).map(g => `
      <div class="quota-group"><div class="quota-group-title">${esc(g.name)}</div>
        ${g.buckets.map(b => {
          const cls = b.remainingPct >= 50 ? 'quota-ok' : b.remainingPct >= 20 ? 'quota-warn' : 'quota-low';
          const reset = b.resetAt ? fmtReset(b.resetAt) : '';
          return `<div class="quota-row">
            <span class="quota-label">${esc(b.label)}</span>
            <span class="quota-bar"><span class="quota-fill ${cls}" style="width:${b.remainingPct}%"></span></span>
            <strong class="quota-pct">${b.remainingPct}%</strong>
            ${reset ? `<span class="quota-reset">${esc(reset)}</span>` : ''}
          </div>`;
        }).join('')}
      </div>`).join('');
    const noteHtml = !groupsHtml && q?.detail ? `<div class="model-caption">${esc(q.detail)}</div>` : '';
    const localHtml = u.calls > 0
      ? `<div class="quota-meta">本地累计 ${u.calls} 次（今日 ${u.todayCalls} 次）· ${fmtTok(u.inputTokens + u.outputTokens)} tok</div>`
      : '';
    return `${cdHtml}${groupsHtml}${noteHtml}${localHtml}`;
  }
  const b = q?.balance;
  const moneyHtml = b?.source === 'upstream' && b.remaining !== undefined
    ? `<div class="quota-money"><strong>剩余 ${esc(fmtMoney(b.remaining, b.currency))}</strong>` +
      `${b.used !== undefined ? `<span>已用 ${esc(fmtMoney(b.used, b.currency))}</span>` : ''}` +
      `<span>今日实计 ${esc(fmtMoney(u.todayCostUsd))}</span></div>`
    : `<div class="quota-money"><strong>今日 ${esc(fmtMoney(u.todayCostUsd))}</strong>` +
      `<span>累计 ${esc(fmtMoney(u.totalCostUsd))}</span>` +
      `<span>${u.calls} 次 · ${fmtTok(u.inputTokens)} 入 / ${fmtTok(u.outputTokens)} 出</span></div>`;
  const note = b?.note || '本地实时估算金额（支持余额接口的服务商自动显示账户余额）';
  return `${cdHtml}${moneyHtml}<div class="quota-meta">${esc(note)}</div>`;
}

export function renderConnectionList(root, ctx) {
  const { api, data, send, uses, refresh, openForm, addedId, assign, withBusyButton } = ctx;
  const { connections, clients, revision } = data;
  function row(c) {
    const usage = uses(c.id), goalNative=isGoalNative(c,ctx.features);
    const busy = c.active.length;
    const caption = goalNative?[clients.find(p=>p.id===c.acp.preset)?.name||'原生 ACP','历史连接记录保留','历史配置并发 '+c.maxTasks]:[c.requiredTransport==='acp-api'?'受控 ACP API 中继':identity(c, clients), c.browser ? '浏览器 MCP' : c.kind === 'api' ? '仅内置工具' : '无浏览器', '并发 ' + c.maxTasks];
    const detail = c.models.join('、') || (goalNative?'尚无固定模型记录':'客户端自动选择');
    return `<article class="model-panel" data-id="${esc(c.id)}">
      <div class="model-actions"><strong>${esc(c.name)}</strong>
        ${goalNative?`<span class="badge-pill ${c.native?.adapter==='configured'&&c.native?.login==='verified'?'badge-ok':'badge-warn'}">${esc(nativeAdapterLabel(c))}</span>`:`<span class="badge-pill ${c.status === '已验证' ? 'badge-ok' : 'badge-warn'}">${esc(c.status)}</span>
        <span class="model-caption">${c.verifiedAt ? esc(new Date(c.verifiedAt).toLocaleString()) : ''}</span>`}
      </div>
      <div class="model-caption">${esc(caption.join(' · '))}</div>
      ${goalNative?nativeStatusMarkup(c,{history:true}):''}
      <div class="model-quota" data-quota>${renderQuotaHtml(c, c.quota, !c.quota)}</div>
      <details><summary>${c.models.length ? '模型 ' + c.models.length + ' 个' : goalNative?'无固定模型记录':'自动选择模型'} · 分配 ${usage.length} 项 · 未结束任务 ${busy}</summary>
        <p>${esc(detail)}</p>${usage.map(t => `<div>${esc(t)}</div>`).join('')}
        ${c.active.map(t => `<div>${esc(t.scopeId)} · ${esc(t.model || '自动')} · ${esc(t.status)} · ${esc(t.taskId)}</div>`).join('')}
      </details>
      <div class="model-actions">
        ${c.isolatedLoginReady===true||c.isolatedLoginPreparable===true?'<button class="btn btn-sm btn-primary" data-isolated-login>登录隔离账号</button>':''}
        ${c.cooldownUntil&&Date.parse(c.cooldownUntil)>Date.now()?'<button class="btn btn-sm" data-clear-cooldown>清除冷却</button>':''}
        <button class="btn btn-sm" data-quota-refresh>刷新额度</button>
        <button class="btn btn-sm" data-test>验证 / 添加模型</button>
        <button class="btn btn-sm" data-edit>编辑</button>
        <button class="btn btn-sm btn-danger" data-remove ${busy || usage.length ? 'disabled title="请先改派并等任务结束"' : ''}>移除</button>
      </div>
      <div data-editor hidden></div>
      <div data-isolated-oauth></div>
    </article>`;
  }
  root.innerHTML = `${addedId ? `<div class="model-notice model-actions"><b>连接已保存，现有分配保持不变</b>
      <button class="btn btn-sm" data-later>稍后</button><button class="btn btn-sm btn-primary" data-now>立即分配</button></div>` : ''}
    ${['acp', 'acp-api', 'api'].filter(kind=>kind!=='acp-api'||ctx.features?.nativeAcpDirectory).map(kind => {
      const items = connections.filter(c => (c.requiredTransport==='acp-api'?'acp-api':c.kind) === kind);
      return `<div class="model-group"><b>${kind === 'acp' ? 'ACP 原生客户端' : kind==='acp-api'?'受控 ACP API 中继':'直连 API'} · ${items.length}</b>
        ${items.length ? items.map(row).join('') : `<div class="model-caption">${kind === 'acp' ? (ctx.features?.oauth===false?'原生 ACP 接入需要适配资格、隔离和账号核实；历史连接记录不需要重新绑定。':'可添加已登录的客户端或新账号') : '支持官方接口、兼容网关与本地模型'}</div>`}</div>`;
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
        `<div class="model-pair">${nickname(c.name)}${limit(c.maxTasks)}</div>${c.kind==='acp'?`<label class="field">固定模型列表（每行一个，用于路由分配）<textarea name="models" rows="4" spellcheck="false">${esc((c.models||[]).join('\n'))}</textarea></label>`:''}`}
        <div class="model-actions"><button class="btn btn-sm" data-cancel>取消</button>
          <button class="btn btn-sm ${remove ? 'btn-danger' : 'btn-primary'}" data-confirm>${remove ? '确认移除' : '保存修改'}</button></div>`;
      panel.querySelector('[data-cancel]').onclick = () => { panel.hidden = true; };
      panel.querySelector('[data-confirm]').onclick = e => withBusyButton(e.currentTarget, '处理中…', async () => {
        const modelsBox = panel.querySelector('textarea[name=models]');
        const parsedModels = modelsBox ? modelsBox.value.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean) : undefined;
        const patch = remove ? {} : { name: panel.querySelector('input').value, maxTasks: Number(panel.querySelector('select').value), ...(parsedModels?.length ? { models: [...new Set(parsedModels)] } : {}) };
        await send('/api/models/connections', { revision, id, ...patch }, remove ? 'DELETE' : 'PATCH');
        await refresh('connections');
      });
    };
    if(ctx.features?.modelQuotas===false){
      card.querySelector('[data-quota-refresh]').disabled=true;
      card.querySelector('[data-quota-refresh]').title='Goal 控制面尚未接入模型额度查询';
      const box=card.querySelector('[data-quota]');
      const cdActive=c.cooldownUntil&&Date.parse(c.cooldownUntil)>Date.now();
      if(box)box.innerHTML=(cdActive?`<div class="quota-cool">配额冷却至 ${esc(new Date(c.cooldownUntil).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}))}${c.cooldownDetail?' · '+esc(c.cooldownDetail):''}</div>`:'')+'<div class="model-caption">当前未接入额度查询</div>';
    }
    card.querySelector('[data-clear-cooldown]')?.addEventListener('click', e => withBusyButton(e.currentTarget, '清除中…', async () => {
      await send('/api/models/cooldowns/clear', { connectionId: id });
      await refresh('connections');
    }));
    card.querySelector('[data-quota-refresh]').onclick = e => withBusyButton(e.currentTarget, '查询中…', async () => {
      const box = card.querySelector('[data-quota]');
      try {
        const res = await api(`/api/models/quotas?id=${encodeURIComponent(id)}&refresh=1`);
        const snap = res?.quotas?.[id];
        c.quota = snap;
        if (box && snap) box.innerHTML = renderQuotaHtml(c, snap, false);
      } catch (err) {
        if (box) box.innerHTML = `<div class="model-caption">${esc(err.message || '额度刷新失败')}</div>`;
      }
    });
    if(isGoalNative(c,ctx.features)){const check=card.querySelector('[data-test]');check.disabled=true;check.textContent='验证暂不可用';check.title=c.native?.detail||'当前隔离适配、登录与模型尚未核实，原连接记录保留。';}
    if(c.isolatedLoginReady===true||c.isolatedLoginPreparable===true){
      const loginBtn=card.querySelector('[data-isolated-login]');
      const oauthBox=card.querySelector('[data-isolated-oauth]');
      loginBtn?.addEventListener('click',e=>withBusyButton(e.currentTarget,'准备并启动隔离登录…',async()=>{
        if(c.isolatedLoginReady!==true&&c.isolatedLoginPreparable===true){
          await send('/api/auth/oauth/prepare',{connectionId:id});
        }
        const {flow}=await send('/api/auth/oauth/start',{connectionId:id});
        if(!oauthBox.isConnected)return;
        if(flow.status==='succeeded'){
          oauthBox.innerHTML=`<div class="model-notice">${esc(flow.detail||'隔离账号已登录。')}</div>`;
          return;
        }
        if(flow.status==='failed'||!flow.authUrl){
          oauthBox.innerHTML=`<div role="alert" class="model-alert">${esc(flow.detail||'启动隔离登录失败')}</div>`;
          return;
        }
        oauthBox.innerHTML=`<div class="model-notice">
          <p>1. 点击下方链接在浏览器中登录 Google 账号；2. 复制页面给出的<strong>授权码</strong>或<strong>完整回调链接</strong>粘贴到下方并提交。</p>
          <div class="model-actions">
            <a class="btn btn-sm btn-primary" target="_blank" rel="noopener noreferrer" href="${esc(flow.authUrl)}">打开 Google 授权页面 ↗</a>
          </div>
          <label class="field">授权码或回调链接
            <input type="password" name="isolatedCode" autocomplete="off" placeholder="粘贴 4/0A... 授权码或整条回调 URL">
          </label>
          <div class="model-actions">
            <button type="button" class="btn btn-sm" data-oauth-cancel>取消</button>
            <button type="button" class="btn btn-sm btn-primary" data-oauth-submit>完成登录</button>
          </div>
          <div class="model-caption" role="status" data-oauth-status></div>
        </div>`;
        const statusEl=oauthBox.querySelector('[data-oauth-status]');
        oauthBox.querySelector('[data-oauth-cancel]').onclick=()=>withBusyButton(oauthBox.querySelector('[data-oauth-cancel]'),'取消中…',async()=>{
          await send('/api/auth/oauth/'+encodeURIComponent(flow.flowId)+'/cancel',{});
          if(oauthBox.isConnected)oauthBox.replaceChildren();
        });
        oauthBox.querySelector('[data-oauth-submit]').onclick=ev=>withBusyButton(ev.currentTarget,'登录中…',async()=>{
          const code=oauthBox.querySelector('input[name=isolatedCode]').value;
          try{
            const {flow:done}=await send('/api/auth/oauth/'+encodeURIComponent(flow.flowId)+'/code',{code});
            if(!oauthBox.isConnected)return;
            if(done.status==='succeeded'){
              oauthBox.innerHTML=`<div class="model-notice">${esc(done.detail||'隔离账号登录成功，容器已安全停止。')}</div>`;
            }else{
              oauthBox.innerHTML=`<div role="alert" class="model-alert">${esc(done.detail||'登录未完成')}</div>`;
            }
          }catch(err){
            if(statusEl?.isConnected){
              statusEl.className='model-alert';
              statusEl.textContent=err?.message||'提交授权码失败';
            }
          }
        });
      },err=>{
        if(oauthBox.isConnected)oauthBox.innerHTML=`<div role="alert" class="model-alert">${esc(err?.message||'启动隔离登录失败')}</div>`;
      }));
    }
    card.querySelector('[data-test]').onclick = () => openForm(c);
    card.querySelector('[data-edit]').onclick = () => edit(false);
    card.querySelector('[data-remove]').onclick = () => edit(true);
  });
  if (ctx.features?.modelQuotas!==false && connections.length && typeof api === 'function') {
    api('/api/models/quotas').then(res => {
      const map = res?.quotas || {};
      root.querySelectorAll('article[data-id]').forEach(card => {
        const id = card.dataset.id;
        const c = connections.find(x => x.id === id);
        const box = card.querySelector('[data-quota]');
        if (c && box && map[id]) {
          c.quota = map[id];
          box.innerHTML = renderQuotaHtml(c, map[id], false);
        }
      });
    }).catch(() => {});
  }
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
  const directoryMode=ctx.features?.nativeAcpDirectory===true;
  if(ctx.features?.oauth===false&&!directoryMode){const acp=get('[data-kind=acp]');if(acp){acp.disabled=true;acp.title='原生 ACP 新连接尚未开放核实流程；原连接记录保留，无需重新绑定';}}
  const form = get('form'), fields = get('[data-fields]'), result = get('[data-result]');
  let save=get('[data-save]');
  const value = name => form.elements.namedItem(name)?.value.trim() || '';
  let kind, flow, version = 0, token, bridgeMode=false, nativeCreateMode=false, directory=false;
  const defaultAgyModels = () => {
    const existingModels = data.connections.filter(c => c.kind === 'acp' && c.acp?.preset === 'agy').flatMap(c => c.models || []);
    const fallback = ['gemini-4-neon', 'gemini-4-carbon', 'claude-sonnet-5-5'];
    return [...new Set(existingModels.length ? existingModels : fallback)];
  };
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
  function renderDirectory(){
    const bridge=data.acpApiBridge??{};
    const ready=bridge.state==='configured';
    fields.innerHTML=`<div class="model-caption">原生客户端的账号绑定与运行隔离是两回事。已有账号无需在此重新绑定；当前仅允许经过审核的执行配置。</div>
      ${clients.map(c=>`<article class="model-panel" data-acp-provider="${esc(c.id)}" data-native-adapter="${esc(c.native?.adapter||'unknown')}">
        <strong>${esc(c.name)}</strong> <span class="badge-pill badge-warn">${esc(nativeAdapterLabel(c))}</span>
        <p class="model-caption">${esc(c.native?.detail||'运行隔离尚未核实。')}</p>
        ${c.native?.adapter==='configured'&&c.id==='agy'?'<p class="model-caption">每个 AGY 账号使用独立 Docker 凭据卷，互不串号；当前页面不探测本机客户端，创建后请点击「登录隔离账号」完成本人授权。</p><div class="model-actions"><button type="button" class="btn btn-primary" data-native-add="agy">添加 AGY 隔离账号</button></div>':c.native?.adapter==='configured'?'<p class="model-caption">新增账号仍须单独的隔离验证和本人授权；当前页面不启动登录或探测本机客户端。</p>':''}
      </article>`).join('')}
      <article class="model-panel" data-bridge-state="${esc(bridge.state||'unknown')}">
        <strong>受控 ACP API 中继（OpenCode）</strong><p class="model-caption">${esc(bridge.detail||'执行配置待核实')}</p>
        <p class="model-caption">后台任务在受控隔离环境执行，上游 API 凭据由主机中继；不是原生订阅登录，也不是免费调用。</p>
        <button type="button" class="btn btn-primary" data-bridge-add ${ready?'':'disabled'}>添加受控 ACP API 连接</button>
      </article>`;
    get('[data-bridge-add]').onclick=()=>{if(ready)choose('bridge');};
    get('[data-native-add=agy]')?.addEventListener('click',()=>choose('native-agy'));
  }
  function choose(next) {
    cancel();
    invalidate();
    bridgeMode=next==='bridge'||!!existing?.requiredTransport;
    nativeCreateMode=next==='native-agy';
    directory=directoryMode&&!existing&&next==='acp';
    kind=bridgeMode?'api':nativeCreateMode?'acp':next;
    const isApi = kind === 'api';
    const currentTab=bridgeMode||nativeCreateMode?'acp':next;
    root.querySelectorAll('[data-kind]').forEach(btn => btn.setAttribute('aria-pressed', String(currentTab === btn.dataset.kind)));
    // Detach the previous probe button; an in-flight busy runner must never
    // re-enable the directory's controls after a mode switch.
    const probe=get('[data-test]');
    const fresh=probe.cloneNode(true);
    fresh.textContent='验证连接';
    fresh.disabled=directory||nativeCreateMode;
    fresh.hidden=nativeCreateMode;
    probe.replaceWith(fresh);
    const previousSave=save;
    save=previousSave.cloneNode(true);
    save.disabled=!nativeCreateMode;
    save.textContent=nativeCreateMode?'创建隔离连接':'保存连接';
    previousSave.replaceWith(save);
    save.onclick=nativeCreateMode?handleNativeCreate:handleSave;
    form.elements.model.closest('label').hidden=directory||nativeCreateMode;
    if(!existing){const pair=form.querySelector('.model-pair');pair.hidden=directory;for(const control of pair.querySelectorAll('input,select'))control.disabled=directory;}
    if(directory){form.elements.model.required=false;form.elements.model.disabled=true;get('[data-cost]').textContent='请选择已配置的接入方式。';renderDirectory();return;}
    if(nativeCreateMode){
      form.elements.model.required=false;
      form.elements.model.disabled=true;
      const agyCount=data.connections.filter(c=>c.kind==='acp'&&c.acp?.preset==='agy').length;
      if(!form.elements.name.value.trim())form.elements.name.value=`AGY 账号 ${agyCount+1}`;
      get('[data-cost]').textContent='将分配独立 Docker 凭据卷，不探测本机客户端；创建后请在连接卡片中完成隔离登录。';
      fields.innerHTML=`<div class="model-notice">每个 AGY 隔离账号独立拥有专属 Docker 凭据卷与登录状态，可分别分配为主账号或配额备用账号。</div>
        <label class="field">可用固定模型列表（每行一个，至少保留 1 个）
          <textarea name="nativeModels" rows="5" required spellcheck="false">${esc(defaultAgyModels().join('\n'))}</textarea>
        </label>`;
      form.oninput=()=>{
        version++;
        result.textContent='';
        result.classList.remove('model-alert');
        save.disabled=!value('name')||!(form.elements.namedItem('nativeModels')?.value||'').split(/[\r\n,]+/).map(s=>s.trim()).filter(Boolean).length;
      };
      return;
    }
    form.oninput=invalidate;
    form.elements.model.disabled=false;
    form.elements.model.required = isApi;
    form.elements.model.value = isApi ? existing?.models[0] || '' : '';
    form.elements.model.placeholder = isApi ? '输入服务商提供的模型 ID' : '留空使用自动选择，验证时获取模型列表';
    get('[data-cost]').textContent = bridgeMode?'验证上游 API，可能计费；隔离执行在实际任务中另行核实。':isApi ? '验证会发送一次简短请求，可能计费。' : '验证只建立会话，不发送对话。';
    fields.innerHTML = `<label class="field">${isApi ? '服务商' : '本地客户端'}
      <select name="provider" ${existing ? 'disabled' : ''}>${isApi
        ? Object.entries(providers).filter(([k])=>!bridgeMode||['openai','openai-compatible'].includes(k)).map(([k, name]) => option(k, name, bridgeMode&&!existing?'openai-compatible':provider)).join('')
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
    if(directory)return;
    if(nativeCreateMode){void handleNativeCreate();return;}
    invalidate();
    const seq = version;
    void withBusyButton(get('[data-test]'), '验证中…', async () => {
      const request = { revision: data.revision, model: value('model') };
      if (existing) request.id = existing.id;
      else {
        Object.assign(request, { name: value('name'), maxTasks: Number(value('maxTasks')), kind });
        if (kind === 'api') Object.assign(request, { provider: value('provider'), baseUrl: value('url') || undefined,...(bridgeMode?{requiredTransport:'acp-api'}:{}) });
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
      result.textContent = [bridgeMode?'上游 API 验证成功（隔离运行尚待核实）':'验证成功', checked.latencyMs + ' ms', checked.currentModel, checked.models?.length && checked.models.length + ' 个模型'].filter(Boolean).join(' · ');
      get('#known-models').innerHTML = (checked.models || []).map(id => option(id, id)).join('');
      save.disabled = !token;
    }, err => { if (seq === version) fail(err); });
  };
  function handleNativeCreate(){return withBusyButton(save, '创建中…', async () => {
    const name=value('name');
    const models=(form.elements.namedItem('nativeModels')?.value||'').split(/[\r\n,]+/).map(s=>s.trim()).filter(Boolean);
    if(!name)throw new Error('请填写连接名称');
    if(!models.length)throw new Error('请至少填写一个固定模型 ID');
    const { id } = await send('/api/models/native-connections', {
      revision: data.revision,
      preset: 'agy',
      name,
      maxTasks: Number(value('maxTasks') || 1),
      models: [...new Set(models)],
    });
    await refresh('connections', id);
  }, fail);}
  function handleSave(){return withBusyButton(save, '保存中…', async () => {
    if (directory||!token) throw new Error('请先验证');
    const { id } = await send('/api/models/connections', { token });
    await refresh('connections', existing ? undefined : id);
  }, fail);}
  root.querySelectorAll('[data-kind]').forEach(btn => btn.onclick = () => choose(btn.dataset.kind));
  choose(existing?.kind || (ctx.features?.oauth===false?'api':'acp'));
}
